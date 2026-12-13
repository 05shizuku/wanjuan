import { tmpdir, homedir } from 'node:os';
// src/dsh.mjs
import { createHash } from 'node:crypto';
// 万卷 DSH 插件。2026-11-14 真机契约最终修正：
//  - 不注册 ctx.on('llm/stream')。
//  - 工具定义使用 parameters 字段。
//  - render 签名修正为 (_args, value) => value，防止宿主把 args 误当返回值处理导致 content.some 崩溃。
import { readFileSync, writeFileSync, appendFileSync, statSync, existsSync, renameSync, readdirSync, mkdirSync, readlinkSync, realpathSync } from 'node:fs';
import { join, isAbsolute, dirname, resolve } from 'node:path';
import { createWanjuan, PHILOSOPHY_KEEP_DROP, DEFAULT_MODELS } from './index.mjs';
import { buildReport } from './report.mjs';
import { LockManager } from './lock.mjs'; // v0.8.0 根锁
import z from '@deepseek-ai/schemastery'; // v0.9.0-m5.4a：Config schema 用宿主同款 schemastery（3.19.0）
import { classifyWaterMark } from './gate.mjs'; // v0.9.0-m5.3：水位→动作分类（阈值单点化）
import { estimateTok } from './tokenizer.mjs';

export const name = 'wanjuan';
// compaction：M3.5 真实上下文接管必需。宿主访问控制要求先声明 inject
// （2026-11-14 真机实测：直接属性访问抛 "cannot get property without inject"）。
// 若 profile 未挂 compaction 实现导致加载失败，需在插件管理里启用原生 compaction-basic。
export const inject = ['tools', 'compaction', 'llm']; // v0.7.7 P2-12(D)：裁剪全程未使用

// v0.9.0-m5.4a：Config schema——设置页/配置目录的地基（声明后 Config.listConfigs
// 可见、行 config 获校验、DSH 设置基础设施可渲染）。字段与 apply() 实际消费一一对应。
// 形态说明：DSH 的 Config 导出须为 schemastery schema（宿主 3.19.0 同款依赖，
// wanjuan 首个有意的运行时依赖——仅 Config 声明用，运行时逻辑仍零依赖）。
export const Config = z.object({
  dir: z.string().default('.wanjuan').description('数据目录（相对 profile 根；改动会迁移会话归属，建议保持默认）'),
  shadowMode: z.boolean().default(false).description('影子模式：只记账不折叠（写类工具与桥接全部停用）'),
  logToFile: z.boolean().default(true).description('日志落盘审计（wanjuan.log.jsonl 256KB 轮转）；false 仅内存日志环'), // v0.9.0-m5.6（复审 A-P2-5/L1-11）：消费键补入声明面
  windowTtlMs: z.natural().default(1_800_000).description('窗口缓存 TTL ms（默认 1800000=30 分钟；宿主配置突变嗅探周期）'), // v0.9.0-m5.6：同上
  compactionThreshold: z.natural().default(5000).description('账本事件自压缩阈值（默认 5000）'),
  bridgeTimeoutMs: z.number().default(180_000).description('桥接超时基线 ms（默认 180000；大 span 按 srcTok 动态放大）'),
  bridgeTimeoutPerTokMs: z.number().default(1).description('每 srcTok 追加的超时 ms（默认 1 ≈ 保守 1000 tok/s 吞吐）'),
  bridgeTimeoutMaxMs: z.number().default(900_000).description('动态超时上限 ms（默认 900000 = 15 分钟）'),
}); // v0.7.7 P2-12(D)：裁剪全程未使用的 connection/tokenMeter/webServer（缩小访问面）

let _seq = 0;
const _boot = Date.now().toString(36); // v0.7.7 P2-3(D)：合成 id 带启动戳——重启后不再与历史账本碰撞
function nextMsgId() { return `m${_boot}-${++_seq}`; }
// R15-P1-1：wj_decompress 交付预算——raw 上限 16MB 全量注入会炸掉正被抢救的上下文本身。
// 预算截断 + 显式披露 + file 模式逃生口（「交付内容必须完整」裁决的对象是坏行静默丢失，
// 不是有预算的显式截断；截断永远是 loud 的）
const WJ_DECOMPRESS_TOK_BUDGET = 24_000;
const WJ_DECOMPRESS_MAX_MSGS = 500;

export function normalizeUsage(usage) { // v0.7.7：导出供形态表测试
  if (!usage) return null;

  // v0.7.7 P1-1(D)：按已知形态显式分支，绝不猜加法——OpenAI 的 prompt_tokens 是总数
  // （cached 是子集，相加即双计），Anthropic 的 input_tokens 不含 cache_read。
  // 复审 R11（片B2 P2）：全分支数值归一加固（与 recordOne tok 的 R2-P3-5/R15-P3-1 同型）
  // ——字符串 inputTokens 经 + 拼接使水位分子虚高约 10 倍，且 _lastRealInput 存字符串后
  // Number.isFinite 判 false，v0.6.31 真实水位止血被静默关闭；null 形态（N-3「宁可少一条」
  // 原则漏网）产无 degraded 标的 0-input 记录。非数值一律丢弃遥测并标记。
  const num = (v) => {
    if (v === undefined || v === null || v === '') return NaN;
    // 复审 R11（片B P3-1）：布尔/数组排除（Number(true)=1、Number([])=0 曾通过且无 degraded）
    if (typeof v === 'boolean' || Array.isArray(v)) return NaN;
    const s = typeof v === 'string' ? v.trim() : v;
    if (s === '') return NaN; // R11（片B1 P3）：空白字符串不再静默归 0
    const n = Number(s);
    // 复审 R11（片B1 P3）：负值拒绝（token 数不可为负——负值直通会让水位分子为负）
    // 复审 R24（外部审核 S3 P3）：上限 1e9——1e21 级畸形 usage 曾直达 emergency
    // 全量折叠且 baseline 吸收持久化（token 数合理上限之外即形态垃圾）
    if (!Number.isFinite(n) || n < 0 || n > 1e9) return NaN;
    return n;
  };
  if (usage.inputTokens !== undefined) {
    // 宿主契约：inputTokens = miss，cacheReadTokens = cached
    const it = num(usage.inputTokens);
    if (!Number.isFinite(it)) return { input: 0, cached: 0, degraded: 'usage-input-non-numeric' };
    const cached = num(usage.cacheReadTokens ?? 0);
    return { input: it + (Number.isFinite(cached) ? cached : 0), cached: Number.isFinite(cached) ? cached : 0 };
  }
  if (usage.prompt_tokens !== undefined) {
    // OpenAI 总数口径
    const pt = num(usage.prompt_tokens);
    if (!Number.isFinite(pt)) return { input: 0, cached: 0, degraded: 'usage-input-non-numeric' };
    const cached = num(usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens ?? usage.cached ?? 0);
    return { input: pt, cached: Number.isFinite(cached) ? cached : 0 };
  }
  if (usage.input_tokens !== undefined) {
    // Anthropic/中继：input_tokens 不含 cache_read；cache_creation 是本次真实写入
    // 上下文的量，必须计入（漏计 → 水位系统性低估 → 折叠过晚）
    const it = num(usage.input_tokens);
    if (!Number.isFinite(it)) return { input: 0, cached: 0, degraded: 'usage-input-non-numeric' };
    const cc = num(usage.cache_creation_input_tokens ?? 0);
    const cached = num(usage.cache_read_input_tokens ?? usage.cacheReadTokens ?? usage.cached_tokens ?? usage.cached ?? 0);
    return {
      input: it + (Number.isFinite(cc) ? cc : 0) + (Number.isFinite(cached) ? cached : 0),
      cached: Number.isFinite(cached) ? cached : 0,
    };
  }
  if (usage.input !== undefined) {
    // v0.7.9 N-3：语义不明（miss 还是总数未知）——按「绝不猜加法」原则丢弃遥测并标记，
    // 宁可少一条记录也不污染水位权威分子（_lastRealInput）
    return { input: 0, cached: 0, degraded: 'usage-input-semantics-unknown' };
  }
  return { input: 0, cached: 0, degraded: 'usage-shape-unknown' };
}

function recordOne(wj, message, at, seq, plugin = null, sid = null, tokenizerCtx = null) {
  if (!message) return;
  const id = message.id ?? nextMsgId();
  // 复审 R11（片M6-E P2）：tokenizerCtx = {provider, model}——M6 精确计数的透传链
  //（未传时 estimateTok 走 fallback，注册适配器即死开关）
  // M4：宿主突变吸收——同一 id 重复投递且内容变化时走 mut 事件（追加，绝不改写历史）
  const existing = wj.ledger.messages.get(id);
  if (existing && existing.status === 'active' && message.content !== undefined) {
    let oldC = null, newC = null;
    try { oldC = JSON.stringify(existing.ev.content ?? null); newC = JSON.stringify(message.content ?? null); } catch (e) {
      // 复审 R16（H2 P3）：比对序列化失败不再静默绕过 loud 通道（BigInt/循环引用是
      // 本项目认定的真实威胁形态——突变吸收失败应与 recordMut 失败同获 warn）
      try { plugin?.pushLog?.('warn', `宿主突变比对序列化失败（消息 ${id}）：${e?.message ?? e}——按新消息处理`); } catch {}
    }
    if (oldC !== null && newC !== null && oldC !== newC) {
      try {
        wj.ledger.recordMut({ id, at: at ?? Date.now(), bytes: Buffer.byteLength(newC), content: message.content, tok: estimateTok(message.content, tokenizerCtx ?? {}) });
        if (plugin && sid) plugin._mutObservedAt?.set(sid, Date.now()); // v0.9.0-m5.7：突变观测打点（rewrite 归因信号）
        return;
      } catch (e) {
        // v0.10.2 复审：突变吸收失败不再静默——吞错后走 recordMsg 对已存在 id 是 no-op，
        // 突变内容就此丢失且零信号（只读实例 store.append 抛错是常态路径）。loud 一次。
        try { plugin?.pushLog?.('warn', `宿主突变吸收失败（消息 ${id}）：${e?.message ?? e}`); } catch {}
      }
    }
  }
  wj.ledger.recordMsg({
    id,
    // v0.9.0-m5.8 复审 R2-P3-5：字符串数字 tok 无损归一（"123"→123），非数值才回退估算
    // R15-P3-1：null/undefined/空串不得走 Number() 归零（Number(null)=0 曾把宿主形态漂移
    // 的 tok:null 记成 0 tok——水位系统性低估）；显式剔除后回退 estimateTok。
    // 复审 R11（片B1 P3）：布尔/数组排除（Number(true)=1、Number([])=0 曾通过且无
    // estimateTok 回退——与 normalizeUsage.num() 同型加固）
    tok: (() => {
      const t = message.tok;
      if (t === undefined || t === null || t === '' || typeof t === 'boolean' || Array.isArray(t)) return estimateTok(message.content, tokenizerCtx ?? {});
      const n = Number(t);
      return Number.isFinite(n) && n >= 0 ? n : estimateTok(message.content, tokenizerCtx ?? {});
    })(),
    content: message.content,
    role: message.role,
    at: at ?? message.at ?? 0,
    seq,  // M3.5：宿主会话日志序号，供 compactRegion 做区间映射
  });
}

export class WanjuanPlugin {
  constructor({ config = {} } = {}) {
    this.config = config;
    this.dir = config.dir;
    this.shadowMode = !!config.shadowMode;
    this.logToFile = config.logToFile !== false; // v0.6.4：日志默认落盘（256KB 轮转），便于事后审计
    this._sessions = new Map();
    this._legacyAdopted = false; // 多会话隔离：首个会话收编根目录旧账本（升级无感），后续会话独立目录
    this._currentSessionId = null; // 最近活跃会话（工具与桥接状态的归属依据）
    this.readOnly = this.config?.readOnly === true; // v0.8.0 根锁：只读降级实例
    // 日志环：Electron 主进程的 console 在 Windows 双击启动时不可见，
    // 文件日志也不收插件的 console 输出——所以内存留一份最近 30 条，wj_report 展示。
    this.logs = [];
    this._pendingNudge = new Map();   // sessionId -> { message, turn, candidateIds }（M5.2）
    this._injectedTurns = new Map();  // sessionId -> Set<turn>（同 turn 只注一次）
    this._lastRealInput = new Map();  // sessionId -> { input, t }（最近一次真实 usage 观测，水位止血用）
    this._lastDivergeLog = new Map(); // sessionId -> t（背离日志节流，10 分钟/会话）
    this._sessionBaseline = new Map(); // sessionId -> { baseline, t }（v0.7 附加量模型：结构性开销）
this._hostSessions = new Map(); // v0.7.7 P1-4(D)：sessionId→Session——单槽 _lastHostSession 在多会话事件交错下会把 A 的 seq 区间送进 B 的表面
this._lastUsageRecord = new Map(); // v0.7.7 P1-8(D)：会话最近一次 provider/model 记录（turn/end 免全量读盘）
this._lastFpProbeMap = new Map(); // v0.7.7 E2-4：每会话独立 10 分钟探针配额（全局槽让多会话互相吃配额）
this._turnCounters = new Map(); // v0.7.7 E2-5：每会话独立 turn 计数（跨会话共享会代偿降频/陈旧判定）
this._lastDiagRecord = new Map(); // v0.9.0-m5.7：会话最近一条遥测缓存（归因时序上下文；undefined=未读盘，null=读盘无记录）
this._lastFoldAt = new Map(); // v0.9.0-m5.7：会话最近一次账本折叠时刻（compress-repay 归因窗口）
this._mutObservedAt = new Map(); // v0.9.0-m5.7：会话最近一次 mut 突变吸收时刻（rewrite 归因信号）
this._lastWindow = new Map(); // v0.9.0-m5.9：会话最近解析窗口（切窗主动预警基线）
this._calibSavedAt = new Map(); // R15-P2-1：calib 节流状态必须挂实例——旧写法 (x ?? new Map()).set() 落进一次性临时对象，README 承诺的 60s 节流从未生效（每次请求都落盘）
  }

  pushLog(level, msg) {
    // v0.6.26：带上当前会话前缀（前 8 位），多会话下日志不再跨会话混流
    // 宿主会话 ID 形如 session-xxxx——剔除前缀再取 8 位，否则前缀恒为 [session-]
    const sid = this._currentSessionId ? String(this._currentSessionId).replace('session-', '').slice(0, 8) : 'root';
    const prefixedMsg = `[${sid}] ${msg}`;
    this.logs.push({ t: Date.now(), level, msg: prefixedMsg });
    if (this.logs.length > 30) this.logs.shift();
    // 原 console 行为保留：终端启动时仍然实时可见
    const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
    try { fn(`[wanjuan] ${prefixedMsg}`); } catch {}
    this._appendLogFile(level, prefixedMsg);
  }

