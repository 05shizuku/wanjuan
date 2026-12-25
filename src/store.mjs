// src/store.mjs
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, writeSync, statSync, readdirSync, renameSync, openSync, readSync, closeSync, fsyncSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

// v0.8.5 P2-13：canonical/hashCanonical 已删（snapshot 死代码的伴生，仅测试用过）

// v0.10.3 复审 W1（第 1 轮）：段号 4 位下限而非恰好 4 位——_segPath 用 padStart(4)，
// 第 10000 卷起文件名合法变为 ledger.10000.jsonl（5 位），旧正则不匹配 → 构造期
// _syncSegIndex 回落旧段号、replay 静默丢卷、compact 归档遗漏（三处同源）。触发需
// 1TB 账本（极端），但修复成本一行且属正确性硬化。
const SEG_RE = /^ledger\.(\d{4,})\.jsonl$/;

// 复审 R7/R8：骨架与消毒日志共用的安全字符串化——属性求值以 thunk 形式进 try
//（求值本身可能抛：get-trap Proxy），undefined/null 透传，其余 String()（Symbol 走
// ToString 特例安全），任何异常降级 '[unstringifiable]'——兜底自身零冒泡
function _safeStr(thunk) {
  try {
    const v = thunk();
    if (v === undefined || v === null) return v;
    // 复审 R11（片A ⑤）：BigInt 与 _sanitize 同格式（'123n'）——两路径类型漂移会让
    // messages.get(原 id) 永不命中，宿主重投每轮重复落盘
    if (typeof v === 'bigint') return `${v}n`;
    return String(v);
  } catch { return '[unstringifiable]'; }
}

export class Store {
  static _compactSeq = 0; // v0.9.0-m5.6（复审 B-P2-3）：归档目录名去重序号（同毫秒两次 compact 防碰撞）
  constructor({ dir, segBytes = 100 * 1024 * 1024, blockMaxBytes = 4 * 1024 * 1024, onWarn, readOnly = false } = {}) {
    this.dir = dir;
    this.readOnly = readOnly; // v0.8.0 根锁：只读降级实例（append/compact 拒绝写入）
    // v0.9.0-m5.6 复审 R-P3-6：snapshotBudget 死参数已删（v0.8.5 快照删除后的遗留）
    this.segBytes = segBytes;
    this.blockMaxBytes = blockMaxBytes;
    this.onWarn = onWarn ?? ((msg) => console.warn(`[wanjuan/store] ${msg}`));
    this.degraded = [];
    this._degradedWarned = false;
    this._appendFd = null;     // v0.10.4 复审 W40：当前卷追加句柄（按卷缓存，失效三处重开）
    this._appendFdSeg = -1;    // W40：句柄所属卷序号（rotate/compact 后不匹配即重开）
    // v0.9.0-m5.6（复审 C-P0-1，P0）：只读实例不建目录、不清扫 tmp——审计场景（full-audit）
    // 曾因「构造期自动压缩 + mkdir」重写被审账本；只读语义必须覆盖构造期全部副作用。
    if (!this.readOnly && !existsSync(dir)) mkdirSync(dir, { recursive: true });
    // v0.7.7 P2-7(D)：清扫崩溃残留的 tmp 文件（>1 小时）——只读实例不扫（不写共享目录）
    if (!this.readOnly) try {
      for (const f of readdirSync(this.dir)) {
        if (!/\.tmp/.test(f)) continue;
        try { if (Date.now() - statSync(join(this.dir, f)).mtimeMs > 3600 * 1000) unlinkSync(join(this.dir, f)); } catch {}
      }
    } catch {}
    this._syncSegIndex();
  }

  _syncSegIndex() {
    this._segSize = undefined; // v0.9.0：卷索引变化（构造/compact/rotate 后）→ 段大小缓存失效
    // v0.10.4 复审 W40：卷索引变化的唯一句柄失效收口——compact 后旧句柄可能指向被
    // rename 走的归档卷（写它=写归档卷数据污染），统一关闭待下次 append 重开
    if (this._appendFd != null) { try { closeSync(this._appendFd); } catch {} this._appendFd = null; this._appendFdSeg = -1; }
    // v0.9.0-m5.6（复审 C-P0-1）：只读实例 + 目录缺失时兜底为空（审计不建目录）
    // v0.10.3 复审 W1：数值排序——段号 ≥10000（5 位）后字典序（'1'<'9'）会把
    // ledger.10000.jsonl 排在 ledger.9999.jsonl 之前，取尾即取错最大段号
    const files = existsSync(this.dir) ? readdirSync(this.dir).filter((f) => SEG_RE.test(f))
      .sort((a, b) => Number(a.match(SEG_RE)[1]) - Number(b.match(SEG_RE)[1])) : [];
    this.segIndex = files.length === 0 ? 1 : Number(files[files.length - 1].match(SEG_RE)[1]);
  }

