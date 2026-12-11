// src/lock.mjs — v0.8.0 第一批（根锁）：插件级 LockManager
// 目的：同一根目录被第二个实例（进程/热重载）打开时，后到者降级只读——双写撕裂在入口处根绝。
// 设计（第二轮复审冻结，2026-11-23）：
//   1. 锁生命周期收归插件级——Store 每会话一个，锁放 Store 构造函数里第二个会话会把自己锁死；
//   2. 独占创建用 'wx'（Windows CREATE_NEW / POSIX O_EXCL，原子原语）——这正是项目在
//      host-bridge.json / owner.json / calib.json 上依赖的同一可靠性家族；
//   3. 半截锁文件先等再读；无法确认持有者死亡时宁可只读；
//   4. 不做双槽指针（复审 pushback：renameSync+REPLACE_EXISTING 已是原子原语，
//      双槽引入新状态机和新失败模式而非可靠性——CURRENT 单槽 + 损坏回退扫描留给代际批）。
import { openSync, writeSync, closeSync, readFileSync, unlinkSync, mkdirSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

const LOCK_NAME = 'wanjuan.lock';

function _sleep(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); return; } catch {}
  const until = Date.now() + ms;
  while (Date.now() < until) {}
}

export class LockManager {
  constructor({ dir, bootId = '', onWarn = () => {}, readRetryMs = 200, readRetry = 3 } = {}) {
    this.dir = dir;
    this.bootId = bootId;
    this.onWarn = onWarn;
    this.readRetryMs = readRetryMs; // 测试可注入
    this.readRetry = readRetry;
    this.path = join(dir ?? '.', LOCK_NAME);
    this.acquired = false;
    this.readOnly = false;
    this.holder = null;
    this.reason = '';
    this._exitHooked = false;
    // 每次持锁生成独立所有权令牌；PID 只能证明进程身份，不能证明锁文件仍属于本实例。
    this.ownerToken = randomUUID();
  }

