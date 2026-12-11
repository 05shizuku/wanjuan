// src/blocks.mjs
import { join, resolve, sep } from 'node:path';
import {
  openSync, writeFileSync, fsyncSync, closeSync,
  readFileSync, existsSync, renameSync, unlinkSync, readdirSync, realpathSync,
} from 'node:fs';

export class BlockError extends Error {
  constructor(code, msg) {
    super(msg);
    this.code = code;
  }
}

export class BlocksManager {
  constructor({ store, rawMaxBytes = 16 * 1024 * 1024, onWarn } = {}) {
    this.store = store;
    this.dir = store.dir;
    // 复审 R12（片C P3）：坏行 warn 接入 onWarn 透传族（硬编码 console.warn 使生产
    // 日志环看不到 tolerant 坏行；index 装配处透传）
    this.onWarn = onWarn ?? ((msg) => console.warn(`[wanjuan/blocks] ${msg}`));
    // v0.9.0-m5.14（R13-P3-8 收口）：raw 尺寸上限——meta 有 4MiB 断言而 raw 此前无上限，
    // 手动 wj_compress 理论上可折出巨型 raw（readRaw 全量读内存尖峰）。写前检查，
    // 超限 loud 拒绝并指引分批（消息不可拆，块可拆）。
    this.rawMaxBytes = rawMaxBytes;
  }

  _rawPath(blockId) { return join(this.dir, `block.${blockId}.raw.jsonl`); }