  _segPath(i) { return join(this.dir, `ledger.${String(i).padStart(4, '0')}.jsonl`); }
  _currentSegPath() { return this._segPath(this.segIndex); }
  // v0.9.0（验收 7 风暴预算）：段大小内存计数——此前每 append 两次 statSync + 一次
  // existsSync（实测 0.42ms/事件，10 万事件 = 40 秒累积阻塞宿主事件循环）。
  // 单写者不变式（根锁）下缓存安全；_syncSegIndex 处惰性失效。
  _syncSegSize() {
    const p = this._currentSegPath();
    this._segSize = existsSync(p) ? statSync(p).size : 0;
  }

  _rotateIfNeeded(nextBytes) {
    if (this._segSize === undefined) this._syncSegSize();
    if (this._segSize === 0) return;
    if (this._segSize + nextBytes <= this.segBytes) return;
    this.segIndex += 1;
    this._segSize = 0; // 新卷
  }

  // v0.10.2 复审 P2-2：宿主边界序列化消毒——content 含 BigInt/循环引用/函数时
  // JSON.stringify 抛 TypeError → 事件链 catch 兜住不崩宿主，但消息永久不入账（水位低估
  // + 同 id 重投每轮重复 warn）。与 tokenizer.mjs「不能假设宿主消息可序列化」同族防御：
  // 首试原样序列化（热路径零开销），抛错才递归消毒重试（BigInt→字符串、循环引用断链、
  // 深度封顶、函数/symbol 占位），消毒副本返回给 _apply——内存态与盘上逐字节一致，
  // compact 重序列化不再二次炸。终极兜底降级为骨架事件，事件永不陪葬。
  _sanitize(value, depth = 0, seen = new WeakSet()) {
    if (value === null || typeof value !== 'object') {
      if (typeof value === 'bigint') return `${value}n`;
      if (typeof value === 'function' || typeof value === 'symbol') return `[${typeof value}]`;
      return value;
    }
    if (depth >= 32) return '[depth-limit]';
    // 复审 R7（片1 P3①）：Date 对齐 JSON.stringify 语义（ISO 串）——Object.keys(Date)=[]
    // 会把它消毒成 {}，与盘上首试路径的 ISO 串表示分叉
    if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : '[invalid-date]';
    if (seen.has(value)) return '[circular]';
    seen.add(value);
    // 复审 R3（分片 A 探针实证）：回溯时解除标记（DFS 染色法）——同一非循环对象被两个
    // 父引用共享（DAG）时第二处不再误标 [circular]，真循环（A→B→A）仍被 seen 命中截断
    try {
      if (Array.isArray(value)) {
        const out = new Array(value.length);
        for (let i = 0; i < value.length; i++) out[i] = this._sanitize(value[i], depth + 1, seen);
        return out;
      }
      const out = {};
      for (const k of Object.keys(value)) {
        let v;
        try { v = value[k]; } catch { this._setSanitizedKey(out, k, '[unreadable]'); continue; }
        this._setSanitizedKey(out, k, this._sanitize(v, depth + 1, seen));
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }

  // v0.10.3 复审 W13（第 4 轮，P3-4）：own '__proto__' 键经普通赋值触发原型 setter
  //（原始值静默丢失/对象改写原型）——首试 JSON.stringify 路径保留该键而消毒路径丢失，
  // 内存/盘表示分叉。defineProperty 写自有属性对齐首试表示。
  _setSanitizedKey(obj, k, v) {
    if (k === '__proto__') {
      try { Object.defineProperty(obj, k, { value: v, enumerable: true, writable: true, configurable: true }); return; } catch { return; }
    }
    obj[k] = v;
  }

  append(ev) {
    // v0.8.0 根锁：只读实例拒绝写入（loud——上层 catch 会记日志，账本保持装载态快照）
    if (this.readOnly) throw new Error('wanjuan: 只读实例拒绝写入（根目录锁被其他进程持有）');
    let clean = ev;
    let line;
    let sanitizeNote = ''; // 复审 R11（片A P3）：消毒失败原因在 catch(e) 作用域可见——e2 不可见曾致 warn 恒 '[unstringifiable]'
    try {
      line = JSON.stringify(ev) + '\n';
    } catch (e) {
      try {
        clean = this._sanitize(ev);
        line = JSON.stringify(clean) + '\n';
      } catch (e2) {
        // 复审 R3（分片 A 探针实证）：骨架字段显式字符串化——k/id 本身含 BigInt 时
        // 骨架的 JSON.stringify 会二次抛错冒泡出 append，兜底自身不得有洞；
        // R7（片1 P2-1 实测复现）：属性求值本身（ev 是 get+ownKeys 双抛 Proxy）也须在
        // try 内——求值发生在调用之外则 catch 形同虚设，thunk 化彻底闭环；
        // R11（微审片3）：e2 本身可为 get-trap Proxy（throw 值任意）——e2?.message
        // 求值同样进 _safeStr，第 4 冒泡点闭环
        sanitizeNote = _safeStr(() => (e2?.message ?? e2) ?? 'unknown');
        clean = {
          k: _safeStr(() => ev?.k),
          id: _safeStr(() => ev?.id),
          degraded: 'unserializable-event',
          note: sanitizeNote,
        };
        line = JSON.stringify(clean) + '\n';
      }
      // R8（收口 A 探针实证）：日志模板的属性求值同样走 _safeStr——ev 是 get-trap Proxy
      // 时裸求值 ev?.k 会在兜底路径第二冒泡点抛出，与骨架同源闭环；
      // R9（片A P3-1）：onWarn 自身也包 try/catch——自定义 onWarn 抛错时骨架事件已
      // 构造但未写入，异常冒泡会打破「事件永不陪葬」承诺（第三冒泡点）
      try {
        this.onWarn(`事件 k=${_safeStr(() => ev?.k) ?? '?'}（id=${_safeStr(() => ev?.id) ?? '?'}）含不可序列化值（${_safeStr(() => sanitizeNote || (e?.message ?? e))}），已消毒降级入账`);
      } catch {}
    }
    this._rotateIfNeeded(Buffer.byteLength(line));
    // v0.6.14：崩溃半行隔离——强杀可能留下无换行符的半行 JSON，若直接追加，
    // 新事件会与半行拼成一行，一坏坏俩。首次追加时检查文件尾字节，非 \n 先补一个，
    // 把半行隔离成独立坏行（replay 的 try/catch 只丢它一条）。每实例仅查一次。
    if (this._tailChecked === undefined) {
      try {
        const cur = this._currentSegPath();
        if (existsSync(cur)) {
          const st = statSync(cur);
          if (st.size > 0) {
            const fd = openSync(cur, 'r');
            try {
              const buf = Buffer.alloc(1);
              readSync(fd, buf, 0, 1, st.size - 1);
              if (buf[0] !== 0x0A) {
                appendFileSync(cur, '\n', 'utf8');
                // 复审 R19（R1 P3）：补写的 1 字节计入 _segSize——否则永久低估推迟 roll
                this._segSize = (this._segSize ?? 0) + 1;
              }
            } finally { closeSync(fd); }
          }
        }
        this._tailChecked = true; // 复审 R10（片A P3-5）：检查成功才置位——首次抛错
        //（权限/IO，catch 吞）后下次 append 重试，半行隔离不再永久跳过
      } catch { this._tailChecked = undefined; }
    }
    try {
      // v0.10.4 复审 W40（第 12 批，性能维度）：句柄复用——appendFileSync 每条 open+write+close
      // 三系统调用占 97% 成本（微基准 216µs vs writeSync 5.4µs，40 倍；10 万写入 18s→~0.5s）。
      // 句柄按卷缓存（_appendFdSeg 记所属卷），rotate 改 segIndex / _syncSegIndex 关句柄 /
      // 写失败三处失效重开。durability 语义不变：writeSync 与 appendFileSync 同为无 fsync，
      // 依赖 OS 刷盘；'a' 模式 OS 级追加，rotate 边界字节一致（微基准 D 演练）。
      if (this._appendFd == null || this._appendFdSeg !== this.segIndex) {
        if (this._appendFd != null) { try { closeSync(this._appendFd); } catch {} }
        this._appendFd = openSync(this._currentSegPath(), 'a');
        this._appendFdSeg = this.segIndex;
      }
      // W40 补丁（CI 实证）：windows+node20 的 writeSync(string, null, encoding) 写入位置
      // 异常（ubuntu 双版/windows22/本地 node26 均绿，仅该组合红）——Buffer 形式无 position
      // 参数歧义，'a' 模式追加语义在全部 node 版本×平台最成熟
      writeSync(this._appendFd, Buffer.from(line, 'utf8'));
    } catch (e) {
      // 复审 R11（片A ②）：主写入部分失败（ENOSPC 留半行）后重置尾查标记——
      // 下次 append 重查尾字节补 '\n'，半行不再与新事件拼接（R10 修复残余缝隙）。
      // 复审 R19（R1 P3）：部分写入已让盘上文件增长 N 字节——statSync 实测回填
      // _segSize（内存计数与盘面一致），不再按陈旧值推迟 roll
      // W40：写失败后句柄状态未知——关闭待下次 append 重开（statSync 回填保证重开定位准确）
      this._tailChecked = undefined;
      if (this._appendFd != null) { try { closeSync(this._appendFd); } catch {} this._appendFd = null; this._appendFdSeg = -1; }
      try { this._segSize = statSync(this._currentSegPath()).size; } catch { this._segSize = undefined; }
      throw e;
    }
    this._segSize = (this._segSize ?? 0) + Buffer.byteLength(line);
    return clean; // v0.10.2 复审 P2-2：正常路径 === ev；消毒路径返回可序列化副本（内存/盘一致）
  }

  // 坏行跳过不拖垮账本；首次发现坏行 warn 一次，让运维知道
  replay() {
    // v0.9.0-m5.6：只读实例 + 目录缺失时返回空集（与 _syncSegIndex 同款守卫）
    // v0.10.3 复审 W1：数值排序对齐 _syncSegIndex（≥5 位段号字典序错乱会打乱重放顺序）
    const files = existsSync(this.dir) ? readdirSync(this.dir).filter((f) => SEG_RE.test(f))
      .sort((a, b) => Number(a.match(SEG_RE)[1]) - Number(b.match(SEG_RE)[1])) : [];
    const events = [];
    this.degraded = []; // v0.6.19：每次 replay 重置（此前坏行记录跨次累积膨胀）
    for (const f of files) {
      // v0.9.0-m5.6（复审 B-P2-4）：剥 BOM——带 BOM 的卷（记事本/Out-File 改写过）首行
      // JSON.parse 必抛，首行事件会被静默丢弃（append-only 下无处恢复）。
      // 复审 R14（F1 P3）：段级 try——同数据根第二实例 replay 期间，写方实例跨阈值
      // compact 归档 renameSync 移走段文件（秒级窗口）时 ENOENT 不再穿透 Ledger 构造
      // 致第二实例全会话装载失败（与「坏行跳过不拖垮账本」宽容族对齐）
      let text;
      try {
        text = readFileSync(join(this.dir, f), 'utf8').replace(/^\uFEFF/, '');
      } catch (e) {
        if (e?.code === 'ENOENT') continue; // 段已被并发归档移走——正常竞态，跳过
        this.degraded.push({ file: f, line: 0, reason: `read-error:${e?.code ?? e?.message ?? e}` });
        continue;
      }
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        try {
          const ev = JSON.parse(line);
          // v0.7.6 P1(C1)：合法 JSON 但非对象（null / 数字 / 字符串）——_reduce 读 ev.k 会崩，
          // 构造函数无捕获 → 全会话离线。记 degraded 跳过，与 parse-error 同等宽容。
          if (ev === null || typeof ev !== 'object') { this.degraded.push({ file: f, line: i + 1, reason: 'malformed-line' }); continue; }
          events.push(ev);
        } catch (e) {
          this.degraded.push({ file: f, line: i + 1, reason: 'json-parse-error' });
        }
      }
    }
    if (this.degraded.length > 0 && !this._degradedWarned) {
      this._degradedWarned = true;
      // 复审 R12（收敛轮 V1 P3）：与 append 同族——自定义 onWarn 抛错不再中断 replay
      try {
        this.onWarn(`账本有 ${this.degraded.length} 行损坏，已跳过。详情: ${JSON.stringify(this.degraded)}`);
      } catch {}
    }
    return this._reduce(events);
  }

  _reduce(events) {
    const messages = [];
    const blocks = new Map();
    const evicted = new Set();
    const mutated = new Map();

    for (const ev of events) {
      if (ev.k === 'msg') messages.push(ev);
      else if (ev.k === 'mut') mutated.set(ev.id, ev);
      // R13-P3-4 注记：同块多 fold（混合态）此处 last-write-wins——replay().blocks 的
      // stubs/seqSpan 视图可能劣于 ledger 状态（生产只消费 .events；合并语义见 ledger._apply）
      else if (ev.k === 'fold') blocks.set(ev.block, ev);
      // v0.9.0-m5.6（复审 B-P2-2）：unfold 必须从 blocks 里删块——否则 replay().blocks 含已展开幽灵块。
      // 复审 R-P3-3 注记：虚拟父块无 fold 事件，blocks 无该键 → delete 本就 no-op，
      // 与 ledger「保留父块 + degrade」的视图差异仅剩 degraded 标记（分属两层职责），不另设分支。
      else if (ev.k === 'unfold') blocks.delete(ev.block);
      // v0.7.6 P1(C1)：形状非法事件（缺 ids/children）不得在 _reduce 抛错——构造函数无捕获。
      else if (ev.k === 'evict') { if (Array.isArray(ev.ids)) for (const id of ev.ids) evicted.add(id); }
      else if (ev.k === 'promote') {
        if (Array.isArray(ev.children)) for (const c of ev.children) { const b = blocks.get(c); if (b) b.promotedInto = ev.parent; }
      }
    }
    return { events, messages, blocks, evicted, mutated };
  }

  // v0.8.5 P2-13：buildSnapshot/loadSnapshot 已删（生产零接线，M4.3 摊销压缩以更简
  // 方式覆盖；裸写 snapshot.json 曾是故障清单盲区——删除优于预留）

  writeBlock(id, obj) {
    // 复审 R9（片A P3-4）：只读守卫——readOnly 实例经 writeBlock 写透 meta 的窗口闭合
    //（此前只挡 append/compact，绕过 dsh 直接装配时可经 compressor 写透）
    if (this.readOnly) throw new Error('wanjuan: 只读实例拒绝写入块元数据（根目录锁被其他进程持有）');
    const text = JSON.stringify(obj);
    const bytes = Buffer.byteLength(text);
    if (bytes > this.blockMaxBytes) {
      const err = new Error(`块 ${id} 尺寸 ${bytes} 超过上限 ${this.blockMaxBytes}`);
      err.code = 'BLOCK_TOO_LARGE';
      throw err;
    }
    // v0.8.3 R1a（故障注入 F2）：裸 writeFileSync 撕裂即半截 JSON——readBlockMeta 抛错、
    // search 静默吞块。与 writeRaw 同款：tmp+fsync+rename。
    // v0.10.3 复审 W12（第 4 轮，P3-3）：失败路径补 tmp 清理（对齐 blocks.writeRaw 的
    // writeFailed+finally 范式）——ENOSPC/EPERM 残留曾依赖重启清扫兜底
    const target = join(this.dir, `block.${id}.json`);
    const tmp = join(this.dir, `block.${id}.json.tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    const fd = openSync(tmp, 'w');
    let writeFailed = false;
    try {
      writeFileSync(fd, text, 'utf8');
      fsyncSync(fd);
    } catch (e) {
      writeFailed = true;
      throw e;
    } finally {
      try { closeSync(fd); } catch {}
      if (writeFailed) { try { unlinkSync(tmp); } catch {} }
    }
    try {
      renameSync(tmp, target);
    } catch (e) {
      try { unlinkSync(tmp); } catch {}
      throw e;
    }
    return bytes;
  }

  // M4.1 对数压缩：把等价极简事件流写为 ledger.0000.jsonl（排序最前，replay 语义零改动），
  // 其余卷移入 archive/（原文永不删除）。月度会话的启动重放延迟从此有界。
  compact(events) {
    // v0.8.0 根锁：只读实例拒绝重写 0000 卷（会与持锁实例的账本分裂）
    if (this.readOnly) throw new Error('wanjuan: 只读实例拒绝对数压缩（根目录锁被其他进程持有）');
    // v0.10.4 复审 W40：compact 重写 0000 + 归档旧卷——本进程句柄若开着 0000（上个
    // compact 周期后 append 过）或旧卷，Windows rename 报 EPERM（句柄无 FILE_SHARE_DELETE，
    // 实证 dsh.test P0-6/stub-unfolded 两钉）。compact 前统一关闭；_syncSegIndex 末尾兜底。
    if (this._appendFd != null) { try { closeSync(this._appendFd); } catch {} this._appendFd = null; this._appendFdSeg = -1; }
    // 复审 R11（片A P3-3）：compact 与 append 同款消毒兜底——append 正常路径返回宿主
    // 原引用，宿主事后原地突变 content（BigInt/循环引用）会让重序列化抛错
    //（rename 前非破坏、失败可重试；消毒后与盘上历史一致）
    let body;
    try {
      body = events.map((ev) => JSON.stringify(ev) + '\n').join('');
    } catch {
      // R11（片A1 P2）：_sanitize 自身可抛（双抛 Proxy 的 ownKeys/getPrototypeOf trap，
      // 即 121 行注释明示的威胁模型）——骨架级兜底对齐 append（k/id 走 _safeStr），
      // 异常不再冒泡出 compact
      body = events.map((ev) => {
        try { return JSON.stringify(ev) + '\n'; }
        catch {
          try { return JSON.stringify(this._sanitize(ev)) + '\n'; }
          catch {
            return JSON.stringify({
              k: _safeStr(() => ev?.k),
              id: _safeStr(() => ev?.id),
              degraded: 'unserializable-event',
              note: 'compact-sanitize-failed',
            }) + '\n';
          }
        }
      }).join('');
    }
    // v0.7.6 P0-1(C2)：原子重写——裸 writeFileSync 先截断后写，崩溃撕裂即账本损坏，
    // 默认 100MB 单卷下 archive 为空、无副本可恢复。与 writeRaw 同款：tmp+fsync+rename。
    // v0.10.3 复审 W26（第 6 轮，审核采纳）：失败路径补 tmp 清理（与 writeBlock W12 同族
    // 收口）——ENOSPC/EPERM 残留曾依赖重启清扫兜底
    const target = this._segPath(0);
    const tmp = join(this.dir, `ledger.0000.jsonl.tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    const fd = openSync(tmp, 'w');
    let compactWriteFailed = false;
    try {
      writeFileSync(fd, body, 'utf8');
      fsyncSync(fd);
    } catch (e) {
      compactWriteFailed = true;
      throw e;
    } finally {
      try { closeSync(fd); } catch {}
      if (compactWriteFailed) { try { unlinkSync(tmp); } catch {} }
    }
    try {
      renameSync(tmp, target);
    } catch (e) {
      try { unlinkSync(tmp); } catch {}
      throw e;
    }
    // v0.6.15 P0-6：每次压缩独立时间戳子目录——Windows renameSync 目标存在即抛
    // EEXIST，旧方案二次压缩必现并无限失败循环；新方案重名根除，且各次归档互不混淆
    // v0.9.0-m5.6（复审 B-P2-3）：目录名加 pid+单调序号——同毫秒两次 compact 在 Windows
    // 抛 EEXIST、POSIX 静默覆盖上次归档文件。
    const adir = join(this.dir, 'archive', `${Date.now()}-${process.pid}-${(++Store._compactSeq)}`);
    if (!existsSync(adir)) mkdirSync(adir, { recursive: true });
    // v0.8.0 增量①（复审冻结项）：归档顺序不能依赖 readdir 的隐式字母序（NTFS 惯例而非契约）
    // v0.10.3 复审 W1：数值排序——≥5 位段号后字典序会把 ledger.10000.jsonl 排在 9999 前
    for (const f of readdirSync(this.dir).filter((x) => SEG_RE.test(x) && x !== 'ledger.0000.jsonl')
      .sort((a, b) => Number(a.match(SEG_RE)[1]) - Number(b.match(SEG_RE)[1]))) {
      renameSync(join(this.dir, f), join(adir, f));
    }
    this._syncSegIndex();
    return events.length;
  }

  hasDegraded() { return this.degraded.length > 0; }
  getDegraded() { return [...this.degraded]; }
}