  // v0.6.4：日志落盘到 <数据目录>/wanjuan.log.jsonl，超 256KB 轮转保留最后 100 行
  _appendLogFile(level, msg) {
    // v0.8.0（增量④）：只读实例日志留内存——log 轮转是读-截-写三步，共享写会截掉持锁实例的日志
    if (this.readOnly || !this.logToFile || !this.dir) return;
    try {
      const path = join(this.dir, 'wanjuan.log.jsonl');
      const line = JSON.stringify({ t: Date.now(), level, msg: String(msg) }) + '\n';
      try {
        if (statSync(path).size > 262144) {
          const tail = readFileSync(path, 'utf8').trim().split('\n').slice(-100);
          // v0.9.0-m5.9（复审 A-P3）：轮转原子化（tmp+rename，对齐 diagnose.record 同款）——
          // 裸截断重写的崩溃窗口正是坏行来源
          // v0.10.3 复审 W3：tmp 唯一化对齐全库范式（Date.now-pid-rand，理由同 diagnose.mjs）
          const rtmp = `${path}.tmp-${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
          writeFileSync(rtmp, tail.join('\n') + '\n' + line, 'utf8');
          renameSync(rtmp, path);
          return;
        }
      } catch {}
      appendFileSync(path, line, 'utf8');
    } catch {}
  }

  getOrCreate(sessionId) {
    const key = String(sessionId ?? 'default');
    if (!this._sessions.has(key)) {
      // v0.6.17 多会话隔离：每会话独立账本目录（sessions/<sid>/）。
      // 首个会话收编根目录旧账本（升级无感，历史延续）；后续会话完全隔离，
      // 折叠选择不再跨会话混选，桥接 seq 恒为本会话日志位次。
      // v0.7.5 P2-2：收编归属持久化——根账本的 owner sid 记入 owner.json，此后该 sid
      // 永远映射根目录（防第二会话诞生后根账本变孤儿：块检索/raw/baseline 全部不可达）
      let ownerSid = null;
      let ownerCorrupt = false;
      try { ownerSid = JSON.parse(readFileSync(join(this.dir, 'owner.json'), 'utf8')).sid ?? null; } catch { ownerCorrupt = existsSync(join(this.dir, 'owner.json')); }
      // 复审 R21（L2 P3）：console 是 Electron 生产死信道（R12-P3-1 台账教训）——
      // 收编失败信号改 pushLog（与 245 行 dirmapping 同族），内存日志环与落盘日志可见
      if (ownerCorrupt) this.pushLog('warn', '[wanjuan] owner.json 解析失败（疑似写入中断），已拒绝根目录收编，会话走独立目录'); // v0.7.6 P2(C1)
      const legacyReady = ownerSid !== null ? key === ownerSid : (!ownerCorrupt && this._legacyAdopted !== true && !existsSync(join(this.dir, 'sessions')));
      const baseSid = key.replace(/[^\w.-]/g, '_').slice(0, 80) || 'default';
      // v0.7.9 P2-6：目录名碰撞防护——清洗映射多对一（a/b 与 a:b 同为 a_b；80 字截断）。
      // dirmapping.json 持久化 key→目录名：首见记录，base 被其他 key 占用时追加 8 位哈希；
      // 重启稳定（映射先于目录存在），已存在的老目录不受影响。
      this._dirMapping = this._dirMapping ?? new Map();
      if (this._dirMapping.size === 0) {
        try { for (const [k, v] of Object.entries(JSON.parse(readFileSync(join(this.dir, 'dirmapping.json'), 'utf8')))) this._dirMapping.set(k, v); } catch {}
      }
      let mapped = this._dirMapping.get(key);
      if (!mapped) {
        mapped = [...this._dirMapping.values()].includes(baseSid)
          ? `${baseSid}-${createHash('sha256').update(key).digest('hex').slice(0, 8)}`
          : baseSid;
        this._dirMapping.set(key, mapped);
        if (!this.readOnly) try {
          // v0.10.3 复审 W3：tmp 唯一化（Date.now-pid-rand，全库范式统一）
          const mt = join(this.dir, `.dirmapping-${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`);
          writeFileSync(mt, JSON.stringify(Object.fromEntries(this._dirMapping)), 'utf8');
          renameSync(mt, join(this.dir, 'dirmapping.json'));
        } catch (e) {
          // v0.9.0-m5.6（复审 A-P2-2）：写失败不得静默——映射丢失会在重启后重算，
          // 非 owner 会话可能从 <base>-<hash> 漂移回 <base>，旧账本目录随之不可达。
          this.pushLog('warn', `dirmapping.json 持久化失败（重启后映射重算，旧会话目录可能不可达）：${e.message}`);
        }
      }
      const sid = mapped; // 下游沿用原名
      const sessionDir = legacyReady ? this.dir : (ownerSid === key ? this.dir : join(this.dir, 'sessions', sid));
      if (legacyReady && !this.readOnly) {
        this._legacyAdopted = true;
        // v0.7.6 P2(C2)：tmp+rename 原子写（与 host-bridge.json 同款）
        try {
          // v0.10.3 复审 W3：tmp 唯一化（Date.now-pid-rand，全库范式统一）
          const otmp = join(this.dir, `.owner-${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`);
          writeFileSync(otmp, JSON.stringify({ sid: key, at: Date.now() }), 'utf8');
          renameSync(otmp, join(this.dir, 'owner.json'));
        } catch (e) {
          // v0.7.7 E2-6/E1-P2-3：写失败不得静默——sessions/ 一旦存在，重启后原 owner 会话
          // 将映射到空目录（根账本历史不可达）。_legacyAdopted 回退，下次 getOrCreate 重试补写。
          this._legacyAdopted = false;
          // 复审 R21（L2 P3）：与 222 行同族——console 死信道改 pushLog（根账本历史
          // 不可达风险必须生产可见）
          this.pushLog('warn', `[wanjuan] owner.json 写入失败（收编归属未持久化，将重试）：${e.message}`);
        }
      }
      // 复审 R11（片C2 ③）：estimator loud warn 接入 pushLog——calib 损坏/模型条目非法
      // 等信号在生产路径可见（此前 createWanjuan 缺省 noop，仅测试可见）
      const wj = createWanjuan({
        dir: sessionDir,
        compactionThreshold: this.config?.compactionThreshold,
        readOnly: this.readOnly, // v0.8.0 根锁：只读降级透传
        onWarn: (msg) => this.pushLog('warn', msg),
      });
      // v0.9.0-m5.9（复审 R6-P2-1）：orphan-mut 信号消费——重放发现的孤儿突变 loud 一次
      // （compactNow 会清 degraded，构造后立即查是唯一可靠窗口）
      if (wj.ledger.getDegraded().includes('orphan-mut')) {
        this.pushLog('warn', '账本重放发现孤儿突变事件（目标消息不存在，已跳过）——可能来自损坏或手写账本');
      }
      this._loadLearnedInto(wj); // 模型学习是全局知识，注入每个新会话
      this._attachCalibInto(wj, key, sessionDir); // v0.7.9 P1-2：k̂ 校准 + baseline/lastRealInput 回灌
      let bridgeStatus = {};
      const bridgePath = join(sessionDir, 'host-bridge.json');
      if (existsSync(bridgePath)) {
        // 复审 R28（X2 P3）：非对象形态（字符串/数组/数字）原样赋值曾让每次 markBridge
        // 对原始值赋属性抛 TypeError → 永久失效 + 每轮补桥全量重桥；损坏与 owner.json 同族 loud
        try {
          bridgeStatus = JSON.parse(readFileSync(bridgePath, 'utf8'));
          if (!bridgeStatus || typeof bridgeStatus !== 'object' || Array.isArray(bridgeStatus)) {
            this.pushLog('warn', `[wanjuan] host-bridge.json 损坏（${bridgeStatus === null ? 'null' : Array.isArray(bridgeStatus) ? 'array' : typeof bridgeStatus}），桥接状态已重置——历史终态丢失，冷启动将全量补桥`);
            bridgeStatus = {};
          }
        } catch (e) {
          this.pushLog('warn', `[wanjuan] host-bridge.json 不可读（${e?.message ?? e}），桥接状态已重置——历史终态丢失，冷启动将全量补桥`);
        }
      }
      // 复审 R29（Y1 P3）：ENOENT（新会话常态——首次 markBridge 前文件不存在）不再刷
      // 误导 warn「历史终态丢失」（与 owner.json existsSync 分流同族）
      this._sessions.set(key, { wj, sid: sessionDir, bridgeStatus });
    }
    return this._sessions.get(key);
  }

  // v0.7.9 P1-2：校准状态持久化——k̂（按 model，根目录共享跨会话收敛）+
  // baseline/lastRealInput（按会话 calib.json）。重启不再冷启动：README「已知局限」
  // 冷启动两条的根，也是第二轮复审唯一遗留 P1。
  _attachCalibInto(wj, key, sessionDir) {
    try {
      if (wj.estimator && !wj.estimator.calibFile) {
        wj.estimator.attachCalibFile(join(this.dir, 'models-calib.json'));
        if (this.readOnly) wj.estimator.readOnly = true; // v0.8.0：只读实例不落 k̂ 校准
      }
    } catch {}
    try {
      this._calibLoaded = this._calibLoaded ?? new Map();
      if (!this._calibLoaded.has(key)) {
        this._calibLoaded.set(key, true);
        const cal = JSON.parse(readFileSync(join(sessionDir, 'calib.json'), 'utf8'));
        if (cal.baseline && !this._sessionBaseline.has(key)) this._sessionBaseline.set(key, cal.baseline);
        if (cal.lastRealInput && !this._lastRealInput.has(key)) this._lastRealInput.set(key, cal.lastRealInput);
      }
    } catch {}
  }

  // 模型学习是全局知识（不属于会话）：从根目录注入会话 estimator
  _loadLearnedInto(wj) {
    try {
      const disk = JSON.parse(readFileSync(join(this.dir, 'models.learned.json'), 'utf8'));
      // 复审 R25（T1 F3）：与 mergeLearned 同族——dsh 路径的 estimator.models 是 index
      // 模块级单例 DEFAULT_MODELS，直接写曾跨数据目录实例串数据（dir2 的 learned 泄漏
      // 进 dir1 estimator）；克隆后写。
      // 复审 R29（Y2 P2）：保留键过滤——'__proto__'/'constructor'/'prototype' 经
      // Object.entries 枚举后 Object.assign 曾污染 Object.prototype（全局原型注入，
      // 幽灵模型零 degrade 直达水位分母 fail-open）
      const models = wj.estimator.models === DEFAULT_MODELS
        ? (wj.estimator.models = structuredClone(DEFAULT_MODELS))
        : wj.estimator.models;
      for (const [provider, ms] of Object.entries(disk)) {
        if (provider === '__proto__' || provider === 'constructor' || provider === 'prototype') continue;
        const pp = (models[provider] ??= {});
        // 复审 R30（Z1 P3）：model 级同款过滤——Object.assign 的 [[Set]] 语义曾让
        // model 级 '__proto__' 键改写 pp 容器的 [[Prototype]]（provider 级已滤、嵌套层漏网）
        for (const [mk, mv] of Object.entries(ms ?? {})) {
          if (mk === '__proto__' || mk === 'constructor' || mk === 'prototype') continue;
          pp[mk] = mv;
        }
      }
    } catch {}
  }

  // 工具与桥接状态的归属：显式会话身份（W30 exec.agent.session.id）优先，
  // 回退最近活跃会话（单线程事件循环下与调用方一致）
  _currentWj(sidOverride = null) {
    return this.getOrCreate(sidOverride ?? this._currentSessionId ?? 'default').wj;
  }

  // v0.7.7 P0-2(D)+P1-7(D)：块锚统一提取——先扫折叠消息的 seq（自压缩后恒空：折叠消息的
  // msg 事件已被丢弃），回退 block.seqSpan（_compactionEvents 在压缩时刻写入的唯一幸存锚），
  // 再无才判无锚。此前长会话自压缩后全部存量块永久失桥（M3.5 核心承诺失效）。
  // 极值用单趟循环（P1-3：20 万元素 Math.min(...a) 抛 RangeError）。
  blockSeqAnchors(wj, block) {
    let lo = Infinity, hi = -Infinity;
    for (const m of wj.ledger.messages.values()) {
      if (m.status !== 'folded' || m.blockId !== block.id || typeof m.ev.seq !== 'number') continue;
      if (m.ev.seq < lo) lo = m.ev.seq;
      if (m.ev.seq > hi) hi = m.ev.seq;
    }
    if (lo !== Infinity) return [lo, hi];
    if (Array.isArray(block.seqSpan) && Number.isFinite(block.seqSpan[0]) && Number.isFinite(block.seqSpan[1])) return [block.seqSpan[0], block.seqSpan[1]];
    return null;
  }

  async _toolCompress(args, sidOverride = null) {
    // v0.8.0-phase1a（第三轮 P0）：只读闸门优先于影子模式（根锁实例两者同置，只读原因更精确）
    if (this.readOnly) {
      return '只读实例：根目录锁被其他进程持有，wj_compress 需要写账本与宿主表面，请到持有根锁的实例操作。';
    }
    if (this.shadowMode) {
      return '影子模式：只提示，不真的折叠。把 shadowMode 设为 false 才生效。';
    }
    // v0.7.5 P2-1：入口快照会话指针——桥接 await 期间实时指针可能切换
    // v0.10.3 复审 W30：exec.agent.session.id（工具 dispatch 的单次调用身份）优先于单槽
    const sid = sidOverride ?? this._currentSessionId ?? 'default';
    const hostSession = this._hostSessions?.get(sid) ?? this._lastHostSession; // v0.7.7 P1-4(D)：按入口会话取
    const wj = this.getOrCreate(sid).wj;
    const before = new Set(wj.ledger.listBlocks().map((b) => b.id));
    // v0.8.2（方案①）：手动折叠的 summary 由模型自写、无自述——wj_search 命中该块时
    // 模型无从分辨这是原文还是折叠摘要。自动折叠模板已有自述，这里对手动路径补齐。
    // 可见性边界（DESIGN 附A）：脚注只进万卷摘要；宿主摘要措辞不受万卷控制。
    let manualSummary = args.summary ?? '';
    let foldNote = '';
    if (Array.isArray(args.ids)) foldNote = `原文共 ${args.ids.length} 条`;
    else if (Array.isArray(args.range)) {
      const act = wj.ledger.getActiveMessages();
      const si = act.findIndex((mm) => mm.id === args.range[0]);
      const ei = act.findIndex((mm) => mm.id === args.range[1]);
      if (si >= 0 && ei >= 0 && si <= ei) foldNote = `原文共 ${ei - si + 1} 条`;
    }
    manualSummary += `\n\n【折叠产物】${foldNote ? foldNote + '，' : ''}此块已折叠、原文不在当前上下文中；需要原文请用 wj_decompress（档案调阅，非当前记忆）。`;
    wj.compressor.compress({
      // 复审 R26（U2 P3）：模型可控参数白名单——...args 曾把 tier/seqSpan/topics 直达
      // fold 事件与桥接锚点（seqSpan 伪造可使宿主 compactRegion 压缩任意区间）
      ids: args.ids,
      range: args.range,
      summary: manualSummary,
      // 手动路径也补 sumTok（此前只有自动折叠路径传了）
      sumTok: estimateTok(manualSummary), // P0-8 + P2：单消息场景 estRaw ≡ tok，直用 estimateTok 不触发 unknown-model degrade
    });
    this._lastFoldAt?.set(sid, Date.now()); // v0.9.0-m5.7：折叠打点（compress-repay 归因窗口起点；类方法内用 this）
    if (wj.ledger.getDegraded().includes('stub-snapshot-skipped')) this.pushLog('warn', '折叠规模超 2 万条——本块未携带消息快照（stub 三无退化，字节防膨胀保险丝）'); // 复审 F3：保险丝信号 loud
    // M3.5：手动折叠后同样桥接宿主原生压缩（1M 大窗口下自然折叠稀少，
    // 手动路径同时是 M3.5 的实时验证通路）。
    const newBlock = wj.ledger.listBlocks().find((b) => !before.has(b.id));
    if (newBlock && typeof this.tryHostCompaction === 'function') {
      // v0.7.7 P0-2(D)：统一锚提取（消息扫描 → seqSpan 回退）——自压缩后仍可桥接
      const span = this.blockSeqAnchors(wj, newBlock);
      if (span) {
        const p = this.tryHostCompaction(hostSession, span[0], span[1], newBlock.id, sid);
        if (p) await p; // 等宿主压缩完成再返回——工具结果消息必须落在压缩之后，表面稳定性才成立
      }
    }
    // M5.2：压缩成功 → 消费该会话的 pending nudge（模型已响应）
    let menuNote = '';
    try {
      // v0.7.5 P2-1：用入口快照 sid（await 期间实时指针可能切换）
      const pending = this._pendingNudge.get(sid);
      if (pending && newBlock && (pending.candidates?.length ?? 0) > 0) {
        // v0.7.6 P2(C2)：用折叠后账本的真实 id 集——range 折叠时 args.ids 为空，旧判定恒 miss。
        const foldedIds = new Set();
        for (const m of wj.ledger.messages.values()) {
          if (m.status === 'folded' && m.blockId === newBlock.id) foldedIds.add(m.ev.id);
        }
        // R15-P2-3：只清命中的候选——旧语义 any-hit 清全部候选，模型只折了一个候选时，
        // 其余候选的 3-strike reject 状态被旁路洗白（降频生命周期漏气，越折越爱提）
        const hitCandidates = pending.candidates.filter((c) => foldedIds.has(c.range?.[0]) || foldedIds.has(c.range?.[1]));
        wj.nudge.pruneFolded(foldedIds); // 复审 R9（片C P3）：起点已被折叠的旧降频键不可达，折叠即清理
        if (hitCandidates.length > 0) {
          wj.nudge.recordAcceptCandidates(hitCandidates);
          this.pushLog('log', `[nudge] 接受：折叠覆盖 ${hitCandidates.length}/${pending.candidates.length} 个候选，已按命中候选清账`);
          // R16（真机边界收尾，12-05 9c9f633a 实测）：成功侧披露——模型手里还拿着旧菜单
          // 文本，第一次成功折叠后菜单即整份清账，其余候选有效性不再受保护；不披露则
          // 模型沿用旧菜单 → 撞「区间无效」错误。错误侧提示 m5.16 已有，这里补成功侧。
          menuNote = `；nudge 菜单已消耗（本次命中 ${hitCandidates.length}/${pending.candidates.length} 个候选）——旧菜单其余候选可能已失效，请勿继续沿用，继续压缩请自行判断区间或等最新提醒`;
        }
      }
      this._pendingNudge.delete(sid);
    } catch (e) {
      this.pushLog('warn', `[nudge] accept 记账失败：${e.message}`);
    }
    return `✅ 已折叠${menuNote}`;
  }

  // v0.6.2 补桥：对「账本已折、宿主未折」的历史块补发 compactRegion，
  // 修复审查指出的「白折」错位（水位低估、真实上下文仍堆满老消息）。
  // 复审 R6（片2 P2-2）：sidOverride 入口——自动补桥在 foldBridge 链 settle 后才执行
  // （多批可达 15min+），期间 _currentSessionId 可能切走；调度方快照发起会话传入，
  // 限流键与 entrySid 恒归发起会话（A 刚折的块不再延迟到 A 复活才有补桥）。
  async _toolReconcile(sidOverride = null) {
    // v0.8.0-phase1a（第三轮 P0）：只读闸门优先于影子模式
    if (this.readOnly) return '只读实例：根目录锁被其他进程持有，wj_reconcile 需要写账本与宿主表面，请到持有根锁的实例操作。';
    if (this.shadowMode) return '影子模式：不执行补桥。';
    if (!this.tryHostCompaction || !this.dir) return '桥接未初始化（config.dir 未设置？）。';
    if (!this._lastHostSession) return '跳过（尚无宿主 session 引用，等首个会话事件后可用）。';
    // v0.7.5 P1-1：入口快照会话指针——循环 await（桥接最长 180s）期间实时指针可能切到
    // 其他会话，把 A 的 seq 区间错压到 B 的 surface、把 A 的块状态写进 B 的 host-bridge.json
    const entrySid = sidOverride ?? this._currentSessionId ?? 'default';
    const hostSession = this._hostSessions?.get(entrySid) ?? this._lastHostSession; // v0.7.7 P1-4(D)：按入口会话取
    const srec = this.getOrCreate(entrySid);
    const wj = srec.wj;
    const bridgeStatus = srec.bridgeStatus ?? {};
    const out = [];
    // v0.6.16 P1-2：清理超 24h 的 ok 记录，防 host-bridge.json 无限膨胀。
    // 只清 ok：其重试落在「not found → skip」上，代价为零；skip 是终态，清了会重烧 LLM。
    try {
      const cutoff = Date.now() - 24 * 60 * 60 * 1000;
      let pruned = false;
      for (const [bid, brec] of Object.entries(bridgeStatus)) {
        if ((brec.status === 'ok') && (brec.at ?? 0) < cutoff) { delete bridgeStatus[bid]; pruned = true; }
      }
      if (pruned) {
        srec.bridgeStatus = bridgeStatus;
        const bp = join(srec.sid, 'host-bridge.json');
        // v0.10.3 复审 W3：tmp 唯一化（Date.now-pid-rand，全库范式统一）
        const tp = `${bp}.tmp-${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
        writeFileSync(tp, JSON.stringify(bridgeStatus, null, 2), 'utf8');
        renameSync(tp, bp);
      }
    } catch {}
    // v0.7.7 P0-2(D)+E2-3：单趟扫描建 blockId→[lo,hi] 索引（blockSeqAnchors 逐块全扫
    // 会复活 P1-7 的 O(块×消息) 形态：实测 1000 块 × 5 万消息 346ms 同步阻塞）。
    // 自压缩后折叠消息不在账本，回退 block.seqSpan——「无 seq 锚」曾让长会话永久失桥。
    const spanByIdx = new Map();
    for (const m of wj.ledger.messages.values()) {
      if (m.status !== 'folded' || typeof m.ev.seq !== 'number' || !m.blockId) continue;
      const cur = spanByIdx.get(m.blockId);
      if (!cur) spanByIdx.set(m.blockId, [m.ev.seq, m.ev.seq]);
      else { if (m.ev.seq < cur[0]) cur[0] = m.ev.seq; if (m.ev.seq > cur[1]) cur[1] = m.ev.seq; }
    }
    let bridged = 0;
    const recT0 = Date.now();
    for (const b of wj.ledger.listBlocks()) {
      // v0.10.2 复审 P3-5：promote 虚拟父块本无锚（无 ids/seqSpan，range=null）——
      // 「无 seq 锚」输出是纯噪音（父块内容经叶子块可达），静默跳过
      if (b.range == null && !Array.isArray(b.ids)) continue;
      const span = spanByIdx.get(b.id) ?? (Array.isArray(b.seqSpan) && Number.isFinite(b.seqSpan[0]) && Number.isFinite(b.seqSpan[1]) ? [b.seqSpan[0], b.seqSpan[1]] : null);
      if (!span) { out.push(`${b.id}: 跳过（无 seq 锚，宿主无法定位区间）`); continue; }
      const [start, end] = span;
      const st0 = bridgeStatus?.[b.id]?.status;
      if (st0 === 'ok') { out.push(`${b.id}: 已打通（seq ${start}→${end}），跳过`); continue; }
      if (st0 === 'skip') {
        // v0.8.1：不平衡类 skip 不再是死终态——tryHostCompaction 已支持 end/start 边界
        // 回退重试，这类块补桥即可通过；且宿主边界校验先于 LLM 摘要，失败重试零成本。
        // 其余 skip（区间不在表面/摘要不缩）维持终态，防每轮重烧 LLM。
        const skipErr = String(bridgeStatus[b.id]?.error ?? '');
        // 复审 R11（片B P2-2）：与 classifyBridgeError 小写化同源——消费点同步（大小写
        // 漂移时该类 skip 从「可重试」退化为死终态）
        if (skipErr.toLowerCase().includes('not a balanced boundary')) {
          out.push(`${b.id}: skip 原因是边界不平衡（v0.8.1 已支持边界回退），重试`);
        } else {
          out.push(`${b.id}: 已终态（${skipErr.slice(0, 300)}），跳过`);
          continue;
        }
      }
      if (st0 === 'pending') {
        // v0.6.16 P0-2：pending 超 3 分钟即僵尸（崩溃/挂起遗留）——按 failed 重试，不再永久跳过。
        // 同进程内 in-flight 的桥接 at 是新鲜的，仍受保护。
        const stAt = bridgeStatus?.[b.id]?.at ?? 0;
        if (Date.now() - stAt < 3 * 60 * 1000) { out.push(`${b.id}: 桥接进行中（${Math.round((Date.now() - stAt) / 1000)}s），跳过`); continue; }
        // R9-P2-1：分批串行链活跃期（inFlight>0 覆盖整链，批间仅微任务间隙）豁免僵尸判定——
        // 多批装填时 pending 'at' 停在装填时刻、等 thunk 开跑，非僵尸（误判会并发 compactRegion）
        if ((this._bridgeInFlight ?? 0) > 0) { out.push(`${b.id}: pending 超时但折叠链在途（inFlight），豁免僵尸判定`); continue; }
        out.push(`${b.id}: pending 超时（僵尸），按 failed 重试`);
      }
      if (st0 === 'failed') {
        // v0.6.24 修复A：failed 冷却 30 分钟——超窗口场景（如 1M 切 256K 后全量折叠，
        // 宿主摘要必然 context length exceeded）会形成「每 10 分钟重试→失败→再标记」
        // 的死循环（日志刷屏 + 空 LLM 调用）。冷却期内跳过，30 分钟后允许重试一次。
        const fAt = bridgeStatus?.[b.id]?.at ?? 0;
        if (Date.now() - fAt < 30 * 60 * 1000) {
          out.push(`${b.id}: 上次桥接失败（${Math.round((Date.now() - fAt) / 60000)} 分钟前），冷却中跳过`);
          continue;
        }
        out.push(`${b.id}: failed 冷却结束，重试`);
      }
      // v0.7.9 P2-10：单次预算——最多 3 块 / 300s，超出部分下轮继续（防宿主工具超时中途掐断成僵尸抖动）
      if (bridged >= 3 || Date.now() - recT0 > 300 * 1000) {
        out.push(`（预算用尽：本轮已补 ${bridged} 块，其余下轮继续）`);
        break;
      }
      bridged += 1;
      const p = this.tryHostCompaction(hostSession, start, end, b.id, entrySid); // v0.7.5 P1-1：快照
      if (p) await p;
      // v0.6.21 P0：读 srec.bridgeStatus（markBridge 原地修改该记录）——
      // 全局单槽在 await 期间可能已被其他会话的事件切换覆盖（v0.10.2 复审 P3-1：
      // 旧全局槽 plugin._bridgeStatus 死代码已删，状态唯一事实源是会话记录）
      const st = srec.bridgeStatus?.[b.id]?.status ?? '未知';
      const err = srec.bridgeStatus?.[b.id]?.error;
      // v0.6.25：截断放宽到 300，宿主拒绝原因（如 context length exceeded 的具体数值）可直接定位
      out.push(`${b.id}: seq ${start}→${end} → ${st}${err ? '（' + err.slice(0, 300) + '）' : ''}`);
    }
    // v0.8.5 P2-5：孤儿档案回收——writeRaw 成功后 recordFold 前崩溃会留下无主 raw/meta
    // （DESIGN §5 承诺 reconcile 回收并计数）。移入 archive/orphan-<ts>/，原文仍可达。
    try {
      const orphans = [];
      for (const f of readdirSync(srec.sid)) {
        const m = f.match(/^block\.(b\d+)\.(raw\.jsonl|json)$/);
        if (m && !wj.ledger.getBlock(m[1])) orphans.push(f);
      }
      if (orphans.length > 0) {
        const odir = join(srec.sid, 'archive', `orphan-${Date.now()}`);
        mkdirSync(odir, { recursive: true });
        for (const f of orphans) renameSync(join(srec.sid, f), join(odir, f));
        this.pushLog('warn', `档案回收：${orphans.length} 个孤儿 raw/meta 移入 archive/orphan-*（DESIGN §5）`); // v0.8.5 修正：类方法内无 plugin 闭包（原写法 ReferenceError 被 catch 吞——文件移走但零日志）
        out.push(`（档案回收：${orphans.length} 个孤儿已归档）`);
      }
    } catch {}
    return out.length ? out.join('\n') : '没有需要补桥的块。';
  }
}

function buildTools(plugin) {
  const makeTool = (name, description, properties, required, rawHandler) => {
    // v0.10.3 复审 W30（第 7 轮，红队裁决 2 推翻后缓解）：宿主真实契约为两参
    //（dsh-tools: `tool.execute(exec.arguments, exec)`，exec.agent.session.id 被宿主
    // 生产路径消费）——透传 exec 供各工具解析显式会话身份，消除「多会话事件交错
    // 插入 → _currentSessionId 单槽错绑」的竞态面；exec/agent 缺失（测试直调/旧宿主）
    // 自动回退单槽，行为不变（向后兼容）。
    const wrappedHandler = async (args, exec) => {
      try {
        const result = await rawHandler(args, exec);
        const text = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
        return { content: [{ type: 'text', text }] };
      } catch (err) {
        return { 
          isError: true, 
          content: [{ type: 'text', text: `执行失败: ${err.message}` }] 
        };
      }
    };

    return {
      name,
      description,
      parameters: {
        type: 'object',
        properties,
        required,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            content: { type: 'array' },
            isError: { type: 'boolean' }
          },
          required: ['content']
        },
        render: (_args, value) =>
          Array.isArray(value) ? value :
          Array.isArray(value?.content) ? value.content :
          [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      handler: wrappedHandler,
      execute: wrappedHandler,
    };
  };

  return [
    makeTool(
      'wj_compress',
      `${PHILOSOPHY_KEEP_DROP}\n把指定区间的消息折叠为摘要。summary 必须丢弃可恢复细节，只保留因果与结论。`,
      {
        range: { type: 'array', items: { type: 'string' }, description: '要折叠的消息 ID 区间（与 ids 二选一）' },
        ids: { type: 'array', items: { type: 'string' }, description: '显式消息 ID 集合（UUID 主机推荐，优先于 range）' },
        summary: { type: 'string', description: '摘要内容' },
      },
      ['summary'],
      (args, exec) => plugin._toolCompress(args, exec?.agent?.session?.id ?? null) // W30：单次调用身份优先
    ),
    makeTool(
      'wj_reconcile',
      '补桥：对账本已折叠但宿主原生压缩未打通的历史块，补发 compactRegion。修复「账本折了、真实上下文还在」的错位。',
      {},
      [],
      (_args, exec) => plugin._toolReconcile(exec?.agent?.session?.id ?? null) // W30：单次调用身份优先（sidOverride 入口复用）
    ),
    makeTool(
      'wj_decompress',
      '调阅已折叠块的原文（档案只读：不改变折叠状态，块可反复调阅）。需要把原文恢复为活跃消息请用 wj_unfold。',
      {
        blockId: { type: 'string', description: '块 ID' },
        mode: { type: 'string', description: 'context（默认，返回原文，超预算截断）或 file（返回 raw 文件路径）' },
      },
      ['blockId'],
      (args, exec) => {
        // v0.10.1（第 15 轮设计裁决）：context 模式不再写账本（档案只读）——只读实例可调阅。
        // 旧闸门的前提「context 恢复需要写账本（recordUnfold）」已随消费语义一并退役。
        const wj = plugin._currentWj(exec?.agent?.session?.id ?? null); // W30：单次调用身份优先，回退当前活跃会话
        const res = wj.restorer.decompress(args.blockId, args.mode ?? 'context');
        // 复审 R11（片D P3）：null = 父块 children 全 gone（幂等）——转提示文案
        //（原实现返回字符串提示，null 化后由此处统一转译）
        if (res === null) {
          return `块 ${args.blockId} 的子块已全部展开过（无剩余可恢复内容）`;
        }
        // 复审 R16（片E2a P2）：file 模式父块返回路径数组——与 context 消息数组消费分离
        //（路径不占 token 预算、不进「原文」包装——原实现把路径当消息逐条 estimateTok
        //（恒 1 tok）后装进「原文」字段，契约错配；此修复曾在 2dc0d32 引入后意外丢失，补回）
        if (args.mode === 'file' && Array.isArray(res)) {
          return { 说明: '以下为档案 raw 文件路径（file 模式，路径已做越界与存在性校验，按需读取）', 路径: res };
        }
        // v0.8.2（方案③）：档案免责声明——decompress 取回的是万卷自己存的副本，
        // 宿主表面被折的那段模型看到的仍是摘要；防止把档案调阅当当前记忆。
        if (Array.isArray(res)) {
          // R15-P1-1：预算闸门——按 token 预算截断（头部优先，原文按 seq 升序），
          // 截断必须显式披露并指路 file 模式；绝无静默丢内容。
          // 复审 R11（片B1 P3）：首条超预算同样 break（旧写法 shown.length>0 豁免首条
          // ——单条 >24K 消息仍全量注入反向压垮正被抢救的上下文）；空结果 loud 指路 file
          let shown = [];
          let usedTok = 0;
          for (const m of res) {
            if (shown.length >= WJ_DECOMPRESS_MAX_MSGS) break;
            const t = estimateTok(m?.content);
            if (usedTok + t > WJ_DECOMPRESS_TOK_BUDGET) break;
            shown.push(m);
            usedTok += t;
          }
          if (shown.length === 0 && res.length > 0) {
            return `⚠️ 预算截断：本块首条消息即超预算（约 ${estimateTok(res[0]?.content)} tok > ${WJ_DECOMPRESS_TOK_BUDGET}），无法注入——请用 wj_decompress(mode:"file") 取文件路径后按需读取。`;
          }
          const skipped = res.length - shown.length;
          return {
            说明: '以下原文来自万卷档案（wj_decompress 档案调阅），是只读调阅——块保持折叠状态、可反复调阅，本结果不在后续上下文中；宿主侧该段仍是折叠摘要。如需引用请注明来源是档案。'
              + (skipped > 0 ? ` ⚠️ 预算截断：仅返回前 ${shown.length} 条（约 ${usedTok} tok，预算 ${WJ_DECOMPRESS_TOK_BUDGET}），另有 ${skipped} 条未返回——需要完整原文请用 wj_decompress(mode:"file") 取文件路径后按需读取。` : ''),
            恢复条数: shown.length,
            ...(skipped > 0 ? { 未返回条数: skipped, 截断: true } : {}),
            原文: shown,
          };
        }
        return res; // file 模式返回路径字符串；父块幂等提示字符串
      }
    ),
    makeTool(
      'wj_search',
      '在折叠块中检索（注意：仅支持子串/连续短语匹配，暂不支持多词分词 AND 检索；检索范围为块摘要与主题，原文请用 wj_decompress）。',
      { query: { type: 'string', description: '检索词' } },
      ['query'],
      (args, exec) => {
        const wj = plugin._currentWj(exec?.agent?.session?.id ?? null); // W30：单次调用身份优先，回退当前活跃会话
        const res = wj.restorer.search(args.query);
        // v0.8.3 R1b：meta 撕裂的块显式排除并告知——不再静默消失
        if (res.metaErrors.length > 0) {
          return `⚠️ ${res.metaErrors.length} 个块的元数据不可读（疑似写入中断撕裂），已从本次检索排除：${res.metaErrors.join('、')}。可用 wj_decompress(mode:file) 按 raw 兜底取原文。\n` + JSON.stringify(res.matches, null, 2);
        }
        return res.matches;
      }
    ),
    makeTool(
      'wj_unfold',
      '把已折叠块的全部消息恢复为活跃（纯账本记账修复：不投递原文进上下文）。用于误折叠纠正；需要看原文细节请用 wj_decompress。',
      { blockId: { type: 'string', description: '要恢复的块 ID（如 b1）' } },
      ['blockId'],
      (args, exec) => {
        // v0.8.0-phase1a（第三轮 P0）：只读闸门——unfold 写账本（recordUnfold → Store.append）
        if (plugin.readOnly) return '只读实例：根目录锁被其他进程持有，wj_unfold 需要写账本，请到持有根锁的实例操作。'; // 误折叠纠正仍需写账本；只读调阅原文请用 wj_decompress
        // 复审 R6（片2 P3-1）：影子模式闸门——Config 声明「写类工具全停」，unfold 与
        // wj_compress/wj_reconcile 同族（写账本），此前漏 gate 与声明面矛盾
        if (plugin.shadowMode) return '影子模式：只提示，不真的折叠——wj_unfold 的账本写入已停用。';
        const wj = plugin._currentWj(exec?.agent?.session?.id ?? null); // W30：单次调用身份优先，回退当前活跃会话
        // 不调 getBlock：unfold 的 _apply 会删除块记录（BlockError），消息计数天然幂等
        let count = 0;
        for (const m of wj.ledger.messages.values()) {
          if (m.status === 'folded' && m.blockId === args.blockId) count += 1;
        }
        if (count === 0) return `块 ${args.blockId} 当前没有折叠中的消息（可能已恢复过或不存在）`;
        const blockRec = wj.ledger.getBlock(args.blockId); // R13-P2-2：unfold 删除块记录前取 rawRef（与 decompress 双入口对称）
        wj.ledger.recordUnfold({ block: args.blockId, why: 'repair' });
        // v0.9.0-m5.9（F1 伴随）：修复路径同样回灌 content 轴（读本块 raw 填内存 ev，不落盘）——
        // 否则「unfold(repair) → 再折叠」同样丢 content 轴（decompress 路径的残余面）
        let disc = '';
        try {
          const rawMsgs = wj.blocks.readRaw(args.blockId, blockRec?.rawRef || undefined, { tolerant: true }); // B-P2-9 裁决 + R13-P2-2 rawRef 对称
          // 复审 R29（Y1 P2）：缺失集快照必须在 enrichFromRaw【之前】——enrich 同步回灌
          // 内存 ev.content，快照取在之后则 lackedBefore 恒空（第 28 轮修复把 R27 mut
          // 持久化完全架空，端到端复现：stub 块 unfold mut=0、重启 content 再丢失）
          const lackedBefore = new Set((Array.isArray(blockRec?.ids) ? blockRec.ids : [])
            .filter((id) => { const mm = wj.ledger.messages.get(id); return mm && mm.status === 'active' && mm.ev.content === undefined; }));
          wj.restorer.enrichFromRaw(rawMsgs);
          // 复审 R27（W2 F5）：回灌持久化——enrichFromRaw 只改内存（设计上不落盘事件），
          // compactNow 后 unfold 的 stub-active 消息重启即丢 content，再折叠产出无 content
          // 空壳 raw 且旧块被孤儿回收（三连复现实证）。回灌本质是「账本消息获得 content」
          // 的突变——走 mut 事件持久化（账本事实：内容在 unfold 后可再折叠复原）
          try {
            const nowMs = Date.now();
            // 复审 R28（X2 P3）：只对「enrich 前确实缺 content」的成员写 mut——普通块
            //（折叠前本有 content，fold 只改状态不删 ev.content）曾全量重写 mut（事件数
            // 近乎翻倍的写放大）
            const mutFailed = [];
            for (const m of wj.ledger.getActiveMessages()) {
              if (!lackedBefore.has(m.id)) continue;
              // v0.10.3 复审 W31（第 7 批端到端冒烟 P2）：结构化 content 放行——与 enrichFromRaw
              // 同步（宿主 ContentBlock[] 主形态原被字符串硬守卫挡住，mut 零持久化重启即三无）。
              // bytes 统一 JSON 口径（W31 复审 nit1 修正：与 recordOne 的
              // Buffer.byteLength(JSON.stringify(newC)) 逐位一致，消除跨路径审计漂移）；
              // 不可序列化（循环引用等）计入 mutFailed loud，消毒管线兜底语义不变。
              // 空串静默跳过（nit2 登记：无信息量不落 mut，raw 兜底恒在，非失败不计 mutFailed）。
              const c = m.content;
              if (c === undefined || c === null || (typeof c === 'string' && c.length === 0)) continue;
              try {
                let bytes;
                try {
                  bytes = Buffer.byteLength(JSON.stringify(c));
                } catch (se) {
                  mutFailed.push(m.id); // 不可序列化 content：比对/持久化无意义，loud 后跳过
                  continue;
                }
                wj.ledger.recordMut({ id: m.id, at: nowMs, bytes, content: c, tok: m.tok ?? 0 });
              } catch (e) {
                mutFailed.push(m.id); // 复审 R28（X1 F2）：部分失败不再静默——重启丢 content 需信号
              }
            }
            if (mutFailed.length > 0) plugin.pushLog('warn', `[unfold] ${mutFailed.length} 条消息的 content 持久化（mut）失败：${mutFailed.slice(0, 5).join('、')}——重启后将再丢失，考虑重新 unfold`);
          } catch {}
          const badLines = wj.blocks.lastReadBadLines ?? 0;
          // R12-P3-2 + R13 深化：披露口径 = 块内恢复后仍缺 content 的条数——覆盖「坏行」与
          // 「整行丢失」两种形态（enrichFromRaw 的 raw 作用域计数盖不住后者）
          const missingContent = (Array.isArray(blockRec?.ids) ? blockRec.ids : [])
            .filter((id) => { const mm = wj.ledger.messages.get(id); return mm && mm.status === 'active' && mm.ev.content === undefined; }).length;
          if (missingContent > 0) disc = `；${missingContent} 条消息 content 未能回灌${badLines > 0 ? `（raw 有 ${badLines} 行损坏）` : ''}`;
          if (badLines > 0) plugin.pushLog('warn', `[unfold] 块 ${args.blockId} 的 raw 有 ${badLines} 行损坏（tolerant 跳过）——content 轴部分回灌`); // R13-P1-1：类外箭头无 this，必须用 plugin（原 this.pushLog 触发即 TypeError）
        } catch (e) {
          plugin.pushLog('log', `[unfold] content 回灌跳过（raw 不可读：${e.message}）——原文可达由 raw 归档兜底`); // R13-P1-1：同上
        }
        return `✅ 已恢复 ${count} 条消息为活跃（纯账本记账：原文未投递上下文；水位判定走真实 input，不会因此误折叠）${disc}`;
      }
    ),
    makeTool(
      'wj_report',
      '生成缓存命中率与责任归属报告。可选 logTail 深读落盘日志尾部（事故现场审计）。',
      { logTail: { type: 'number', description: '额外读取 wanjuan.log.jsonl 尾部行数（≤200，缺省 0 只看内存日志环）' } },
      [],
      (args, exec) => {
        const wj = plugin._currentWj(exec?.agent?.session?.id ?? null); // W30：单次调用身份优先；v0.6.19：跟随当前活跃会话（与 wj_compress 一致）
        if (!wj || !wj.diagnoser || typeof wj.diagnoser.readAll !== 'function') {
          throw new Error('诊断器尚未初始化');
        }
        // Diagnoser.size() 在 diagnose.mjs 里就是 readAll().length——每次从磁盘
        // requests.jsonl 现数，并非内存态。以磁盘为唯一数据源，报总数、时间跨度，
        // 并在用量字段全为零时给出校准提示。
        let rs;
        try {
          rs = wj.diagnoser.readAll();
        } catch (e) {
          return `万卷报告：requests.jsonl 读取失败：${e.message}`;
        }
        const total = rs.length;
        let span = '';
        if (total > 0) {
          const fmt = (t) => (typeof t === 'number' ? new Date(t).toLocaleTimeString('zh-CN', { hour12: false }) : '?');
          span = `，时间跨度 ${fmt(rs[0].t)} → ${fmt(rs[total - 1].t)}`;
        }
        const zeroUsage = rs.filter((r) => !(r.input > 0)).length;
        const warn = zeroUsage === total && total > 0 ? '；⚠️ 全部记录 input=0，用量钩子还没取到真实 token 数（M1 校准未接通）' : '';
        // 日志环：附最近 10 条，聊天里直接看水位/折叠/桥接动态
        let logTail = '';
        const logs = Array.isArray(plugin.logs) ? plugin.logs.slice(-10) : [];
        if (logs.length > 0) {
          const fmtT = (t) => (typeof t === 'number' ? new Date(t).toLocaleTimeString('zh-CN', { hour12: false }) : '?');
          logTail = '\n最近日志：\n' + logs.map((l) => `  [${fmtT(l.t)}] ${l.level} ${l.msg}`).join('\n');
        }
        // v0.6.5：可选深读落盘日志（事故现场不重启也能看）
        let deepLog = '';
        // 复审 R29（Y2 P3）：整数化——小数入参（0.5）经 slice(-0.5)→-0 曾突破 ≤200 行
        // 契约全量注入落盘日志（事故现场审计场景反向压垮上下文）
        const want = Math.min(Math.max(0, Math.floor(Number(args?.logTail) || 0)), 200);
        if (want > 0 && plugin.dir) {
          try {
            const lp = join(plugin.dir, 'wanjuan.log.jsonl');
            if (existsSync(lp)) {
              const fmtD = (t) => (typeof t === 'number' ? new Date(t).toLocaleTimeString('zh-CN', { hour12: false }) : '?');
              const lines = readFileSync(lp, 'utf8').trim().split('\n').slice(-want);
              deepLog = '\n落盘日志尾部：\n' + lines.map((l) => {
                try { const o = JSON.parse(l); return `  [${fmtD(o.t)}] ${o.level} ${o.msg}`; } catch { return `  ${String(l).slice(0, 120)}`; }
              }).join('\n');
            } else deepLog = '\n落盘日志：尚无文件';
          } catch (e) { deepLog = `\n落盘日志读取失败：${e.message}`; }
        }
        // v0.6.19：月报接线（buildReport 终于上生产——命中率/责任归属/块统计）
        let monthly = '';
        try {
          monthly = '\n\n' + buildReport({ dir: wj.dir, rootDir: plugin.dir, ledger: wj.ledger, diagnoser: wj.diagnoser }); // R13-P3-1：锁读数据根
        } catch (e) { monthly = '\n\n月报生成失败：' + e.message; }
        // v0.9.0-m5.9（P0 静默只读教训闭环）：实例状态入报——readOnly/shadowMode/根锁/原因
        // 一个 report 就能发现「静默只读瘫痪」这类问题（第 1 轮 P0-1 的事故复盘）
        let lockLine = '';
        try {
          const lk = plugin._lock;
          lockLine = `本实例：readOnly=${plugin.readOnly}${plugin.shadowMode ? '，shadowMode=true' : ''}${lk ? `，根锁=${lk.acquired ? '已持有' : '未持有'}` : '，根锁状态未知'}${plugin.readOnly && lk?.reason ? `（${String(lk.reason).replace(/\r?\n/g, ' ')}）` : ''}`; // 复审 R8-P3-4：reason 清洗换行防破版式
        } catch {}
        return `万卷报告：${lockLine}\nrequests.jsonl 累计 ${total} 条${span}${warn}。${logTail}${deepLog}${monthly}`;
      }
    ),
  ];
}

export function apply(ctx, config = {}) {

  // v0.7.6 P1(C2)：幂等 apply——ctx.on 是累加语义，重复 apply 会双监听：双 Store 交错追加、
  // 同批消息折成双块、nudge 每 turn 双注入。
  if (ctx._wj) {
    try { ctx._wj.pushLog('warn', '重复 apply：已存在活跃实例，直接复用（如需重载请重启宿主）'); } catch {}
    return ctx._wj;
  }
  // v0.7.7 P2-4(D)：config.dir 校验——缺失时 join(undefined) 会在每个事件上炸 catch，
  // 且 catch 块自身再炸一次（existsSync(join(...))），冒泡成每事件一条 warn。
  // 2026-11-28（DSH Desktop 2.0.18 迁移真机）：新版宿主不传 dir（bundle patch 未应用），
  // 旧逻辑「缺失即影子」会把真账本晾在一边写系统临时目录。现在先补默认 .wanjuan，
  // 交给下面的锚定逻辑去找 profile；锚不上才落影子兜底。
  if (!config || typeof config.dir !== 'string' || !config.dir.trim()) {
    console.warn('[wanjuan] config.dir 缺失——按默认 .wanjuan 锚定 profile（DSH Desktop 2.0 迁移口径）');
    config = { ...(config ?? {}), dir: '.wanjuan' };
  }
  // 2026-11-28（DSH Desktop 2.0.18 迁移真机）：新版宿主把 bundle patch 的相对 dir 原样
  // 透传，join() 落进进程 cwd（真机：mkdir 'C:\Windows\system32\.wanjuan' 被拒）。
  // 这里自补解析：相对 dir 锚定到「哪个 profile 的 node_modules 里有 wanjuan」——
  // 直接看存在性，不玩 realpath 比对（2026-11-28 第二版：比对版在宿主里静默失败）。
  if (config && typeof config.dir === 'string' && config.dir.trim() && !isAbsolute(config.dir)) {
    const home = String(process.env.DSH_HOME ?? '').trim() || join(homedir(), '.dsh');
    const profilesDir = join(home, 'profiles');
    let anchor = null;
    try {
      const all = readdirSync(profilesDir).map((p) => join(profilesDir, p));
      const withWj = all.filter((p) => existsSync(join(p, 'node_modules', 'wanjuan')));
      // v0.9.0-m5.6（复审 L1-3）：多 profile 都装了 wanjuan 时 readdir 顺序不可靠——
      // 优先选已有 .wanjuan 数据目录的（数据连续性）；仍多于一个时全部列出供排查。
      const withData = withWj.filter((p) => existsSync(join(p, '.wanjuan')));
      anchor = (withData[0] ?? withWj[0]) ?? null;
      if (withWj.length > 1) console.warn('[wanjuan] 多个 profile 含 wanjuan（' + withWj.length + ' 个），锚定: ' + anchor + '；全部: ' + withWj.join(' , '));
    } catch {
      /* profiles 目录读不到：走影子兜底 */
    }
    if (anchor) {
      const oldDir = config.dir;
      config = { ...config, dir: join(anchor, oldDir) };
      console.warn('[wanjuan] relative dir anchored to profile: ' + config.dir + ' (was ' + oldDir + ')');
    } else {
      console.warn('[wanjuan] WARN cannot anchor relative dir, DSH_HOME=' + home + ', falling back to shadow');
      // v0.9.0-m5.6（复审 A-P2-1）：兜底目录按进程唯一（_boot），多进程/多测试并发不再互踩根锁
      config = { ...config, dir: join(tmpdir(), `wanjuan-shadow-${_boot}`), shadowMode: true };
    }
  }  // v0.8.0 第一批（根锁）：插件级 LockManager——同一根目录的第二个实例降级只读，
  // 双写撕裂在入口处根绝。半截锁先等再读；无法确认持有者死亡宁可只读（复审冻结方案）。
  const lock = new LockManager({ dir: config.dir, bootId: _boot, onWarn: (m) => console.warn(m) });
  lock.acquire();
  if (lock.readOnly) {
    config = { ...config, readOnly: true, shadowMode: true };
    console.warn('[wanjuan] 本实例以只读模式运行（根目录锁被其他进程持有）：账本事件不入账、折叠/桥接停用；wj_report / wj_search / wj_decompress(file) 仍可用');
  }
  const plugin = new WanjuanPlugin({ config });
  plugin._lock = lock; // v0.9.0-m5.9：锁状态入插件（wj_report 只读/锁段数据源，P0 静默只读教训）
  ctx._wj = plugin;

  // M4.5：启动环境探针——压缩服务缺失时大声告知，避免静默待机
  try {
    const hasCompaction = ctx.compaction && typeof ctx.compaction.compactRegion === 'function';
    if (!hasCompaction) {
      plugin.pushLog('warn', [
        '══════════════════════════════════════════════════════════',
        '⚠️ [万卷] 未检测到宿主 compaction 服务！',
        '   影响：记账与折叠正常，但真实上下文接管（桥接）待机。',
        '   解决：本 bundle 的 patch 已自动启用 compaction-basic；若仍缺失，',
        '        请在 profile patch 层加 { id: compaction-basic, disabled: false }。',
        '══════════════════════════════════════════════════════════',
      ].join('\n'));
    }
  } catch {}

  // ===== M3 水位配置 =====
  const CONTEXT_WINDOW = 128000;     // 兜底窗口（模型未知时；优先用 estimator 的 est.window）
  const TAIL_RETENTION = 20;         // 尾部保护窗：永远不折叠最新的 N 条消息

  const recordUsage = (wj, usage, provider, model, sessionId, seq = null) => { // 复审 R24（外部审核 P1-3）：观测 seq
    const u = normalizeUsage(usage);
    if (!u) return;
    if (!plugin.readOnly) warmupModelWindow(wj, provider, model); // v0.8.0：只读实例不写模型自学习/窗口缓存
    const usageObj = {
      input_tokens: u.input,
      input: u.input,
      cached: u.cached,
      cached_tokens: u.cached,
    };
    // 先估算再落记录：estBy/khat/calibrating 入档，classifyMiss 才能归因（v0.6.3 修复 unattributed 空转）
    let est = null;
    try {
      const active = wj.ledger.getActiveMessages();
      if (active.length > 0 && u.input > 0) {
        est = wj.estimator.estimate({ messages: active }, { provider, model });
      }
    } catch {}
    // v0.7 baseline 附加量模型：首观测测量结构性开销（input − estRaw = system/tools/挂载前历史），
    // 宿主压缩导致间距收缩时向下跟踪（min 规则）。k̂ 的残差 = input − baseline，回归纯估算误差。
    let baseline = 0;
    try {
      if (sessionId && u.input > 0 && est) {
        // v0.7.6 P2(C2)：estRaw 高估样本（rawGap≤0）不得采纳——min 规则会把 baseline 永久锁 0。
        // 下行保持 min 即时收敛，上行改慢速 EMA（10%/次）自愈。
        const rawGap = u.input - est.estRaw;
        let prev = plugin._sessionBaseline?.get(sessionId);
        // 复审 R24（外部审核 S2 P3）：baseline 补模型维度——旧模型测得的结构性开销被
        // 新模型沿用时，残差污染新模型 k̂ 校准至钳顶 5.0 并持久化跨会话传播（estFinal
        // 虚高 120% 复现实证）。模型变化即重置基线（新模型冷启动重新吸收）。
        // 复审 R25（T1 F2）：delete 后旧 prev 引用不再参与分支——else-if 曾对孤对象
        // EMA 上行且不 set 回 → baseline 归零 → k̂ 5.0 钳顶持久化（修复自身缺陷）
        if (prev && prev.modelKey && prev.modelKey !== `${provider ?? ''}/${model ?? ''}`) {
          plugin._sessionBaseline.delete(sessionId);
          prev = null;
        }
        const prevFresh = plugin._sessionBaseline?.get(sessionId);
        if (prevFresh) prevFresh.modelKey = `${provider ?? ''}/${model ?? ''}`;
        if (rawGap > 0) {
          if (!prev || rawGap < prev.baseline) {
            plugin._sessionBaseline.set(sessionId, { baseline: rawGap, t: Date.now(), modelKey: `${provider ?? ''}/${model ?? ''}` });
          } else if (rawGap > prev.baseline) {
            prev.baseline = prev.baseline + (rawGap - prev.baseline) * 0.1;
            prev.t = Date.now();
          }
          baseline = plugin._sessionBaseline.get(sessionId)?.baseline ?? 0;
        } else if (prev) {
          baseline = prev.baseline; // 高估样本：沿用既有基线
        }
      }
    } catch {}
    // k̂ 校准接线：observe.mjs 里的 observeUsage 此前无人喂真实 usage，
    // k̂ 永远停在先验 1.0，字符估算的膨胀无法收敛（真机实测水位虚高到 544%）。
    // 用「账本活跃消息的 estRaw vs 真实 input」喂 EMA；账本不含 system prompt，
    // 这部分开销会被 k̂ 一并吸收——对水位预测反而更准。
    // R15-P2-4：前移到遥测落盘【之前】——observeUsage 产生的降级标记（如
    // khat-observed-clipped，README 点名的冷启动信号）必须落进本条记录；旧顺序
    // 落在下一条（错位一条），且标记永不清理会粘住后续所有记录（月报虚高、
    // 「当前是否仍冷启动」失去判别力）。消费侧 clearDegraded 见 diagnoser.record 之后。
    try {
      if (est && u.input > 0) {
        wj.estimator.observeUsage({ provider, model, usageInputTokens: u.input, estRaw: est.estRaw, baseline });
      }
    } catch {}
    plugin._lastUsageRecord?.set(sessionId, { provider, model, t: Date.now() }); // v0.7.7 P1-8(D)：内存缓存
    // v0.7.9 P1-2：会话校准状态节流落盘（60s）——baseline/lastRealInput 重启回灌
    // 复审 R11（片B2 P3-3）：落盘块移至本函数尾部（_lastRealInput 更新之后）——
    // 原位置持久化值恒滞后一条，60s 节流窗内重启则恢复值更旧
    // v0.9.0-m5.7 归因扩展：组装 classifyMiss 时序上下文。prev 取内存缓存，
    // 进程内首次（undefined）读盘一次（lastRecord 尾读）并缓存——不放请求热路径。
    let prevRec = plugin._lastDiagRecord?.get(sessionId);
    if (prevRec === undefined) {
      try { prevRec = wj.diagnoser.lastRecord() ?? null; } catch { prevRec = null; }
      plugin._lastDiagRecord?.set(sessionId, prevRec);
    }
    const mutAt = plugin._mutObservedAt?.get(sessionId) ?? 0;
    const foldAt = plugin._lastFoldAt?.get(sessionId);
    const missContext = {
      bootChanged: !!prevRec && prevRec.boot !== _boot,
      modelChanged: !!prevRec && ((prevRec.provider ?? '') !== (provider ?? '') || (prevRec.model ?? '') !== (model ?? '')),
      // R14 双修：mutAt>0 守卫（无 mut 时 0 >= 0 恒真误归因）+ >= 含同毫秒（Linux 快机上
      // mut 与上一条遥测同 ms，严格 > 会漏归因——CI 实测）
      rewriteObserved: mutAt > 0 && mutAt >= (prevRec?.t ?? 0),
      recentFoldAt: foldAt,
      prevT: prevRec?.t,
      prevEstFinal: prevRec?.estBy,
      prevInput: prevRec?.input,
      prevCached: prevRec?.cached,
      nowT: Date.now(),
    };
    // v0.9.0-m5.8 复审 R2-P3-1：折叠打点一次性消费（回归设计稿「折叠后首请求」语义）——
    // 旧实现只设不清，折叠后 120s 内所有 miss 都进 EXPECTED 桶，窗口内真实异常会被吞没。
    // 复审 R11（片B2 P3）：消费移到 record 正常完成（含 readOnly 返回 null）之后——
    // record 抛错（IO 失败）时打点保留，归因窗口不丢
    try {
      const recOut = wj.diagnoser.record({
        usage: usageObj,
        provider,
        model,
        est: est ?? undefined,
        khat: est?.khat,
        calibrating: est?.calibrating,
        degraded: [...wj.estimator.getDegraded(), ...(u.degraded ? [u.degraded] : [])], // v0.7.9 N-2：usage 形态漂移信号入档
        baseline,
        context: missContext,
        boot: _boot, // v0.9.0-m5.7：boot 戳入档（restart 归因 + 跨进程追溯）
      });
      if (recOut) plugin._lastDiagRecord?.set(sessionId, recOut); // v0.9.0-m5.7：遥测缓存前滚
      // v0.10.3 复审 W27（第 6 轮，审核采纳）：foldAt 打点只在遥测成功落盘时消费——
      // record IO 失败返回 null（W17）后照常 delete 会让 compress-repay 归因窗口在
      // 遥测丢失的同一次调用被白白消费（注释与行为的语义漂移收口）
      if (recOut && foldAt !== undefined) plugin._lastFoldAt?.delete(sessionId);
    } catch (e) {
      plugin.pushLog('warn', `diagnoser.record fail: ${e.message}`);
    }
    // R15-P2-4：降级标记消费后即清——本条记录已带走的标记不得粘进后续记录；
    // estimate() 的标记（bad-tok/unknown-cls 等）每次调用会按现状重生成，清了不丢信息
    try { wj.estimator.clearDegraded(); } catch {}
    // v0.6.31：记录最近真实 input——它是水位的正确分子（天然含 system/tools/挂载前历史），
    // turn/end 水位判定时优先于 k̂ 预测值使用
    if (sessionId && u.input > 0) {
      // v0.10.2 复审：去掉 `?? new Map()` 写入即弃陷阱写法（R15-P2-1 同范式）——
      // 构造函数恒初始化，兜底分支创建的临时 Map会让 set 落空且无任何信号
      plugin._lastRealInput.set(sessionId, { input: u.input, t: Date.now(), seq }); // 复审 R24（外部审核 P1-3）：观测 seq——水位增量加算其后新增消息
    }
    // v0.7.9 P1-2：会话校准状态节流落盘（60s）——baseline/lastRealInput 重启回灌
    // （复审 R11：移到 _lastRealInput 更新之后，持久化值不再滞后一条）
    try {
      const nowTs = Date.now();
      if (sessionId && !plugin.readOnly && nowTs >= (plugin._calibSavedAt?.get(sessionId) ?? 0) && nowTs - (plugin._calibSavedAt?.get(sessionId) ?? 0) > 60 * 1000) {
        const sdir = plugin.getOrCreate(sessionId)?.sid;
        if (sdir) {
          // v0.10.3 复审 W3：tmp 唯一化（Date.now-pid-rand，全库范式统一）
          const ct = join(sdir, `calib.json.tmp-${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
          writeFileSync(ct, JSON.stringify({
            baseline: plugin._sessionBaseline?.get(sessionId) ?? null,
            lastRealInput: plugin._lastRealInput?.get(sessionId) ?? null,
          }), 'utf8');
          renameSync(ct, join(sdir, 'calib.json'));
          // 复审 R10（片B P3）：节流戳移到写盘成功后——renameSync 失败被吞时 60s 内
          // 即可重试（R15-P2-1：仍写真实实例状态，不再先于写盘）
          plugin._calibSavedAt.set(sessionId, nowTs);
        }
      }
    } catch (e) {
      // 复审 R17（I2 P3）：与 estimate.mjs calib 落盘同族——写失败 loud（磁盘满/EPERM
      // 静默中断会让重启回账面 k̂ 预测，真实水位止血失效且零信号；节流戳成功后才置，
      // 失败会持续重试，loud 不刷屏）
      try { plugin.pushLog('warn', `会话校准状态落盘失败：${e?.message ?? e}`); } catch {}
    }
  };

  // ===== M3.6：动态窗口感知（跟随实际服务模型自适应）=====
  // 窗口取值链：宿主注册表 ctx.llm.resolveModelInfo（权威，含 patch 层配置的
  // contextWindow）→ models.json + 已学习窗口（estimator）→ 128K 兜底。
  // 换模型即时自适应：每次真实 usage 到达时按 provider/model 异步预热缓存。
  // M3.6b 自学习：解析成功的窗口持久化到 <数据目录>/models.learned.json，
  // 下次加载合并进 estimator——别人用任何模型都零配置、自愈、无需发版。
  // M4：窗口缓存 TTL（默认 30 分钟，config.windowTtlMs 可调）——宿主侧配置突变自动嗅探
  // 复审 R26（U2 P3）：实用下界 1s——TTL=1 时每次 usage 都 resolveModelInfo+读改写
  // learned 文件+推日志（刷爆日志环致 wj_report 失效）
  const WINDOW_TTL = Number(config.windowTtlMs) >= 1000 ? Number(config.windowTtlMs) : 30 * 60 * 1000;
  const _windowCache = new Map(); // key -> { w, at }（解析失败不缓存 w，下次重试）
  const mergeLearned = (wj, provider, model, info) => {
    try {
      // 复审 R24（外部审核 S1 P3）：克隆后写——dsh 路径 createWanjuan 未传 models 时
      // wj.estimator.models 是 index 模块级单例 DEFAULT_MODELS，直接写曾永久改写全局
      // 常量并跨数据目录实例串数据（dir2 的 learned 值泄漏进 dir1 的 estimator）
      const models = wj.estimator.models === DEFAULT_MODELS
        ? (wj.estimator.models = structuredClone(DEFAULT_MODELS))
        : wj.estimator.models;
      const p = (models[provider] ??= {});
      p[model] = {
        ...p[model],
        ...(typeof info?.context?.contextWindow === 'number' ? { window: info.context.contextWindow } : {}),
        ...(typeof info?.defaultMaxTokens === 'number' ? { output: info.defaultMaxTokens } : {}),
      };
    } catch {}
  };
  const persistLearned = (wj, provider, model, info) => {
    try {
      const path = join(plugin.dir, 'models.learned.json'); // 模型知识全局，不随会话分片
      let disk = {};
      try { disk = JSON.parse(readFileSync(path, 'utf8')); } catch {}
      const m = (disk[provider] ??= {});
      m[model] = {
        ...(m[model] ?? {}),
        ...(typeof info?.context?.contextWindow === 'number' ? { window: info.context.contextWindow } : {}),
        ...(typeof info?.defaultMaxTokens === 'number' ? { output: info.defaultMaxTokens } : {}),
      };
      // v0.10.3 复审 W3：tmp 唯一化（Date.now-pid-rand，全库范式统一）
      const tmp = `${path}.tmp-${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
      writeFileSync(tmp, JSON.stringify(disk, null, 2), 'utf8');
      renameSync(tmp, path); // 原子替换
    } catch (e) {
      plugin.pushLog('warn', `M3.6：学习窗口落盘失败：${e.message}`);
    }
  };
  const warmupModelWindow = (wj, provider, model) => {
    if (!provider) return;
    if (_windowCache.size >= 50) _windowCache.clear(); // P2：上限防无限增长（用户模型数有限，清空代价一次重解析）
    // 复审 R12（片A P3）：JSON 编码 key——与 tokenizer.mjs _tokenizerKey 同型修复
    //（裸拼接 '/' 碰撞：('openrouter','anthropic/claude') 与 ('openrouter/anthropic','claude') 同 key 互取窗口）
    const key = JSON.stringify([provider, model ?? '']);
    const cached = _windowCache.get(key);
    if (cached && Date.now() - cached.at < WINDOW_TTL) return; // 新鲜缓存或 in-flight 占位
    const staleW = cached && Number.isFinite(cached.w) ? cached.w : NaN; // 刷新期间沿用旧值，水位不抖动
    _windowCache.set(key, { w: staleW, at: Date.now() });
    try {
      const llm = ctx.llm;
      if (!llm || typeof llm.resolveModelInfo !== 'function') {
        _windowCache.delete(key);
        return;
      }
      Promise.resolve()
        .then(() => llm.resolveModelInfo(provider, model ?? ''))
        .then((info) => {
          const w = info?.context?.contextWindow;
          if (typeof w === 'number' && w > 0) {
            _windowCache.set(key, { w, at: Date.now() });
            if (wj) { mergeLearned(wj, provider, model ?? '', info); persistLearned(wj, provider, model ?? '', info); }
            plugin.pushLog('log', `M3.6：模型窗口已解析 ${key} = ${w}`);
          } else {
            _windowCache.delete(key); // 注册表没给窗口，留待重试/走兜底
          }
        })
        .catch((err) => {
          _windowCache.delete(key);
          plugin.pushLog('warn', `M3.6：模型窗口解析失败 ${key}：${err?.message ?? err}（退回 models.json/兜底）`);
        });
    } catch (e) {
      _windowCache.delete(key);
      plugin.pushLog('warn', `M3.6：窗口解析调用异常：${e.message}`);
    }
  };

  // ===== M3.5：真实上下文接管（桥接宿主原生 compaction 服务）=====
  // 宿主契约（2026-11-14 Inspect 实查）：
  //   agent/pre-step 只给本轮 UserMessage[]；agent/request 明文 "cannot mutate messages"；
  //   llm/stream 的 LOOP 请求深度冻结（reconstructability）。
  // 唯一合法的「动刀」入口是 ctx.compaction.compactRegion(startSeq, endSeq, agent)：
  // 成功后真实会话日志的那段区间被替换成一个摘要节点，模型可见、缓存责任归宿主。
  let _compactUnavailableWarned = false;
  // 桥接状态持久化（host-bridge.json）：账本已折、宿主未折的块由 wj_reconcile 补桥
  const markBridge = (sid, blockId, status, error) => {
    // v0.6.20：sid 由发起方锁定——异步回调完成时 _currentSessionId 可能已切换，
    // 猜当前会话会把 A 的状态写进 B 的 host-bridge.json（竞态推演属实）
    if (!blockId || !plugin.dir || plugin.readOnly) return; // v0.8.0：只读实例不持久化桥接状态
    if (sid && (status === 'ok' || (status === 'skip' && /不在宿主表面/.test(String(error ?? ''))))) {
      // 复审 R24（外部审核 S3 P2）：桥接成功 = 宿主上下文真实收缩——旧真实观测
      //（度量折叠前上下文）从此失真，30min 窗内连环 emergency 白折（复现：真实 58%
      // 仍每 turn 强折 5 条）与「建议开新会话」误导告警的根因。失效让水位回账面口径
      //（折叠后 estRaw 已降，账面即真实）。
      // 复审 R28（X2 P3）：'not found in surface' 类 skip 同样证明宿主真实收缩
      //（区间已不在表面＝宿主已自行压缩）——曾不失效致陈旧 100%+ 水位每 turn 重入
      // emergency（差分复现：skip 分支 T2 次数=2 vs ok 分支=1）
      plugin._lastRealInput?.delete(sid);
    }
    try {
      const srec = plugin.getOrCreate(sid ?? 'default');
      if (status === 'ok' || (status === 'skip' && /不在宿主表面/.test(String(error ?? '')))) {
        // 复审 R27（W2 F4）：持久化副本同步失效——calib.json 残留折叠前观测，60s 节流窗内
        // 重启回灌曾让白折复活（复现：重启后 116.9% 判定强折 25 条，真实 36.7%）。
        // baseline 保留（结构性开销仍有效），lastRealInput 置 null
        try {
          const cpath = join(srec.sid, 'calib.json');
          let cb = {};
          try { cb = JSON.parse(readFileSync(cpath, 'utf8')); } catch {}
          if (cb.lastRealInput) {
            // v0.10.3 复审 W28（第 6 轮收敛批 F3）：补 pid——与 W3 全库 Date.now-pid-rand 范式一致
            const ct = `${cpath}.tmp-${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
            writeFileSync(ct, JSON.stringify({ baseline: cb.baseline ?? null, lastRealInput: null }), 'utf8');
            renameSync(ct, cpath);
          }
        } catch (e) {
          // 复审 R28（X1 F1）：失效写失败不再静默——calib.json 残留折叠前观测会让重启
          // 白折复活无信号（EPERM/磁盘满 loud，与 R17 会话校准落盘失败同族）
          try { plugin.pushLog('warn', `calib.json 观测失效写失败（重启可能白折复发）：${e?.message ?? e}`); } catch {}
        }
      }
      const rec = { status, at: Date.now(), ...(error ? { error: String(error).slice(0, 200) } : {}) };
      srec.bridgeStatus = srec.bridgeStatus ?? {};
      srec.bridgeStatus[blockId] = rec;
      const bridgePath = join(srec.sid, 'host-bridge.json');
      // v0.10.3 复审 W3：tmp 唯一化（Date.now-pid-rand，全库范式统一）
      const tmpPath = `${bridgePath}.tmp-${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
      writeFileSync(tmpPath, JSON.stringify(srec.bridgeStatus, null, 2), 'utf8');
      renameSync(tmpPath, bridgePath); // 原子替换：多进程下不会读到半截 JSON
    } catch (e) {
      // v0.7.7 P1-9(D)：桥接状态持久化失败不得静默——它直接影响补桥对账（僵尸判定/终态跳过）
      plugin.pushLog('warn', `host-bridge.json 持久化失败（${blockId} → ${status}）：${e.message}`);
    }
  };
      // M4.4：崩溃遗留锁修复——镜像宿主自身的失败收尾路径（补写补偿 compaction/end）。
      // 宿主锁语义：未匹配 start 阻塞一切压缩入口；其自愈依赖 session/end-seed，
      // 崩溃后若不产生 end-seed 则锁到会话终止——这里主动对账解锁。
      const busyLockRepair = async (sess, sid) => { // v0.7.6：sid 入参（宽限窗判定）
        try {
          if (!sess || typeof sess.append !== 'function' || typeof sess.eventAt !== 'function') return false;
          const scanUnmatched = () => {
            for (let q = Number(sess.seq) - 1; q >= 0; q -= 1) {
              const ev = sess.eventAt(q);
              if (!ev) continue;
              if (ev.type === 'compaction/start') return ev;
              if (ev.type === 'compaction/end') return null;
            }
            return null;
          };
          let unmatched = scanUnmatched();
          if (!unmatched) return false;
          const firstSeq = unmatched.seq; // v0.7.5 P0-1：锁定首扫目标——重扫必须命中同一条
          const inFlightAtScan = plugin._bridgeInFlight ?? 0; // 首扫时在途数（反应式路径含失败的自身，基线化比较）
          // v0.6.32 刀一：补偿前等待重扫——上一实例的摘要可能仍在收尾，真 end 迟到落盘；
          // 立即补偿会造出「一个 start 两条 end」→ loader 判整本日志损坏 → 会话从侧栏消失
          // （尔水青禾案 5805 补偿 end + 5807 真 end）。等待时长可注入（测试用），默认 3 秒，
          // 与失败取证的秒级迟到窗口匹配。
          const waitMs = Number(plugin._repairWaitMs ?? 3000);
          await new Promise((ok) => setTimeout(ok, waitMs));
          unmatched = scanUnmatched();
          if (!unmatched) {
            plugin.pushLog('log', 'M4.4：重扫后发现 end 已自行落盘，跳过补偿');
            return false;
          }
          // v0.7.5 P0-1：重扫必须命中同一 seq 且无在途桥接——3 秒窗口内 wanjuan 自己的
          // 新桥接会追加新 start，对在途压缩补 end = 双 end（会话消失的回归路径）。放弃本轮零成本。
          if (unmatched.seq !== firstSeq || (plugin._bridgeInFlight ?? 0) > inFlightAtScan) { // 有【新增】在途桥接才阻断
            plugin.pushLog('log', `M4.4：重扫命中不同 start（seq ${unmatched.seq} ≠ ${firstSeq}）或有在途桥接，放弃本轮补偿（inFlight=${plugin._bridgeInFlight ?? 0} vs 首扫=${inFlightAtScan}）`);
            return false;
          }
          // v0.7.7 E2-2：孤儿运行时长护栏——未匹配 start 的时间戳若很新，它可能是仍在
          // 摘要的孤儿（abort 不保证宿主中止），补偿会与迟到的真 end 撞出双 end（会话消失）；
          // 超过 15 分钟仍无 end 的按崩溃遗留补偿（M4.4 主路径不受影响：无时间戳或老事件照常）。
          // 此信号比宽限窗更精确：直接锚定压缩的开始时刻，宽限窗过期 ≠ 孤儿已死。
          const startTs = Number(unmatched.time);
          if (Number.isFinite(startTs) && startTs > 0 && Date.now() - startTs < 15 * 60 * 1000) {
            plugin.pushLog('log', `M4.4：未匹配 start 开启于 ${Math.round((Date.now() - startTs) / 1000)}s 前（可能是仍在摘要的孤儿），拒绝补偿以防双 end`);
            return false;
          }
          // v0.7.6 P0-2(C2)：孤儿压缩宽限窗——该会话最近有桥接超时，宿主可能仍在摘要，
          // 此时补 end 会与迟到的真 end 撞出双 end。窗内拒绝（过期后照常补偿）。
          const limboUntil = sid ? (plugin._bridgeLimbo?.get(sid) ?? 0) : 0;
          if (Date.now() < limboUntil) {
            plugin.pushLog('log', `M4.4：孤儿压缩宽限窗内（剩 ${Math.ceil((limboUntil - Date.now()) / 1000)}s），拒绝补偿以防双 end`);
            return false;
          }
          sess.append('compaction/end', {
            ...(unmatched.data ?? {}),
            error: { message: 'wanjuan crash-recovery: compensating end for unmatched compaction/start' },
          });
          plugin.pushLog('warn', `M4.4：检测到崩溃遗留压缩锁（seq ${unmatched.seq}），已补写补偿 end 解锁`);
          return true;
        } catch (e) {
          plugin.pushLog('warn', `M4.4：遗留锁修复失败：${e.message}`);
          return false;
        }
      };
      plugin.busyLockRepair = busyLockRepair; // 暴露供测试直呼（v0.6.32 刀一）

  // 复审 R10（片B P2）：桥接错误统一分类——终态（skip/failed）与挂起（pending）单点化，
  // 主 catch 与解锁重试 catch 共用，重试撞终态不再被无条件 pending 绕过 30min 冷却
  const classifyBridgeError = (sid, blockId, msg) => {
    // 复审 R11（片B1 P2）：全类关键词统一小写化匹配——宿主/中继错误措辞大小写漂移
    // 真实存在（"Prompt too long" 即证），句首大写变体（'No open turn' 等）曾误落
    // failed 30min 冷却，桥接活性退化
    const low = msg.toLowerCase();
    if (low.includes('not found in surface')) { markBridge(sid, blockId, 'skip', '区间已不在宿主表面（早已压缩或锚点失效），视为对齐'); return; }
    if (low.includes('context length') || low.includes('maximum context')
      || low.includes('prompt too long') || low.includes('exceeds the context window')
      || low.includes('input is too long')
      || (low.includes('maximum number of tokens') && !low.includes('per minute'))
      || (low.includes('too long') && (low.includes('token') || low.includes('context') || low.includes('prompt'))
        && !low.includes('deadline'))) { markBridge(sid, blockId, 'skip', '区间过大宿主无法摘要（超窗口）——账本保持折叠，宿主侧由原生压缩接管'); return; } // v0.7.3 超窗口降级
    if (low.includes('no open turn')) { markBridge(sid, blockId, 'pending', 'deferred: 当前回合未闭合，下一阈值重试'); return; } // v0.6.32 刀二
    if (low.includes('summary is not smaller')) { markBridge(sid, blockId, 'skip', msg); return; }
    if (low.includes('not a balanced boundary')) { markBridge(sid, blockId, 'skip', msg); return; }
    markBridge(sid, blockId, 'failed', msg);
  };
  const tryHostCompaction = (session, startSeq, endSeq, blockId, sid) => {
    try {
      // inject 已声明 'compaction'，正常走属性访问；万一访问控制仍拦截，退回契约可选路径 ctx.get
      let svc = null;
      try {
        svc = ctx.compaction;
      } catch {
        if (typeof ctx.get === 'function') svc = ctx.get('compaction');
      }
      if (!svc || typeof svc.compactRegion !== 'function') {
        if (!_compactUnavailableWarned) {
          _compactUnavailableWarned = true;
          plugin.pushLog('warn', 'M3.5：宿主 compaction 服务不可用（inject 后仍取不到实现），真实上下文暂不会收缩');
        }
        // v0.10.2 复审 P3-4：服务缺失时把自动折叠已标的 pending 收敛为 failed——否则块永恒
        // pending，每轮补桥产「僵尸」日志噪音、host-bridge.json 永不收敛（审核运行时实证）。
        // 用 failed（30min 冷却）而非 skip 终态：服务恢复后补桥仍可自动重试。
        if (blockId && sid) markBridge(sid, blockId, 'failed', 'bridge-unavailable: 宿主 compaction 服务缺失，待服务恢复后补桥重试');
        return null;
      }
      // 返回 promise 供手动路径 await：宿主 compactRegion 硬编码 whole-surface 稳定性，
      // 工具结果消息若落在摘要期间必然触发 "session surface changed"（2026-11-14 实测），
      // 所以手动折叠必须等压缩完成后再返回工具结果。
      // v0.8.4（外部报告①）：锚点重解析——账本里的 ids/seqSpan 是折叠时刻的快照，
      // 宿主侧删轮次/重排序号/重压帧后会漂移（UUID 落到非法边界、相对顺序颠倒，
      // 如 b24 案 5106@表面位382 / 5144@位271）。发桥接前按 id 扫当前表面重解析：
      // 拿得到新 seq → 用新值发桥；起始锚位置在终锚之后 → 诚实 skip（宿主任何区间
      // 压缩都不可能成功），不进 failed 冷却循环；全都找不到 → 维持原区间由宿主定夺。
      let effStart = startSeq;
      let effEnd = endSeq;
      try {
        const blk = plugin.getOrCreate(sid ?? 'default').wj.ledger.getBlock(blockId);
        const ids = Array.isArray(blk?.ids) ? blk.ids : null;
        const nodes = session?.surface?.nodes;
        if (ids && Array.isArray(nodes) && nodes.length > 0) {
          const posOf = new Map();
          for (let i = 0; i < nodes.length; i++) {
            const ev = session.eventAt?.(nodes[i]);
            const t = String(ev?.type ?? '');
            // 复审 R11（片B1 P3-3）：tool/result 事件无 message 包装时锚静默丢失→hi 偏小
            //→压缩区间短于折叠区间（表面残留）——回退 data.id 兜底
            const mid = (t.includes('assistant') || t.includes('tool')) ? (ev?.data?.message?.id ?? ev?.data?.id) : ev?.data?.id;
            if (mid && !posOf.has(mid)) posOf.set(mid, { seq: nodes[i], pos: i });
          }
          const hit = ids.map((id) => posOf.get(id)).filter(Boolean);
          if (hit.length > 0) {
            let lo = Infinity, hi = -Infinity;
            for (const h of hit) { if (h.seq < lo) lo = h.seq; if (h.seq > hi) hi = h.seq; }
            const posStart = posOf.get(ids[0])?.pos;
            const posEnd = posOf.get(ids[ids.length - 1])?.pos;
            if (posStart !== undefined && posEnd !== undefined && posStart > posEnd) {
              markBridge(sid, blockId, 'skip', `锚点相对顺序颠倒（宿主编辑漂移，表面位 ${posStart} > ${posEnd}），区间压缩不可能成功——诚实跳过`);
              plugin.pushLog('warn', `M3.5：${blockId} 锚点顺序颠倒（表面位 ${posStart} > ${posEnd}），跳过桥接`);
              return;
            }
            if (lo !== startSeq || hi !== endSeq) {
              plugin.pushLog('log', `M3.5：${blockId} 锚点重解析（宿主表面已编辑）：${startSeq}→${lo}，${endSeq}→${hi}`);
            }
            effStart = lo;
            effEnd = hi;
          }
        }
      } catch {}
      // v0.6.5：发起即标 pending——补桥扫描据此跳过 in-flight 的块，杜绝重复压缩
      // （崩溃残留的 pending 无终态标记，下轮自然重试）
      markBridge(sid, blockId, 'pending');
      plugin._bridgeInFlight = (plugin._bridgeInFlight ?? 0) + 1; // M4.4：在途计数（busy 锁错误区分「自因并发」vs「崩溃遗留」）
      // v0.6.3：起点拆散 tool-call/result 对时，回退到最近 user 消息（步骤起点恒为平衡边界）
      const walkToUserStart = (sess, from) => {
        try {
          const nodes = sess?.surface?.nodes;
          if (!Array.isArray(nodes)) return null;
          const idx = nodes.indexOf(from);
          if (idx <= 0) return null;
          for (let i = idx - 1; i >= 0 && idx - i <= 20; i--) {
            const ev = sess.eventAt?.(nodes[i]);
            if (String(ev?.type ?? '').includes('user')) return nodes[i];
          }
        } catch {}
        return null;
      };
      // v0.8.1：终点切线拆散 tool-call/result 对（或 step 仍开着）时，回退到最近的
      // 平衡切线。规则与宿主 dsh-compaction/tool-pairing 同款：assistant/message 的
      // tool-call 块 +1，tool/result -1，切线处未闭合数归零才算平衡。此前 end 不平衡
      // 直接终态 skip，块永远桥接不上（bb00f425 seq 1011 实测路径）。
      const walkToBalancedEnd = (sess, from) => {
        try {
          const nodes = sess?.surface?.nodes;
          if (!Array.isArray(nodes) || nodes.length === 0) return null;
          const idx = nodes.indexOf(from);
          if (idx < 0) return null;
          let open = 0;
          const cutAfter = []; // cutAfter[i]：切在 nodes[i] 之后是否平衡
          for (let i = 0; i < nodes.length; i++) {
            const ev = sess.eventAt?.(nodes[i]);
            const t = String(ev?.type ?? '');
            if (t === 'assistant/message') {
              const blocks = ev?.data?.message?.content;
              if (Array.isArray(blocks)) for (const b of blocks) if (b && b.type === 'tool-call') open += 1;
            } else if (t === 'tool/result') {
              open -= 1;
              if (open < 0) open = 0;
            }
            cutAfter.push(open === 0);
          }
          for (let i = Math.min(idx, cutAfter.length - 1); i >= 0 && idx - i <= 60; i--) {
            if (cutAfter[i]) return nodes[i];
          }
        } catch {}
        return null;
      };
      // v0.6.9 风险四：signal 传入宿主（compactRegion 第 4 参）——超时时 ac.abort 
      // 真正通知宿主中止摘要，不再空烧 LLM；宿主不认 signal 时 race 仍兜底。
      const ac = new AbortController();
      const agent = session && typeof session === 'object' ? { session, options: {} } : undefined;
      let timeoutMs = Number(config.bridgeTimeoutMs) > 0 ? Number(config.bridgeTimeoutMs) : 180000;
      // v0.8.4（外部报告④）：静态 180s 对大 span 是「注定失败的循环」——800K 表面
      // 180s 摘不完 → abort → failed → 冷却重试再 abort，每次重试白烧一次 LLM 调用
      // （b4/b6 案：801K 表面 cached 799K，180s 无 summary，表面不收缩）。
      // 超时按块规模动态放大：srcTok × bridgeTimeoutPerTokMs（默认 1ms/tok ≈ 保守
      // 1000 tok/s 吞吐）+ 60s 基线，上限 bridgeTimeoutMaxMs（默认 15 分钟）。
      // 小 span 仍用原 180s 快速失败。
      try {
        const blk = plugin.getOrCreate(sid ?? 'default').wj.ledger.getBlock(blockId);
        const srcTok = Number(blk?.srcTok ?? 0);
        if (srcTok > 0) {
          const perTok = Number(config.bridgeTimeoutPerTokMs) > 0 ? Number(config.bridgeTimeoutPerTokMs) : 1;
          // 复审 R26（U2 P3）：cap 钳 setTimeout 安全域（2^31-1=24.8 天——双大值配置曾把
        // setTimeout 钳到 1ms 致每次桥接全灭 + limbo 百日毒窗）；实用上限 1 小时
        const cap = Math.min(Number(config.bridgeTimeoutMaxMs) > 0 ? Number(config.bridgeTimeoutMaxMs) : 900000, 60 * 60 * 1000, 2 ** 31 - 1);
          timeoutMs = Math.min(cap, Math.max(timeoutMs, 60000 + Math.round(srcTok * perTok)));
        }
      } catch {}
      // 复审 R27（W1 F2）：基线 timeoutMs 同钳——srcTok<=0 的块（旧账本/补桥 miss）
      // 走不到上方 cap 分支，用户显式大值曾直通 setTimeout 溢出域（钳 1ms 全灭）
      timeoutMs = Math.min(timeoutMs, 60 * 60 * 1000, 2 ** 31 - 1);
      plugin._lastBridgeTimeout = timeoutMs; // 测试与诊断挂钩
      let timeoutRej;
      let timedOut = false; // 复审 R11（片B1 P2）：状态标志替代文案匹配——自设 abort reason 是英文
      //（'wanjuan: bridge timeout'），宿主在 abort 监听器内同步 reject 时 race 以英文
      // reason 先 settle，中文文案匹配失效致宽限窗漏设（双 end 回归面）
      const timeoutP = new Promise((_, rej) => { timeoutRej = rej; });
      const bridgeTimer = setTimeout(() => {
        timedOut = true;
        try { ac.abort(new Error('wanjuan: bridge timeout')); } catch {}
        timeoutRej(new Error(`M3.5：桥接超时（${Math.round(timeoutMs / 1000)}s，宿主摘要未返回）`));
      }, timeoutMs);
      if (bridgeTimer.unref) bridgeTimer.unref();
      timeoutP.catch(() => {}); // 迟到的拒绝不得成为 unhandledRejection
      let usedEnd = effEnd; // v0.8.1：成功日志报告真实使用的终点（边界回退/重解析后与 endSeq 不同）
      // 复审 R11（片B1 P3-2）：回退后的区间提升到外层作用域——解锁重试复用回退后区间
      //（原裸 effStart/effEnd 在「回退中恰遇锁冲突」复合场景下重试原区间必再失败）
      let liveStart = effStart;
      let liveEnd = effEnd;
      const workP = Promise.resolve()
        .then(async () => {
          let start = liveStart;
          let end = liveEnd;
          for (let attempt = 0; ; attempt++) {
            try {
              const res = await svc.compactRegion(start, end, agent, ac.signal);
              if (attempt > 0) plugin.pushLog('log', `M3.5：边界回退 ${effStart}→${start}/${effEnd}→${end} 后重试成功`);
              usedEnd = end;
              liveStart = start;
              liveEnd = end;
              return res;
            } catch (err) {
              const msg = String(err?.message ?? err);
              const low = msg.toLowerCase(); // 复审 R11（片B1 P2）：边界回退判定同步小写化（宿主措辞大小写漂移）
              if (!low.includes('not a balanced boundary') || attempt >= 3) throw err;
              if (low.includes('start seq')) {
                const prev = walkToUserStart(session, start);
                if (prev === null || prev >= start) throw err;
                start = prev;
                liveStart = start; // 复审 R11（片B P2-1）：回退即提交——「回退后撞锁」场景解锁重试复用回退后区间
              } else if (low.includes('end seq')) {
                const prevEnd = walkToBalancedEnd(session, end);
                if (prevEnd === null || prevEnd >= end || prevEnd <= start) throw err;
                plugin.pushLog('log', `M3.5：end 边界不平衡（${msg.slice(0, 90)}），回退 ${end}→${prevEnd} 重试`);
                end = prevEnd;
                liveEnd = end;
              } else throw err;
            }
          }
        });
        return Promise.race([workP, timeoutP])
        .then((res) => {
          clearTimeout(bridgeTimer);
          markBridge(sid, blockId, 'ok');
          // v0.10.2 复审 P2-1：宿主返回值不可序列化（循环引用/BigInt）时 stringify 抛错会
          // 落入下方 .catch 被当作桥接失败——成功被翻转为 failed+30min 冷却（运行时实证）。
          // 日志详情降级，绝不影响 ok 状态落账。
          let detail = '';
          if (res !== undefined && res !== null) {
            try { detail = JSON.stringify(res).slice(0, 120); } catch { detail = '[unserializable-result]'; }
          }
          plugin.pushLog('log', `M3.5：宿主原生压缩完成（seq ${effStart}→${usedEnd}）${detail}`);
        })
        .catch(async (err) => {
          clearTimeout(bridgeTimer);
          let msg = String(err?.message ?? err);
          const low = msg.toLowerCase(); // 复审 R11（片B1 P2）：锁措辞判定小写化所需的局部小写视图
          // v0.7.6 P0-2(C2)：桥接超时 ≠ 宿主停止——abort 不保证宿主中止，孤儿压缩可能仍在跑。
          // 宽限窗内 busyLockRepair 不得对该会话补 end（补偿 end + 迟到真 end = 双 end = 会话消失）。
          if (msg.includes('桥接超时') || timedOut) {
            (plugin._bridgeLimbo ??= new Map()).set(sid, Date.now() + timeoutMs + 60000);
          }
          // v0.6.9 风险一：崩溃遗留压缩锁——无其他在途桥接时补写补偿 end 并重试一次
          // 复审 R11（片B1 P2）：锁措辞判定同步小写化（与 classifyBridgeError 同源）
          if (low.includes('compaction lock is already active') || low.includes('already in progress')) {
            // v0.8.4（外部报告②）：宿主两种锁措辞统一路由——崩溃遗留锁（补偿解锁后重试）
            // 或真在途压缩（f5803a07 案：`compaction already in progress` 不匹配旧串，
            // 被标 failed 终态，该块永远失去补桥机会）。修复失败/真在途 → 一律挂起
            // pending（下一轮补桥重试），绝不终态失败。
            if (low.includes('lock is already active') && (plugin._bridgeInFlight ?? 0) <= 1) {
              const repaired = await busyLockRepair(session, sid); // v0.7.6：带 sid 判宽限窗
              if (repaired) {
                // 复审 R6（片2 P2-1）：解锁重试与主路径同受超时保护——catch 入口已清原
                // bridgeTimer，此处裸 await 在宿主挂起时永不 settle → .finally 不执行 →
                // _bridgeInFlight 永久 +1（僵尸豁免被永久污染、foldSeq 链卡死）。
                let retryTimer;
                let retryTimedOut = false; // 复审 R11（片B1 P2）：同主路径状态标志（英文 abort reason 传播时中文匹配失效）
                const retryTimeout = new Promise((_, rej) => {
                  retryTimer = setTimeout(() => {
                    retryTimedOut = true;
                    try { ac.abort(new Error('wanjuan: retry timeout')); } catch {}
                    rej(new Error(`M3.5：解锁重试超时（${Math.round(timeoutMs / 1000)}s）`));
                  }, timeoutMs);
                });
                if (retryTimer.unref) retryTimer.unref();
                retryTimeout.catch(() => {}); // race 由 compactRegion 先 settle 时防 unhandledRejection
                try {
                  // v0.9.0-m5.6（复审 A-P1-2，P1）：重试使用锚点重解析后的有效区间——
                  // 宿主表面漂移后原入参区间必失败，白耗一次宿主调用。
                  // 复审 R11（片B1 P3-2）：复用边界回退后的 live 区间（原 effStart/effEnd
                  // 在「回退中恰遇锁冲突」复合场景下重试原区间必再失败→skip 终态）
                  const res = await Promise.race([svc.compactRegion(liveStart, liveEnd, agent, ac.signal), retryTimeout]);
                  clearTimeout(retryTimer);
                  markBridge(sid, blockId, 'ok');
                  plugin.pushLog('log', `M3.5：宿主原生压缩完成（遗留锁解锁后重试，seq ${liveStart}→${liveEnd}）`);
                  return;
                } catch (retryErr) {
                  clearTimeout(retryTimer);
                  msg = String(retryErr?.message ?? retryErr);
                  const lowRetry = msg.toLowerCase();
                  // 复审 R10（片B P2）：解锁重试失败不再无条件挂起 pending——撞终态错误
                  //（超窗口/区间不在表面/摘要不缩）按终态分类落账（不再 3 分钟僵尸循环
                  // 重烧宿主 LLM、绕过 failed 30min 冷却）；再撞锁仍挂起
                  if (lowRetry.includes('compaction lock is already active') || lowRetry.includes('already in progress')) {
                    markBridge(sid, blockId, 'pending', 'deferred: 宿主压缩在途/锁未清，等下一轮补桥重试');
                    plugin.pushLog('log', `M3.5：解锁重试再撞锁（${msg.slice(0, 80)}），挂起重试`);
                    return;
                  }
                  // 复审 R10（片B P3）：重试超时与主路径同设宽限窗——abort 不保证宿主中止，
                  // 孤儿摘要可能仍在跑，busyLockRepair 补 end 前需宽限窗防双 end
                  if (msg.includes('桥接超时') || msg.includes('重试超时') || retryTimedOut) {
                    (plugin._bridgeLimbo ??= new Map()).set(sid, Date.now() + timeoutMs + 60000);
                  }
                  classifyBridgeError(sid, blockId, msg);
                  plugin.pushLog('warn', `M3.5：解锁重试失败：${msg.slice(0, 120)}`);
                  return;
                }
              }
            }
            markBridge(sid, blockId, 'pending', 'deferred: 宿主压缩在途/锁未清，等下一轮补桥重试');
            plugin.pushLog('log', `M3.5：宿主压缩在途（${msg.slice(0, 80)}），挂起重试`);
            return;
          }
          // v0.9.0-m5.6（复审 L1-5）：原「宽限窗内撞锁挂起」分支已删除——上方锁分支对同类
          // 消息必 return，此处原为不可达死代码；宽限窗语义由上方 pending 挂起路径承载。
          // v0.6.4 失败分类：终态不重试（自动补桥才不会每轮空耗一次 LLM 摘要）
          // 复审 R10（片B P2）：分类收编 classifyBridgeError 单点（重试路径共用）
          classifyBridgeError(sid, blockId, msg);
          plugin.pushLog('warn', `M3.5：宿主压缩失败：${msg}`);
        })
        .finally(() => {
          clearTimeout(bridgeTimer);
          plugin._bridgeInFlight = Math.max(0, (plugin._bridgeInFlight ?? 1) - 1);
        });
    } catch (e) {
      plugin.pushLog('warn', `M3.5：宿主压缩调用异常：${e.message}`);
    }
  };
  plugin.tryHostCompaction = tryHostCompaction; // 手动折叠路径复用同一桥接
  plugin._windowCache = _windowCache; // 测试与诊断挂钩
  // v0.6.4：自动补桥（10 分钟限流）。turn/end 时排队执行；候选只含未达终态的块。
  plugin._autoReconcile = (sidOverride = null) => {
    const now = Date.now();
    // v0.7.9 P2-10：限流按会话（全局槽让 B 会话的补桥被 A 的额度挡 10 分钟）
    // 复审 R6（片2 P2-2）：sidOverride 快照——foldBridge 链 settle 后执行时不再绑定
    // 实时 _currentSessionId（期间可能已切走），恒归发起会话
    const sidKey = sidOverride ?? plugin._currentSessionId ?? 'default';
    plugin._lastAutoReconcileMap = plugin._lastAutoReconcileMap ?? new Map();
    if (now - (plugin._lastAutoReconcileMap.get(sidKey) ?? 0) < 10 * 60 * 1000) return Promise.resolve('限流跳过');
    plugin._lastAutoReconcileMap.set(sidKey, now);
    return Promise.resolve()
      .then(() => plugin._toolReconcile(sidOverride))
      .then((r) => {
        if (r && !r.includes('没有需要补桥') && !r.startsWith('跳过') && !r.includes('已终态')) plugin.pushLog('log', `自动补桥：\n${r}`);
        return r;
      })
      .catch((e) => { plugin.pushLog('warn', `自动补桥执行失败：${e?.message ?? e}`); return ''; }); // v0.9.0-m5.6（复审 A-P2-6）：吞异常改为 loud
  };
  // 桥接状态已在 getOrCreate 创建会话时按会话加载（v0.6.19 多会话隔离）

  ctx.on('session/event', (a0, a1) => {
    // 宿主签名：'session/event'(session, event) —— a0 是 Session 对象（有 .id），
    // a1 才是 SessionEvent（有 .type/.data/.time）。
    const ev = a1 && a1.type ? a1 : a0;
    if (!ev || !ev.type) return;
    // v0.10.3 复审 W7（第 3 轮，P3-2）：ev.sessionId 与 a0.id 双源不一致 = 异常形态——
    // 跨会话错配会让指纹驱逐按 C 账本配 D 表面（readOk 全成功 + drift=0）全量误驱逐
    //（evict 不可逆），同源错绑还会污染回溯与桥接目标。loud（30 分钟节流）+ 锚定 a0.id
    //（surface/eventAt 均从 a0 读，Session 对象是唯一事实源）。
    let sessionId = ev.sessionId ?? a0?.id ?? 'default';
    if (ev.sessionId && a0?.id && ev.sessionId !== a0.id) {
      sessionId = a0.id;
      const lastMismatch = plugin._lastDivergeLog?.get('sid-mismatch') ?? 0;
      if (Date.now() - lastMismatch > 30 * 60 * 1000) {
        plugin._lastDivergeLog.set('sid-mismatch', Date.now());
        plugin.pushLog('warn', `session/event 双源会话 id 不一致（event=${ev.sessionId} vs session=${a0.id}）——已按 session 对象归属`);
      }
    }
    try {
      const { wj } = plugin.getOrCreate(sessionId);
      plugin._hostSessions.set(sessionId, a0); // v0.7.7 P1-4(D)：按会话记录宿主 Session
      plugin._lastHostSession = a0; // M3.5：兼容保留（最近一次事件流）
      if (plugin._currentSessionId !== sessionId) {
        // 多会话：切换当前会话，桥接状态随会话切换（每会话独立 host-bridge.json）
        plugin._currentSessionId = sessionId;
        // v0.10.2 复审 P3-1：删除 plugin._bridgeStatus 死写入——补桥路径已改读
        // srec.bridgeStatus（v0.6.21 P0），该全局槽自此后全库零读取
      }
      // v0.8.0-phase1a（第三轮 P0）：早退下移——会话跟踪（纯内存，无持久化写入）先行，
      // 只读实例的读类工具路由保持正确（_currentSessionId/_hostSessions 不再被闸死）；
      // 冷启动踢脚及其后的一切事件处理保持只读闸死（busyLockRepair 的补偿 end、
      // 启动回溯的 recordOne、autoReconcile 的桥接都是持久化写入）。
      if (plugin.readOnly) return;
      // M4：重启恢复——v0.6.21 起按会话独立踢脚：每个会话的首次事件各自触发一次
      // 冷启动扫描（A 先打开不再遮蔽 B 的遗留锁）
      const srecEv = plugin.getOrCreate(sessionId);
      if (!srecEv._recoveryKicked) {
        srecEv._recoveryKicked = true;
        Promise.resolve().then(async () => {
          // M4.4 冷启动探针：此刻本进程尚无任何压缩在途，发现的未匹配 start 必为崩溃遗留，直接对账解锁
          // 复审 R10（片B P3）：宽限窗判定补 sid 入参（与 1022 行契约一致，快照遗漏）
          try { await busyLockRepair(a0, sessionId); } catch {}
          // v0.7.2 启动回溯入账：从宿主表面反向重建挂载前历史（幂等——recordMsg 按 id 去重）。
          // 账本从此覆盖全会话：nudge/强折的候选池包含真实最老消息，baseline 收缩至 system+tools。
          try {
            const nodes = a0?.surface?.nodes;
            if (Array.isArray(nodes) && nodes.length > 0) {
              let backfilled = 0;
              for (const sq of nodes) {
                const sev = a0.eventAt?.(sq);
                const t = String(sev?.type ?? '');
                if (!t.includes('user') && !t.includes('assistant') && !t.includes('tool')) continue;
                // v0.10.3 复审 W6：同款 data.id 直挂兜底——回溯路径 msg=undefined 曾静默漏记该形态的 tool 结果
                const msg = (t.includes('assistant') || t.includes('tool')) ? (sev?.data?.message ?? sev?.data) : sev?.data;
                if (!msg?.id || wj.ledger.messages.has(msg.id)) continue;
                // 复审 R12（片A P3）：回溯接入 tokenizer 透传链——assistant 节点 source 可直供
                const bsrc = t.includes('assistant') ? (msg?.source ?? {}) : {};
                recordOne(wj, msg, sev?.time ?? Date.now(), sq, null, null,
                  bsrc.provider ? { provider: bsrc.provider, model: bsrc.model ?? '' } : null);
                backfilled += 1;
              }
              if (backfilled > 0) plugin.pushLog('warn', `v0.7 启动回溯：从宿主表面回填 ${backfilled} 条挂载前消息（账本现在覆盖全会话）`);
            }
          } catch (e) { plugin.pushLog('warn', `启动回溯失败：${e.message}`); }
          // 复审 R8（收口 B）：冷启动补桥快照本会话——踢脚体内多 await（busyLockRepair ≥3s
          // + 启动回溯）期间 _currentSessionId 可被并发会话事件改写，无参绑定会把 A 的
          // 冷启动补桥错绑 B 并占用其限流额度
          return plugin._autoReconcile?.(sessionId);
        }).catch(() => {});
      }

      // 宿主 SessionEventMap 的真实词汇（没有 'message'/'step'）：
      //   user/message      → data 就是 UserMessage 本体
      //   assistant/message  → data.message + data.usage（provider/model 在 message.source）
      //   tool/result        → data.message（ToolResultMessage）
      if (ev.type === 'user/message') {
        // 复审 R11（片M6-E P2）：tokenizer 透传链——user/tool 场景无本条 source，
        // 用会话最近已知 provider/model（_lastUsageRecord）；无已知值时 estimateTok
        // 走 fallback（与未接线等价，不劣化）
        const lastU = plugin._lastUsageRecord?.get(sessionId);
        recordOne(wj, ev.data, ev.time, ev.seq, plugin, sessionId,
          lastU?.provider ? { provider: lastU.provider, model: lastU.model ?? '' } : null);
      } else if (ev.type === 'assistant/message') {
        // 复审 R11（片M6-E P2）：assistant 场景 source 直供精确 provider/model
        const src6 = ev.data?.message?.source ?? {};
        recordOne(wj, ev.data?.message, ev.time, ev.seq, plugin, sessionId,
          src6.provider ? { provider: src6.provider, model: src6.model ?? '' } : null);
        if (ev.data?.usage) {
          const src = ev.data.message?.source ?? {};
          recordUsage(wj, ev.data.usage, src.provider, src.model, sessionId, ev.seq); // 复审 R24（外部审核 P1-3）：观测 seq 供增量水位
        }
      } else if (ev.type === 'tool/result') {
        const lastU = plugin._lastUsageRecord?.get(sessionId);
        recordOne(wj, ev.data?.message, ev.time, ev.seq, plugin, sessionId,
          lastU?.provider ? { provider: lastU.provider, model: lastU.model ?? '' } : null);
      } else if (ev.type === 'turn/end') {
        // ==========================================
        // M3 核心引擎：在一轮对话彻底结束后，进行水位检查
        // ==========================================
        // v0.9.0-m5.6（复审 A-P1-1，P1）：账本自压缩提前到影子早退之前——影子会话也需要归并，
        // 否则 _appendsSinceCompact 运行期无界增长（原来仅重启时构造期压缩兜底）。
        try {
          // R15-P3-2：失败退避 5 分钟——持续性失败（如文件被占用）旧语义每个 turn/end
          // 都全量重写一次账本；退避只延后重试，不改变「重启重试」的兜底语义
          if (wj.ledger._appendsSinceCompact > (wj.ledger._compactionThreshold ?? 5000)
            && Date.now() - (wj.ledger._lastCompactFailAt ?? 0) > 5 * 60 * 1000) {
            plugin.pushLog('log', `账本自压缩：${wj.ledger._appendsSinceCompact} 个事件归并为等价极简流`);
            wj.ledger.compactNow();
          }
        } catch (e) {
          wj.ledger._lastCompactFailAt = Date.now(); // R15-P3-2：退避起点
          // v0.7.6 P0(C1)：自压缩失败不得静默——砖化征兆必须可见
          plugin.pushLog('warn', `账本自压缩失败（保留原账本，重启重试；5 分钟内暂停重试）：${e.message}`);
        }
        if (plugin.shadowMode || !wj.estimator || typeof wj.estimator.estimate !== 'function') return;

        // M4.6：fingerprint 观察模式——账本活跃 vs 宿主表面重建对比（限流 10 分钟，只读不驱逐）。
        // 宿主侧若绕过万卷自行压缩（压力触发），此处会看到账本活跃消息从表面消失的漂移。
        try {
          const fpNow = Date.now();
          if (fpNow - (plugin._lastFpProbeMap?.get(sessionId) ?? 0) > 10 * 60 * 1000) {
            plugin._lastFpProbeMap.set(sessionId, fpNow);
            const nodes = a0?.surface?.nodes;
            if (Array.isArray(nodes) && nodes.length > 0) {
              const surfaceIds = new Set();
              let readOk = 0; // v0.7.6 P1(C1)：表面节点读取成功计数
              let drift = 0; // v0.7.7 P0-3(D)：类型命中但提取不到 id 的节点数（宿主 data 形态漂移信号）
              for (const sq of nodes) {
                const sev = a0.eventAt?.(sq);
                if (sev) readOk++;
                const t = String(sev?.type ?? '');
                if (!t.includes('user') && !t.includes('assistant') && !t.includes('tool')) continue;
                // v0.10.3 复审 W6（第 3 轮，P3-1）：对齐 tryHostCompaction 锚点扫描的
                // data.id 兜底——tool/result 载荷 data.id 直挂（无 message 包装）形态下
                // drift 恒 >0，M5.1 护栏永久跳过驱逐且零信号
                const mid = (t.includes('assistant') || t.includes('tool')) ? (sev?.data?.message?.id ?? sev?.data?.id) : sev?.data?.id;
                if (mid) surfaceIds.add(mid);
                else drift++; // v0.7.7 P0-3(D)：user/assistant/tool 节点竟无 id
              }
              const actives = wj.ledger.getActiveMessages();
              const missing = actives.filter((m) => !surfaceIds.has(m.id));
              // v0.7.7 P0-3(D)：护栏收紧到「全量读取成功且零形态漂移」——部分失败同样会把
              // 活消息误判为已压缩（evict 不可逆、无自动撤销路径），只观察不驱逐。
              if (missing.length > 0 && (readOk < nodes.length || drift > 0)) {
                plugin.pushLog('warn', `指纹对账（M5.1）：表面读取不完整（读 ${readOk}/${nodes.length}，形态漂移 ${drift}），本轮跳过驱逐防误删`);
              }
              if (missing.length > 0 && readOk === nodes.length && drift === 0) {
                // v0.7.4 M5.1b：驱逐判据升级——「不在表面 且 宿主已推进到其后」。
                // 消息不在 surfaceIds，且表面存在 seq 更大的节点 ⟹ 宿主已处理到该消息之后，
                // 它已被压缩/移除。对「最老收缩」与「中部空洞」两种宿主压缩形态都成立，
                // 零误驱逐：还活着的消息必在 surfaceIds 里。无 seq 的消息无法判定，保留观察。
                let maxSurfaceSeq = 0; // v0.7.5 P2-3：循环求 max（spread 在 >65K 节点时抛 RangeError → 探针静默停摆）
                for (const sq of nodes) if (Number.isFinite(sq) && sq > maxSurfaceSeq) maxSurfaceSeq = sq;
                const evictIds = missing
                  .filter((m) => typeof m.seq === 'number' && m.seq < maxSurfaceSeq)
                  .map((m) => m.id);
                if (evictIds.length > 0 && readOk > 0) { // readOk=0 时 evictIds 必为误判
                  wj.ledger.recordEvict({ ids: evictIds, why: 'reconcile' });
                  plugin.pushLog('warn', `指纹对账（M5.1）：账本活跃 ${actives.length} 条中 ${evictIds.length} 条已被宿主压缩（不在表面且宿主已推进到其后），已驱逐对齐：${evictIds.slice(0, 8).join(',')}${evictIds.length > 8 ? '…' : ''}`);
                }
                const rest = missing.length - evictIds.length;
                if (rest > 0) {
                  plugin.pushLog('log', `指纹观察：另有 ${rest} 条不在表面且无 seq 可判定（重建存疑），保留观察`);
                }
              }
            }
          }
        } catch (e) {
        // v0.7.5 P2-3：探针异常不再静默——30 分钟节流日志（停摆可见）
        const lastErrT = plugin._lastDivergeLog?.get('fp-err') ?? 0;
        if (Date.now() - lastErrT > 30 * 60 * 1000) {
          plugin._lastDivergeLog.set('fp-err', Date.now()); // v0.10.2 复审：同 R15-P2-1，去写入即弃兜底写法
          plugin.pushLog('warn', `指纹探针异常（30 分钟节流）：${e.message}`);
        }
        }
        // 注意：Estimator 没有 estRaw 方法（那是 estimate() 返回值的字段）；
        // 且宿主消息 id 是 UUID，字典序≠时间序（2026-11-14 实测），必须按 at 排出真实时间序。
        const activeMsgs = wj.ledger.getActiveMessages();
        // 已知盲区（复审 R8-P3-2）：≤20 条的会话不建切窗基线、不预警——小会话跨量级切窗损失小，设计可接受
        let foldBridge = null; // 本轮折叠的宿主桥接 promise（供自动补桥排队；上移使小会话早退也能排队）
        if (activeMsgs.length <= TAIL_RETENTION) {
          // 复审 R10（片B P3）：小会话早退不再连带跳过自动补桥——历史折叠块的补桥
          // 不因当前活跃消息少而停摆（此前仅冷启动/手动路径可补）
          Promise.resolve(foldBridge).then(() => plugin._autoReconcile?.(sessionId)).catch(() => {});
          return;
        }
        const byTime = [...activeMsgs].sort((a, b) => (a.at ?? 0) - (b.at ?? 0));

        let provider = '', model = '';
        // v0.7.7 P1-8(D)：优先内存缓存，miss 才读盘（原每轮全量解析 ≤5MB）
        const lastU = plugin._lastUsageRecord?.get(sessionId);
        if (lastU?.provider) {
          provider = lastU.provider; model = lastU.model ?? '';
        } else {
          try {
            const last = wj.diagnoser.readAll().at(-1);
            if (last?.provider) { provider = last.provider; model = last.model ?? ''; }
          } catch (e) {
            // v0.7.6 P1(C1)：读取失败必须可见——静默跌回 128K 兜底会误强折大窗口会话
            plugin.pushLog('warn', `requests.jsonl 读取失败（provider/model 探测降级 128K 窗口）：${e.message}`);
          }
        }

        const est = wj.estimator.estimate({ messages: byTime }, { provider, model });
        try { wj.estimator.clearDegraded(); } catch {} // R15-P2-4：水位路径的 estimate 标记不消费不落档，就地清掉（下次调用按现状重生成，清了不丢信息）
        // M3.6：窗口三级取值——宿主注册表（动态预热缓存）→ models.json → 128K 兜底
        const wEntry = _windowCache.get(JSON.stringify([provider, model ?? ''])); // R12：JSON key 同型修复
        // 复审 R27（W2 F3）：host 源窗口与 models.json 同款防线（okWin ≥1024 下界）——
        // 宿主注册表病态小窗口（0<w≤8192）曾让 usable=1 → 天文水位恒强折（真实水位个位数
        // 百分比复现），且双源校验不一致
        const hostWindow = wEntry && Number.isFinite(wEntry.w) && wEntry.w >= 1024 ? wEntry.w : undefined;
        const window = (typeof hostWindow === 'number' && hostWindow > 0)
          ? hostWindow
          : (est.window && est.window > 0 ? est.window : CONTEXT_WINDOW);
        // v0.9.0-m5.9（模型自适应待办兑现；R8-P2-1 修复）：切窗主动预警——窗口收缩 >25% 大声告知
        // （README 已知局限：跨量级切窗首轮可能全量折叠，建议开新会话）。
        // 基线生命周期：_lastWindow 只存「最后已知宿主解析值」（lastHostWindow）——
        // fallback turn（解析失败走内置表/兜底）不洗基线，恢复 host 后仍与最后已知基线比较
        //（修 fallback 中间态覆盖基线 → 真实收缩漏报）。fallback 链为 estimator 内置模型表
        // → 128K 最后兜底（R8-P3-5 口径修正）。
        const windowSource = (typeof hostWindow === 'number' && hostWindow > 0) ? 'host' : 'fallback'; // R13-P3-5：提升到 handler 级——emergency 诊断标复用
        try {
          const prev = plugin._lastWindow?.get(sessionId);
          if (windowSource === 'host') {
            const baseline = prev?.lastHostWindow;
            if (Number.isFinite(baseline) && baseline > 0 && window < baseline * 0.75) {
              plugin.pushLog('warn', `⚠️ 切窗预警：会话窗口从 ${baseline} 收缩到 ${window}（${provider || '?'}/${model || '?'}）——跨量级切换建议开新会话（首轮可能全量折叠，见 README 已知局限）`);
            } else if (Number.isFinite(baseline) && baseline > 0 && window > baseline * 1.33) {
              plugin.pushLog('log', `切窗恢复：会话窗口从 ${baseline} 扩大到 ${window}——收缩预警解除（R8-P3-1）`);
            }
            plugin._lastWindow?.set(sessionId, { lastHostWindow: window });
          } else if (!prev) {
            plugin._lastWindow?.set(sessionId, { lastHostWindow: undefined }); // 占位，不洗基线
          }
        } catch {}
        // 用 estFinal（k̂ 校准 + 5% 偏置）做水位，比 estRaw 更保守
        // P1-A：分母减去 output reserve，与 estimator.fits 语义对齐（否则折叠偏晚约 output×0.95）
        // v0.10.4 P1-B（官方 resolve_max_tokens 语义对齐）：deepseek-recipe 在客户端就拒绝
        // prompt + max_tokens > context_limit（max_tokens 未指定默认：非思考 8192/思考 65536/
        // 思考+max 档 131072；宿主配 defaultMaxTokens 时按配置）——prompt 安全线 = window − output。
        // output 必须全额扣：旧 min(output, window×10%) 无条件钳对大输出预算模型把扣减砍掉大半
        //（deepseek-flash output=256000, window=1048576 → 钳到 104857，95% 强折线 896533 越过
        // 官方安全线 792576 达 103957 tok——真实越线后才折）。合法域（output < window）全额扣。
        // 已知边界：est.output 与 window 不同源（output 静态来自 models.json/学习文件，window 动态解析自宿主注册表）——
        // 未知模型 output 兜底 8192，对大窗口偏保守（折叠偏早方向，安全）
        // v0.10.3 复审 W23（第 5 轮，三审 P3-6）防御保留、收紧到病态域：仅 output ≥ window
        //（跨源组合：宿主注册表窗口收缩到 < 静态 output，usable=max(1,负)=1 → 每 turn 恒
        // emergency 全量折叠）才钳 window×10%；与 estimate.mjs okRel 关系式（output<window
        // 才合法）同界——病态组合下偏晚折叠优于死循环强折
        const rawOutput = Number.isFinite(est.output) && est.output > 0 ? est.output : 0;
        const effOutput = rawOutput < window ? rawOutput : Math.floor(window * 0.1);
        const usable = Math.max(1, window - effOutput);
        // v0.7 baseline 附加量模型：账面水位 = (estFinal + baseline) / usable——
        // estFinal 只含账本可见消息的估算，结构性开销（system/tools/挂载前历史）由 baseline 加法补上。
        const sessionBaseline = plugin._sessionBaseline?.get(sessionId)?.baseline ?? 0;
        let usageRatio = (est.estFinal + sessionBaseline) / usable;
        // v0.6.31 止血：有新鲜真实观测（30 分钟内）时，水位以真实 input 为准（观测 > 预测）。
        // Day-1 实测：clipped-k̂ 钉死 5.0 的会话，账面水位 102.2% 而真实仅 62%——k̂ 乘数在
        // 「永久性结构缺口」（挂载前历史不在账本）面前数学上无解，EMA 钉死不收敛，
        // 误触发强制折叠（白折 1679 条）。真实 input 天然是正确分子，直接采用。
        // 已知残差：真实 input 是「上一次请求」的观测，不含当前 turn 新增的消息——
        // 极端场景（单 turn 涌入巨量工具输出）下可能低估一轮；30 分钟新鲜窗封顶风险，
        // 且宿主自身压缩是真实溢出的最后防线（wanjuan 强折只是助手，不是唯一防线）。
        try {
          const real = plugin._lastRealInput?.get(sessionId);
          // 复审 R24（外部审核 S3 P3）：时钟回拨负差值不设防——real.t 落在未来时旧观测
          // 被无限期采信（age >= 0 下界，与 classifyMiss 同族）
          if (real && Date.now() >= real.t && Date.now() - real.t < 30 * 60 * 1000 && Number.isFinite(real.input) && real.input > 0) {
            // 复审 R24（外部审核 P1-3）：真实 input 是「上一次请求」的观测——观测之后
            // 新增的消息（assistant 输出/工具结果）不在其中，单 turn 涌入巨量输出时
            // 低估一轮致折叠过晚（源注释自认的已知残差）。加算观测 seq 之后新增 active
            // 消息的 tok（观测的权威性保留，新增开销不漏算）
            let extraTok = 0;
            if (Number.isFinite(real.seq)) {
              try {
                for (const m of wj.ledger.getActiveMessages()) {
                  // 复审 R24（外部审核 S3 P3）：>= 含观测对应的 assistant 消息自身——
                  // 其输出 tok 是下一请求输入的一部分（严格 > 曾漏加算长输出一轮）
                  if ((m.seq ?? 0) >= real.seq) extraTok += (m.tok ?? 0);
                }
              } catch {}
            }
            const realRatio = (real.input + extraTok) / usable;
            if (Math.abs(realRatio - usageRatio) > 0.2) {
              // 节流：钉死会话每个 turn 都背离，10 分钟内不重复打，防淹没日志环
              const lastDivergeT = plugin._lastDivergeLog?.get(sessionId) ?? 0;
              if (Date.now() - lastDivergeT > 10 * 60 * 1000) {
                plugin._lastDivergeLog.set(sessionId, Date.now()); // v0.10.2 复审：去写入即弃兜底写法
                plugin.pushLog('log', `[水位] 账面 ${(usageRatio * 100).toFixed(1)}% vs 真实 ${(realRatio * 100).toFixed(1)}%（背离 >20%，以真实为准——k̂ 受结构性缺口影响）`);
              }
            }
            usageRatio = realRatio;
          }
        } catch {}
        // foldBridge 声明已上移至小会话早退判定之前（复审 R10）

        const wmAction = classifyWaterMark(usageRatio); // v0.9.0-m5.7（复审 A-P3）：单次计算，消除同 turn 双调用
        if (wmAction === 'emergency') { // v0.9.0-m5.3：≥95%（阈值单点化于 gate.mjs）
          plugin.pushLog('warn', `🚨 水位达到 ${(usageRatio * 100).toFixed(1)}%（模型 ${provider || '?'}/${model || '?'}，窗口 ${window}−输出${effOutput}=${usable}）！正在强制执行后台保护性折叠...`);
          try {
            // v0.9.0-m5.6（复审 A-P2-3）：新鲜观测下 usageRatio 已被真实水位替换（emergency ⟹ 真实 ≥95%）；
            // 观测陈旧时账面可能受 k̂ 虚高影响——不改变保守折叠方向（可恢复 > 溢出 400），但打标可观测。
            const realChk = plugin._lastRealInput?.get(sessionId);
            // v0.10.3 复审 W8（第 3 轮，P3）：补 now>=real.t 时钟回拨防线（与 1837 主替换同款）——
            // 未来时刻的旧观测会让诊断标失真（仅诊断路径，主替换防线已在）
            const realFresh = realChk && Date.now() >= realChk.t && Date.now() - realChk.t < 30 * 60 * 1000 && Number.isFinite(realChk.input) && realChk.input > 0;
            if (!realFresh) plugin.pushLog('log', '[水位] emergency 触发时无 30 分钟内真实观测（账面口径），按保守方向仍折叠');
            // R13-P3-5：窗口来自兜底口径时的诊断标（分母偏保守，对齐 realFresh 陈旧标）
            if (windowSource === 'fallback') plugin.pushLog('log', '[水位] emergency 触发时窗口来自兜底口径（宿主注册表未解析/未知模型）——分母偏保守');
          } catch {}
          const toFold = byTime.slice(0, byTime.length - TAIL_RETENTION);
          let foldSeq = Promise.resolve(); // R9-P3-1：链在 try 外声明——部分失败也保持 foldBridge 排队（autoReconcile 不抢跑）
          try {
            // 关键：按显式 id 列表折叠。传 range 端点在 UUID id 下会按字典序
            // 折出一段随机邻域，保尾 20 条完全不成立。
            // v0.9.0-m5.10（模型自适应待办）：分批折叠——单批 srcTok ≤ 100K，避免巨型单块
            //（raw 文件过大 + 宿主单次 compactRegion 跨度超大易超窗口/超时）。批序从最老
            // 开始；每批独立块 + 独立桥接（桥接串行链，防宿主并发压缩锁冲突）。
            // 边界：单条消息 tok 超 100K 时独立成批（消息不可拆，批可超上限）。
            const FOLD_BATCH_TOK = 100_000;
            const FOLD_BATCH_MAX_MSGS = 5000; // R9-P2-2：0-tok 消息可堆爆 4MB meta 保险丝——条数第二维度（低于 2 万 stubs 保险丝）
            const batches = [];
            let curBatch = [], curTok = 0;
            for (const m of toFold) {
              if (curBatch.length > 0 && (curTok + (m.tok || 0) > FOLD_BATCH_TOK || curBatch.length >= FOLD_BATCH_MAX_MSGS)) { batches.push(curBatch); curBatch = []; curTok = 0; }
              curBatch.push(m); curTok += (m.tok || 0);
            }
            if (curBatch.length > 0) batches.push(curBatch);
            const n = toFold.length;
            // R15-P2-4b：最小收益门——批 srcTok 低于摘要成本（宿主 checkpoint 摘要 ~1.2K 起）的
            // 6 倍时折了白折（净收益为负，宿主净收益检查④同款语义），跳过并 loud；全部批次
            // 低于门限时说明尾部 20 条已占满窗口，强折无解，兜底提示开新会话。
            const FOLD_MIN_BATCH_TOK = 8000;
            const failedBatches = [];
            let lowGainBatches = 0, lowGainTok = 0;
            for (const [bi, batch] of batches.entries()) {
              // R15-P2-2：批间隔离——单批失败只记账不中断后续批次；旧写法一颗毒丸（如单条
              // 工具结果超 raw 上限抛 RAW_TOO_LARGE）卡死整轮紧急折叠，后面批次永远折不掉
              try {
                const batchTok = batch.reduce((s, m) => s + (m.tok || 0), 0);
                if (batchTok < FOLD_MIN_BATCH_TOK) {
                  lowGainBatches += 1; lowGainTok += batchTok;
                  // 复审 R11（片B P3-3）：逐批行与聚合告警同款 30 分钟节流（独立键不抢配额）
                  const lastLowGain = plugin._lastDivergeLog?.get(sessionId + '|lgb') ?? 0;
                  if (Date.now() - lastLowGain > 30 * 60 * 1000) {
                    plugin._lastDivergeLog.set(sessionId + '|lgb', Date.now());
                    plugin.pushLog('log', `批 ${bi + 1}/${batches.length} 收益不足（${batchTok} tok < ${FOLD_MIN_BATCH_TOK}，摘要成本 ~1.2K+）——跳过强折`);
                  }
                  continue;
                }
                const summary = batches.length > 1
                  ? `【万卷引擎自动折叠 ${bi + 1}/${batches.length}】水位已达 ${(usageRatio * 100).toFixed(1)}%，本批折叠 ${batch.length} 条消息；如需原文可用 wj_decompress 恢复。` // R9-P3-5：批 2+ 非最老，去掉「最老」歧义
                  : `【万卷引擎自动折叠】水位已达 ${(usageRatio * 100).toFixed(1)}%，最老的 ${n} 条消息已折叠为本摘要；如需原文可用 wj_decompress 恢复。`;
                // v0.6.12：折叠前算好宿主 seq 跨度，随 fold 事件入账（审计可追溯）
                const bSeqs = batch.map((m) => m.seq).filter((x) => typeof x === 'number');
                const bSpan = bSeqs.length ? [bSeqs.reduce((a, b) => (a < b ? a : b)), bSeqs.reduce((a, b) => (a > b ? a : b))] : undefined; // reduce 防栈溢出
                const blockId = wj.compressor.compress({
                  ids: batch.map((m) => m.id),
                  seqSpan: bSpan,
                  summary,
                  // 摘要自身的 token 成本（此前漏传，块元数据 sumTok 恒为 0）
                  sumTok: wj.estimator.estimate({ messages: [{ tok: estimateTok(summary), cls: 'text' }] }, { provider, model }).estRaw, // P0-8：estimate 只读 tok，bytes 恒 0
                });
                plugin.pushLog('log', `✅ 自动折叠完成：块 ${blockId}，账本释放 ${batch.length} 条消息${batches.length > 1 ? `（批 ${bi + 1}/${batches.length}）` : ''}。`);
                // 复审 R10（片B P3）：emergency 强折同样清理降频旧键（手动路径已接，
                // 强折路径漏接——nudge 候选被强折后 reject 状态泄漏）
                try { wj.nudge.pruneFolded(new Set(batch.map((m) => m.id))); } catch {}
                plugin._lastFoldAt?.set(sessionId, Date.now()); // v0.9.0-m5.7：折叠打点（compress-repay 归因窗口起点）
                if (wj.ledger.getDegraded().includes('stub-snapshot-skipped')) {
                  // 复审 R11（片B2 P3）：30 分钟节流——degraded Set 只增不减，标记置位后
                  // 持续高危会话每批成功折叠都会重复 pushLog 同一条 warn（挤占日志环）
                  const lastStub = plugin._lastDivergeLog?.get(sessionId + '|stub') ?? 0;
                  if (Date.now() - lastStub > 30 * 60 * 1000) {
                    plugin._lastDivergeLog.set(sessionId + '|stub', Date.now());
                    plugin.pushLog('warn', `块 ${blockId} 超 2 万条未携带消息快照（字节防膨胀保险丝，stub 三无退化）`); // 复审 F3：保险丝信号 loud
                  }
                }
                // M3.5：账本折完，桥接宿主原生压缩，把真实会话日志的同段区间也收掉（批间串行）
                const seqs = batch.map((m) => m.seq).filter((s) => typeof s === 'number');
                if (seqs.length > 0) {
                  // v0.9.0-m5.10（分批竞态实测修复 + R9-P3-2）：装填后立即标 pending（防冷启动补桥在
                  // 「批 1 已 pending、批 2 未发起」窗口重复桥接，探针实证 b2 双桥）；无 seq 批不标
                  //（无锚永不被桥接，留 pending 只会永恒悬挂）
                  markBridge(sessionId, blockId, 'pending');
                  const lo = seqs.reduce((a, b) => (a < b ? a : b)), hi = seqs.reduce((a, b) => (a > b ? a : b)); // reduce 防栈溢出
                  // 桥接串行链：thunk 延迟调用（前一批 settle 后才发起下一批）——
                  // 直接调用会同步并发多个 compactRegion，撞宿主压缩锁
                  foldSeq = foldSeq.then(() => {
                    const br = tryHostCompaction(a0, lo, hi, blockId, sessionId);
                    return br ?? Promise.resolve();
                  });
                }
              } catch (err) {
                failedBatches.push(bi + 1);
                plugin.pushLog('warn', `自动折叠批 ${bi + 1}/${batches.length} 失败（跳过继续）：${err.message}`);
              }
            }
            if (lowGainBatches > 0 && lowGainBatches === batches.length) {
              // 复审 R11（片B2 P3-5）：30 分钟节流——持续 ≥95% 会话每 turn/end 重复刷
              // 2-3 条告警易占满 30 条内存日志环（与水位背离日志同范式）
              const lastLowGain = plugin._lastDivergeLog?.get(sessionId + '|lg') ?? 0;
              if (Date.now() - lastLowGain > 30 * 60 * 1000) {
                plugin._lastDivergeLog.set(sessionId + '|lg', Date.now());
                plugin.pushLog('warn', `🚨 强折跳过：${batches.length} 批全部收益不足（共 ${lowGainTok} tok）——可折区间太小，尾部 20 条已占满可用窗口；建议开新会话（宿主原生压缩兜底）`);
              }
            }
            if (failedBatches.length > 0) plugin.pushLog('error', `自动折叠部分失败（${failedBatches.length}/${batches.length} 批）：批 ${failedBatches.join('、')}；其余批次已正常折叠`);
            if (batches.length > 1) plugin.pushLog('log', `自动折叠汇总：${n} 条消息 → ${batches.length} 块（每批 srcTok ≤ 100K）。`);
          } catch (err) {
            plugin.pushLog('error', `自动折叠失败: ${err.message}`);
          } finally {
            foldBridge = foldSeq; // R9-P3-1：部分失败也保持链排队（赋值移入 finally）
          }
        } else if (wmAction === 'nudge') { // v0.9.0-m5.3：≥80%（阈值单点化于 gate.mjs）
          // M5.2：结构化 nudge 产出。80% 水位触发（Gate 的 growth 门留给 L2；
          // 方案 B 语义已定：lastFoldEstRaw 取折叠后 estRaw——折叠前基线会让 growth 变负数长哑火）
          const pool = byTime.slice(0, byTime.length - TAIL_RETENTION);
          const cand = pool;
          const cseqs = cand.map((m) => m.seq).filter((x) => typeof x === 'number');
          // v0.7.7 E1-1：reduce 挪进空数组守卫内——旧写法在守卫前求值，seq 缺失的遗留账本
          // （M3.5 之前的 msg 事件无 seq）在此抛 RangeError，本轮 nudge 不产出且补桥链不执行
          const span = cseqs.length ? `（seq ${cseqs.reduce((a, b) => (a < b ? a : b))}→${cseqs.reduce((a, b) => (a > b ? a : b))}，共 ${cand.length} 条）` : `（共 ${cand.length} 条）`;
          // v0.7.7 P1-5(D)：宿主缺 turn 字段时自增兜底——否则 _injectedTurns 恒记 {0}，
          // 第二个 pending 起全被防御分支吞掉，nudge 一生只注入一次。
          const myTurn = (plugin._turnCounters?.get(sessionId) ?? 0) + 1;
          plugin._turnCounters?.set(sessionId, myTurn);
          const turnNo = ev.data?.turn ?? myTurn;
          // v0.9.0-m5.6（复审 A-P2-3 附带发现）：v0.6.35 的「二次确认」跳过分支是死代码——
          // 它与本 turn/end 上方的真实水位覆盖共用同一个 30 分钟新鲜窗：观测新鲜时 usageRatio
          // 已被 realRatio 替换（进入 nudge 分支 ⟹ realRatio≥0.80，跳过恒不触发）；观测陈旧时
          // 本块自己的新鲜门也恒失败。保留「无新鲜观测」诊断日志（定位水位失效路径），删除死分支。
          // emergency 侧同理不做「真实低即跳过」——误折叠可恢复（安全方向），真溢出是请求 400；
          // 账面虚高由上方新鲜覆盖承担，观测陈旧时保守折叠但打诊断标（见 emergency 分支）。
          try {
            const realNow = plugin._lastRealInput?.get(sessionId);
            if (!(realNow && Date.now() - realNow.t < 30 * 60 * 1000 && Number.isFinite(realNow.input) && realNow.input > 0)) {
              const lastT = plugin._lastDivergeLog?.get(sessionId + '|nn') ?? 0;
              if (Date.now() - lastT > 30 * 60 * 1000) {
                plugin._lastDivergeLog.set(sessionId + '|nn', Date.now()); // v0.10.2 复审：去写入即弃兜底写法
                plugin.pushLog('log', '[nudge] 无新鲜真实观测，按账面水位产出（诊断）');
              }
            }
          } catch {}
          let nudgeMsg = null;
          let candidateIds = [];
          let candidates = []; // v0.7.7 P0-1(D)：候选对象（含各自 range），reject/accept 逐候选记账
          try {
            // 池已按 TAIL_RETENTION 切过，禁用 findCandidates 内部的二次尾部保留
            candidates = wj.nudge.findCandidates(pool, { tailKeepTok: 0 });
            // v0.7.7 E1-2：先按 shouldNudge 过滤再入 pending——否则 pending.candidates 含
            // 未注入的被压制候选，accept 清账会旁路击穿其 3-strike 降频状态
            candidates = candidates.filter((c) => wj.nudge.shouldNudge(c.range, turnNo));
            if (candidates.length > 0) {
              nudgeMsg = wj.nudge.buildNudgeMessage(candidates, turnNo);
              candidateIds = candidates.flatMap((c) => [c.range[0], c.range[1]]);
            }
          } catch (e) {
            plugin.pushLog('warn', `[nudge] 构建失败：${e.message}`);
          }
          if (nudgeMsg) {
            // 风险 B 接线：上一轮 nudge 已送达但模型未消费（消费走 accept 清账）→ 记 reject 降频，防 nagging
            const old = plugin._pendingNudge.get(sessionId);
            if (old && old.injectedAt !== undefined && old.turn !== turnNo && old.candidateIds.length > 0) {
              try {
                // v0.7.7 P0-1(D)：逐候选记账（并集 key 清不掉单候选状态）
                wj.nudge.recordRejectCandidates(old.candidates ?? [], turnNo);
                plugin.pushLog('log', `[nudge] 上一轮 nudge 未被消费（turn ${old.turn}），已按 ${old.candidates?.length ?? 0} 个候选记 reject 降频`);
              } catch (e) { plugin.pushLog('warn', `[nudge] reject 记账失败：${e.message}`); }
            }
            plugin._pendingNudge.set(sessionId, { message: nudgeMsg, turn: turnNo, candidateIds, candidates });
            plugin.pushLog('warn', `⚠️ 水位达到 ${(usageRatio * 100).toFixed(1)}%，nudge 已产出（turn ${turnNo}，${nudgeMsg.tok} tok），待下轮 pre-step 注入${span}。`);
          } else {
            // v0.7.7 E2-1：降频压制时清掉未消费的旧 pending——否则 pre-step 会把同一
            // stale 消息逐轮重注入（实测 9 轮 9 注入，「静默 3 轮」从未发生）。
            if (plugin._pendingNudge.has(sessionId)) {
              plugin._pendingNudge.delete(sessionId);
              plugin.pushLog('log', '[nudge] 被降频规则过滤——已清未消费的旧 pending，停止重注入');
            }
            plugin.pushLog('warn', `⚠️ 水位达到 ${(usageRatio * 100).toFixed(1)}%，nudge 被降频规则过滤（建议主动调用 wj_compress 折叠最老消息${span}）。`);
          }
        } else {
          // v0.10.3 复审 W5（第 3 轮，P2-2）：水位回落 <80% = 压力解除——已注入未消费的
          // pending 是过时菜单（继续跨 turn 重注入会诱导撞「区间无效」，且 reject 降频
          // 被绕过：水位回落窗内 turn/end 不进 nudge 分支，3-strike 状态永不推进）。
          // 记 reject 推进降频状态并清除，pre-step 不再重注入；emergency 分支不清
          //（水位 ≥95% 时保留菜单供模型手动响应是合理路径）。
          const stale = plugin._pendingNudge.get(sessionId);
          if (stale) {
            if (stale.injectedAt !== undefined && (stale.candidates?.length ?? 0) > 0) {
              try {
                // v0.10.3 复审 W27b（第 6 轮，审核采纳）：turn 口径与 nudge 分支同源
                //（宿主 ev.data.turn 优先，自增计数器兜底）——纯计数器口径在宿主提供
                // turn 且不同基时会让 3-strike 的 (currentTurn−lastTurn)≥3 跨基失真。
                // W5 不递增计数器（递增是水位触发轮的记账语义），宿主缺 turn 时与
                // nudge 的 myTurn=counter+1 差 1，对 3-turn 窗判定不敏感。
                wj.nudge.recordRejectCandidates(stale.candidates, ev.data?.turn ?? plugin._turnCounters?.get(sessionId) ?? 0);
                plugin.pushLog('log', `[nudge] 水位回落至 ${(usageRatio * 100).toFixed(1)}%，未消费旧菜单已记 reject 并清除`);
              } catch (e) { plugin.pushLog('warn', `[nudge] 回落清账失败：${e.message}`); }
            }
            plugin._pendingNudge.delete(sessionId);
          }
        }
        // v0.6.4：自动补桥——本轮若有折叠桥接则排队在其后，避免宿主并发压缩冲突；
        // 复审 R6（片2 P2-2）：快照本 turn 的 sessionId 传入，链 settle 后仍归本会话
        Promise.resolve(foldBridge).then(() => plugin._autoReconcile?.(sessionId)).catch(() => {});
      }
    } catch (e) {
      plugin.pushLog('warn', `session/event ${ev.type} fail: ${e.message}`);
    }
  });

  // M5.2：agent/pre-step waterfall —— 把 pending nudge 送达模型
  // 配方（探针实证）：注入消息必须带 source.kind，否则宿主 'reading kind' 崩溃；form 宿主不读，仅自文档化
  try {
    ctx.on('agent/pre-step', (plugin._preStepHandler = async (payload, next) => {
      const decision = await next();
      try {
        // 风险 A 自愈（R15-P2-3b 修订）：payload 带会话身份（agent.id/sessionId）时只查显式
        // key——_currentSessionId 兜底只在 payload 完全无身份时启用。旧写法 A 的 pre-step
        // 在 A 无 pending 时会捡到 _currentSessionId（=最近有事件的 B）的 pending，把 B 的
        // 压缩建议注进 A 的对话、B 自己反而收不到（m5.15 提示语「候选可能属于其他会话」
        // 正是此症状）。无身份 payload 的兜底语义保留（v0.7.7 原行为：测试直调等场景）。
        const explicitKeys = [...new Set([payload?.agent?.id, payload?.sessionId].filter(Boolean))];
        const hitKey = explicitKeys.find((k) => plugin._pendingNudge.has(k))
          ?? (explicitKeys.length === 0
            ? [plugin._currentSessionId, 'default'].filter(Boolean).find((k) => plugin._pendingNudge.has(k))
            : undefined);
        const sessionId = hitKey ?? explicitKeys[0] ?? plugin._currentSessionId;
        const pending = hitKey ? plugin._pendingNudge.get(hitKey) : undefined;
        if (pending) {
          const turnNo = payload?.turn ?? pending.turn;
          if (turnNo - pending.turn > 3) {
            // 陈旧 nudge（跨 3 turn 未送达/未消费）——丢弃，防迟到注入打乱上下文
            plugin.pushLog('log', `[nudge] pending 已陈旧（turn ${pending.turn} → ${turnNo}），丢弃`);
            plugin._pendingNudge.delete(hitKey);
          } else if ((plugin._injectedTurns.get(hitKey) ?? new Set()).has(turnNo)) {
            // 复审 R26（U2 P2）：同 turn 第二个非空 pre-step（工具调用常态）曾删除 pending
            //——accept 全链退化（记账日志/R16 披露/pruneFolded/reject 补记全丢）。按
            // v0.6.29 修订语义：注入后必须保留 pending 供 accept 消费，此处仅防重复注入
            plugin.pushLog('log', '[nudge] 本 turn 已注入过（同 turn 多步骤），pending 保留供 accept 消费');
          } else {
            const msgs = decision?.messages;
            if (!Array.isArray(msgs) || msgs.length === 0) {
              // v0.8.1：空 messages = 没有新 claimed 的空转 pre-step（驱动器重踢/桥接唤醒的
              // 常见形态）。这不是失败：保留 pending 等下一个真正载有用户消息的 pre-step。
              // 此前这里连 frozen 一起拦并无条件 delete——nudge 被第一个空转步骤吃掉，
              // 永远到不了模型（bb00f425 turn 527 实测：产出后 41ms 即被空转 pre-step 清掉）。
              plugin.pushLog('log', '[nudge] pre-step decision.messages 为空（空转步骤），pending 保留待下步注入');
            } else {
              const nudgeMsg = {
                id: pending.message.id ?? `wj-nudge-${turnNo}-${Date.now()}`,
                role: 'user',
                content: [{ type: 'text', text: pending.message.content }],
                source: { kind: 'wanjuan-nudge', form: 'nudge' }, // ★ 必填（探针实证）
              };
              // 插在最后一条 claimed 之后（第一方同款，缓存友好）；claimed 缺失时追加末尾
              const claimed = payload?.messages ?? [];
              const lastClaimedIndex = msgs.findLastIndex((m) => claimed.includes(m));
              const at = lastClaimedIndex >= 0 ? lastClaimedIndex + 1 : msgs.length;
              const entered = msgs.toSpliced(at, 0, nudgeMsg);
              const injectedNow = plugin._injectedTurns.get(hitKey) ?? new Set();
              injectedNow.add(turnNo);
              plugin._injectedTurns.set(hitKey, injectedNow.size > 20 ? new Set([...injectedNow].sort((a, b) => a - b).slice(-10)) : injectedNow);
              // v0.6.29 修订：注入后【保留】pending 并标记 injectedAt——
              // 消费归 accept（wj_compress 命中候选 → recordAccept + delete）；
              // 未消费的 injected pending 由下轮 turn/end 记 reject 降频。此处 delete 会让 accept 永远查空（死代码）
              pending.injectedAt = turnNo;
              plugin.pushLog('log', `[nudge] 已注入（session ${String(sessionId).slice(0, 8)}, turn ${turnNo}, ${pending.message.tok} tok）`);
              return { ...decision, messages: entered };
            }
          }
        }
      } catch (e) {
        plugin.pushLog('warn', `[nudge] pre-step 注入失败：${e.message}`);
      }
      return decision;
    }));
  } catch (e) {
    plugin.pushLog('warn', `[nudge] pre-step waterfall 注册失败：${e.message}`);
  }

  for (const t of buildTools(plugin)) {
    try {
      ctx.tools.register(t);
    } catch (e) {
      plugin.pushLog('warn', `tool register fail ${t.name}: ${e.message}`);
    }
  }

  return plugin; // v0.7.6：返回实例——与幂等复用路径的返回一致
}