  // P1 修复：writeFileSync + fsync + close + rename，保证 rename 时内容已落盘
  writeRaw(blockId, messages) {
    // 复审 R9（片A P3-4）：只读守卫——raw 与 append 同为持久化写入，readOnly 实例
    // 的写透窗口闭合（raw 落盘后 recordFold 因 append 抛错再删的半途态不再发生）
    if (this.store.readOnly) throw new BlockError('READ_ONLY', '只读实例拒绝写入块原文（根目录锁被其他进程持有）');
    const path = this._rawPath(blockId);
    // 复审 R10（片A P3-3）：tmp 唯一化对齐 store.writeBlock/estimate 范式
    const tmp = `${path}.tmp-${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    const lines = messages.map((m) => JSON.stringify(m)).join('\n') + '\n';
    const bytes = Buffer.byteLength(lines);
    if (bytes > this.rawMaxBytes) {
      // v0.9.0-m5.14（R13-P3-8）：写前检查（tmp 都不建）——指引模型分批
      throw new BlockError('RAW_TOO_LARGE', `块 ${blockId} 的原文 ${bytes} 字节超过上限 ${this.rawMaxBytes}——请分批折叠（先折最老的一部分）`);
    }

    const fd = openSync(tmp, 'w');
    let writeFailed = false;
    try {
      writeFileSync(fd, lines, 'utf8');
      fsyncSync(fd);
    } catch (e) {
      writeFailed = true;
      throw e;
    } finally {
      // 复审 R11（片C补跑2 ③）：closeSync 独立 try——极端句柄故障时不再替换原始错误
      //（磁盘满被报告为 close 失败）且不跳过 writeFailed 的 tmp 清理
      try { closeSync(fd); } catch {}
      if (writeFailed) { try { unlinkSync(tmp); } catch {} }
    }
    try {
      renameSync(tmp, path);
    } catch (e) {
      // 复审 R11（片C补跑2 ③）：rename 失败（Windows 目标被杀软/备份占用）即时清理 tmp
      try { unlinkSync(tmp); } catch {}
      throw e;
    }
  }

  // v0.9.0-m5.6（复审 C-P2-6）：支持 rawRef——非默认命名的历史块按账本 rawRef 读取，
  // 不再拼接默认名读错文件；坏行报错带行号。
  // v0.9.0-m5.12（B-P2-9 裁决落地）：tolerant 模式——坏行跳过 + 计数 + warn（不中断），
  // 供 wj_unfold 回灌等 best-effort 场景；wj_decompress 保持 loud 默认（交付给模型的内容
  // 必须完整，部分交付宁可失败——设计裁决：loud 是有意行为）。
  readRaw(blockId, rawRef, { tolerant = false } = {}) {
    this.lastReadBadLines = 0; // R12-P3-1/4：坏行计数暴露给调用方（pushLog/披露用）
    const path = rawRef ? join(this.dir, rawRef) : this._rawPath(blockId);
    // R15-P3-3：rawRef 越界防护——rawRef 来自账本事件（压缩器写入，可信），但手编/损坏
    // 账本可携带 ../ 指向数据目录之外；解析结果必须落在数据目录内（与 decompress 的
    // blockId 白名单同一防线家族）
    // v0.10.2 复审 P3-6：Windows 路径大小写不敏感（盘符/目录大小写漂移）——大小写敏感
    // 比较会误拒合法 rawRef；POSIX 保持大小写敏感语义不变
    // 复审 R5（片3b P3-3）：盘根部署规整——resolve('E:\') 已含尾分隔符，再拼 sep 得
    // 'E:\\'（双反斜杠），startsWith 恒 false 误拒全部合法 rawRef；尾部 sep 归一后盘根/嵌套两态皆正确
    const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
    const base = resolve(this.dir);
    const prefix = base.endsWith(sep) ? base : base + sep;
    const resolved = resolve(path);
    if (!norm(resolved).startsWith(norm(prefix))) {
      throw new BlockError('BAD_RAW_REF', `rawRef 越界（必须位于数据目录内）：${String(rawRef).slice(0, 80)}`);
    }
    if (!existsSync(path)) {
      throw new BlockError('RAW_MISSING', `块 ${blockId} 的原文缺失（rawRef=${path}），请运行 reconcile`);
    }
    // 复审 R24（外部审核 P2-7）：resolve 不解析符号链接/junction——数据目录内的链接
    // 指向目录外文件时可绕过前缀检查读取外部文件。realpath 双向核对（目标与数据根的
    // 真实路径）封口；realpath 失败（竞态删除）交由下方 readFileSync 的 RAW_MISSING 归一
    try {
      const realBase = realpathSync(base);
      const realBasePrefix = realBase.endsWith(sep) ? realBase : realBase + sep;
      if (!norm(realpathSync(resolved)).startsWith(norm(realBasePrefix))) {
        throw new BlockError('BAD_RAW_REF', `rawRef 越界（符号链接指向数据目录之外）：${String(rawRef).slice(0, 80)}`);
      }
    } catch (e) {
      if (e instanceof BlockError) throw e;
      // realpath 失败（目标消失/权限）——交由 readFileSync 归一 RAW_MISSING/UNREADABLE
    }
    let text;
    try {
      text = readFileSync(path, 'utf8');
    } catch (e) {
      // 复审 R11（片C1 P3-1）：rawRef 解析为目录（手编账本 rawRef='' → resolved=base
      // 通过前缀检查）时 existsSync 通过但 readFileSync 抛原生 EISDIR——归一为
      // BlockError 语义码，上层按 code 分支不再误判。
      // 复审 R11（片C补跑2 ②）：existsSync→readFileSync TOCTOU 窗内被持锁实例删除
      //（跨实例 unfold/reconcile）时 ENOENT 归 RAW_MISSING（真实语义：缺失，请
      // reconcile），不再误报 RAW_UNREADABLE 误导排障
      const code = e?.code;
      throw new BlockError(
        code === 'EISDIR' || code === 'ENOENT' ? 'RAW_MISSING' : 'RAW_UNREADABLE',
        `块 ${blockId} 的原文不可读（${code ?? e?.message ?? e}）：${path}`
      );
    }
    const out = [];
    const lines = text.split('\n');
    let bad = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      try {
        const o = JSON.parse(line);
        // 复审 R11（片D P3）：null/标量行按坏行计——sort 比较器解引用会抛裸 TypeError
        // 且绕过「坏行报行号」诊断口径（readAll/lastRecord 守卫族对齐）
        if (o && typeof o === 'object' && !Array.isArray(o)) out.push(o);
        else bad += 1;
      } catch (e) {
        if (!tolerant) throw new BlockError('RAW_CORRUPT_LINE', `块 ${blockId} 的原文第 ${i + 1} 行不可解析：${line.slice(0, 80)}`);
        bad += 1;
      }
    }
    this.lastReadBadLines = bad;
    // 复审 R12（收敛轮 V1 P3）：与 store/estimate 同族——自定义 onWarn 抛错不再让
    // tolerant 读取的 best-effort 语义被破坏
    if (bad > 0) { try { this.onWarn(`块 ${blockId} 的原文有 ${bad} 行损坏（tolerant 读取，已跳过）`); } catch {} }
    return out;
  }

  deleteRaw(blockId) {
    const path = this._rawPath(blockId);
    if (existsSync(path)) unlinkSync(path);
  }

  writeBlockMeta(blockId, meta) { return this.store.writeBlock(blockId, meta); }

  readBlockMeta(blockId) {
    const path = join(this.dir, `block.${blockId}.json`);
    if (!existsSync(path)) {
      throw new BlockError('BLOCK_NOT_FOUND', `块 ${blockId} 不存在`);
    }
    return JSON.parse(readFileSync(path, 'utf8'));
  }

  deleteBlockMeta(blockId) {
    const path = join(this.dir, `block.${blockId}.json`);
    if (existsSync(path)) unlinkSync(path);
  }

  getMaxBlockId() {
    if (!existsSync(this.dir)) return 0;
    const files = readdirSync(this.dir).filter((f) => /^block\.b\d+\./.test(f));
    let max = 0;
    for (const f of files) {
      const m = f.match(/^block\.b(\d+)\./);
      if (m) {
        const n = Number(m[1]);
        if (n > max) max = n;
      }
    }
    return max;
  }
}