  acquire() {
    // v0.10.3 复审 W22（第 5 轮，三审 P3-5a）：重入守卫——同实例二次 acquire 会经
    // EEXIST→读到自己的活锁→自我降级只读（生产 wiring 只调一次，库用户可达）
    if (this.acquired) return this;
    if (!this.dir) { this.readOnly = true; this.reason = 'no-dir'; return this; }
    // v0.9.0-m5.6（第一轮复审 A-P0-1，P0）：数据目录可能尚不存在（新装/新锚定根）——
    // openSync('wx') 对缺失父目录抛 ENOENT，曾被误判为 lock-create-failed → 插件永久只读
    // （真机实证：DSH Desktop 2026-11-28 12:40 起的实例静默只读瘫痪）。目录创建先于锁获取；
    // 创建失败不在此处定生死，交给下方 openSync 的错误路径（真正无权限时仍 loud 只读）。
    let dirReady = true;
    try { mkdirSync(this.dir, { recursive: true }); } catch { dirReady = false; } // 失败不在此定生死（A-P0-1 语义），仅记供 reason 提示
    for (let attempt = 0; attempt <= this.readRetry; attempt++) {
      // 独占创建：存在即失败（EEXIST），无截断窗口
      let fd = null;
      let created = false; // R15-P2-7：本进程已创建锁文件的标志（写失败时自清理用）
      try {
        fd = openSync(this.path, 'wx');
        created = true;
        try {
          writeSync(fd, JSON.stringify({ pid: process.pid, boot: this.bootId, at: Date.now(), token: this.ownerToken }));
        } finally {
          closeSync(fd);
        }
        this.acquired = true;
        this.readOnly = false;
        this.reason = '';
        // 复审 R9（片C P3）：acquire 后回读 token 复核——stale 判定与 unlink 之间他实例
        // 可能已 wx 创建新锁而被本实例 unlink 误删（μs 窗，双重启相遇），对方实例
        // 回读发现令牌非己即降级只读，双写者窗口闭合一侧
        try {
          const cur = JSON.parse(readFileSync(this.path, 'utf8'));
          if (cur?.token !== this.ownerToken) {
            this.acquired = false;
            this.readOnly = true;
            this.holder = (cur && typeof cur.pid === 'number') ? cur : null;
            this.reason = 'held-by-live-process';
            try { this.onWarn('[wanjuan] 根锁在创建窗口被其他实例接管——本实例降级只读'); } catch {} // 复审 R14（F2 P3）：onWarn 抛错不中断锁流程
            return this;
          }
        } catch { /* 回读失败不猜测：以本实例写入为准 */ }
        this._hookExit();
        return this;
      } catch (e) {
        if (fd !== null) { try { closeSync(fd); } catch {} }
        if (!e || e.code !== 'EEXIST') {
          // R15-P2-7：本进程创建了锁文件但写入失败（磁盘满/IO 错误）——留下 0 字节空锁
          // 会让后续每次启动都 lock-unreadable 永久只读（README「勿手删」堵死手工恢复）；
          // best-effort 删除自己刚创建的空锁，不留地雷
          if (created) { try { unlinkSync(this.path); } catch {} }
          this.readOnly = true;
          // v0.9.0-m5.9（复审 R-P3-8）：目录创建失败时 reason 指向根因（父路径可能是文件/无权限）
          const hint = dirReady ? '' : '（数据目录创建失败——父路径可能是文件或无权限）';
          this.reason = `lock-create-failed: ${e?.message ?? e}${hint}`;
          try { this.onWarn(`[wanjuan] 根锁创建失败（${this.reason}）——进入只读`); } catch {} // 复审 R14（F2 P3）：onWarn 抛错不中断锁流程
          return this;
        }
      }
      // 锁已存在：读持有者（半截文件先等再读）
      const holder = this._readHolder();
      if (holder === 'missing') {
        // v0.10.2 复审 R5（片3b P2-1）：锁恰被持有者正常释放——回外层重试 'wx' 创建
        _sleep(30);
        continue;
      }
      if (holder === 'unreadable') {
        // R15-P2-7：0 字节陈旧空锁自愈——create→write 是毫秒级两步，存活超过宽限窗的
        // 空锁不可能是「正在写入的半截」，必为 create 后崩溃/写失败遗留。按陈旧垃圾
        // 处理：删除重试。非空不可读（半截 JSON）保持「宁可只读」的冻结语义不变。
        let staleZero = false;
        try {
          const st = statSync(this.path);
          staleZero = st.size === 0 && Date.now() - st.mtimeMs > 10_000;
        } catch (e) {
          // 复审 R9（片C P3）：锁恰被并发清走（statSync ENOENT）——按 missing 回外层
          // 重试 wx，不再误标 lock-unreadable（结局同只读但 reason 失真误导排障）
          if (e && e.code === 'ENOENT') { _sleep(30); continue; }
          staleZero = false;
        }
        if (staleZero) {
          try { unlinkSync(this.path); } catch {}
          try { this.onWarn('[wanjuan] 发现陈旧空锁（0 字节超 10s，create 后崩溃遗留）——已清理重试'); } catch {} // 复审 R14（F2 P3）：onWarn 抛错不中断锁流程
          _sleep(30);
          continue;
        }
        this.readOnly = true;
        this.reason = 'lock-unreadable';
        try { this.onWarn('[wanjuan] 根锁存在但无法读取（疑似半截写入）——无法确认持有者死亡，宁可只读'); } catch {} // 复审 R14（F2 P3）：onWarn 抛错不中断锁流程
        return this;
      }
      if (holder && this._pidAlive(holder.pid)) {
        this.readOnly = true;
        this.holder = holder;
        this.reason = 'held-by-live-process';
        try { this.onWarn(`[wanjuan] 根目录锁被进程 ${holder.pid} 持有（boot ${holder.boot || '?'}，约 ${Math.round((Date.now() - (holder.at || Date.now())) / 60000)} 分钟前获取）——本实例降级只读`); } catch {} // 复审 R14（F2 P3）：onWarn 抛错不中断锁流程
        return this;
      }
      // 持有者已死（pid 不存在）或锁内容是垃圾：删除后重试独占创建
      // （双进程竞争同一把死锁时，'wx' 保证只有一方拿到，另一方回到读持有者分支 → 只读）
      try { unlinkSync(this.path); } catch {}
      _sleep(30);
    }
    // 复审 R9（片C P2）：竞争预算耗尽后终审一次 wx——missing/staleZero 自愈路径落在
    // 末轮 attempt 时锁已确认不存在（或障碍已自清），此刻独占创建必能成功；
    // 对端快速启停的 EEXIST→missing 连击不再造成无谓永久只读（reason 也不再失真）。
    // R10（片C P2-1/P3-1）：终审路径与主路径同语义——写失败自清理（R15-P2-7 范式）
    // + 回读 token 复核（双写者窗口闭合一侧）
    let finalCreated = false;
    try {
      const fd = openSync(this.path, 'wx');
      finalCreated = true;
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, boot: this.bootId, at: Date.now(), token: this.ownerToken }));
      } finally { closeSync(fd); }
      try {
        const cur = JSON.parse(readFileSync(this.path, 'utf8'));
        if (cur?.token !== this.ownerToken) {
          // 他人已接管：不删他人锁（R15 范式），本实例降级只读
          this.acquired = false;
          this.readOnly = true;
          this.holder = (cur && typeof cur.pid === 'number') ? cur : null;
          this.reason = 'held-by-live-process';
          try { this.onWarn('[wanjuan] 根锁在终审创建窗口被其他实例接管——本实例降级只读'); } catch {} // 复审 R14（F2 P3）：onWarn 抛错不中断锁流程
          return this;
        }
      } catch { /* 回读失败不猜测：以本实例写入为准 */ }
      this.acquired = true;
      this.readOnly = false;
      this.reason = '';
      this._hookExit();
      return this;
    } catch (finalErr) {
      // R10（片C P2-1）：终审写失败（磁盘满/IO 错）自清理 0 字节空锁——不留地雷
      //（他实例 10s 内启动会误判 unreadable 只读）
      try { if (finalCreated) unlinkSync(this.path); } catch {}
      // 复审 R15（G1 P3）+ R16（H1 P3）修正：捕获错误对象并分流——EEXIST 是竞争
      //（他实例在 unlink 后 wx 重建，与主路径口径一致归 contention）；其他错误
      //（磁盘满/IO）才是 lock-create-failed（R15 版把 EEXIST 也误标为创建失败，反向失真）
      if (finalErr?.code === 'EEXIST') {
        this.reason = 'lock-contention-unresolved';
      } else {
        this.reason = `lock-create-failed: ${finalErr?.message ?? finalErr}`;
      }
    }
    this.readOnly = true;
    if (!this.reason) this.reason = 'lock-contention-unresolved';
    try { this.onWarn(`[wanjuan] 根锁获取失败（${this.reason}）——本实例降级只读`); } catch {} // 复审 R14（F2 P3）：onWarn 抛错不中断锁流程
    return this;
  }

  _readHolder() {
    for (let i = 0; i < this.readRetry; i++) {
      try {
        const j = JSON.parse(readFileSync(this.path, 'utf8'));
        return (j && typeof j.pid === 'number') ? j : null; // 可读但形状不对：视为陈旧垃圾（无持有者）
      } catch (e) {
        // v0.10.2 复审 R5（片3b P2-1）：ENOENT = 持有者恰在本实例「EEXIST 报错→读锁」竞态窗内
        // 正常 release 删锁——回外层重试 'wx' 创建即可，不当半截锁空耗 3×200ms 后误判
        // 'unreadable' 降级只读（双实例启停竞态的无谓只读路径）
        if (e && e.code === 'ENOENT') return 'missing';
        _sleep(this.readRetryMs); // 半截：等写入方写完再读
      }
    }
    return 'unreadable';
  }

  _pidAlive(pid) {
    if (!Number.isFinite(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
  }

  // 显式释放与进程退出共用同一条路径。只有磁盘令牌仍匹配本实例时才删锁，
  // 防止锁文件被替换/接管后，旧实例退出时误删新实例的锁。
  release() {
    if (!this.acquired) return false;
    let removed = false;
    try {
      const current = JSON.parse(readFileSync(this.path, 'utf8'));
      if (current?.pid === process.pid && current?.token === this.ownerToken) {
        unlinkSync(this.path);
        removed = true;
      }
    } catch { /* 锁已不存在或不可读：不猜测、不删除 */ }
    this.acquired = false;
    return removed;
  }

  _hookExit() {
    if (this._exitHooked) return;
    this._exitHooked = true;
    process.on('exit', () => { this.release(); });
  }
}
