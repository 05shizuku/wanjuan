// M1 局限（P2-5）：classifyMiss 只会产 new/unattributed。
//   ttl/seam/restart/abort/provider-miss 归因检测待 M3 的 seam 探针 + 供应商反馈接线。
//   summarize 的 byOwner 在 M1 阶段会大量落在 unattributed（尤其首次真机跑），
//   这是预期的半成品状态——月报的招牌功能要 M3 才算完整。
//   责任隔离机制本身已在：overrideMissKind 可注入 host-rewrite，写月报时能分离。
// src/diagnose.mjs
import { appendFileSync, existsSync, readFileSync, mkdirSync, statSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';

const EXPECTED_MISS = new Set(['new', 'compress-repay']);
// 责任方映射
const HOST_MISS = new Set(['rewrite', 'host-compact', 'host-rewrite', 'host-bootstrap']);
const UPSTREAM_MISS = new Set(['ttl', 'ttl-suspect', 'provider-miss', 'switch-model']);
const WANJUAN_MISS = new Set(['seam']);
const ENV_MISS = new Set(['restart', 'abort']); // v0.9.0-m5.7：环境类（进程重启/中止重发）单列，不冤枉任何一方

// v0.9.0-m5.7 归因扩展（DESIGN §3.6 六类兑现，设计稿 docs/M5归因分类设计草案.md）：
// 确定性信号优先（restart/switch-model/rewrite/compress-repay），启发式居中（ttl/abort），
// 形态归因垫底（host-bootstrap/provider-miss）。context 缺省时行为与 v0.9.0-m5.6 逐位一致。
export function classifyMiss({ usage, est, divergeAt = null, baseline = 0, context = {} } = {}) {
  if (!usage) return 'unattributed';
  // 复审 R11（片D P3-1）：typeof NaN === 'number' 漏 NaN——非有限值同归 unattributed
  //（record 落盘侧已钳 0，此处保证归因链一致）。
  // 复审 R11（片E2b P3）：负值同拦（与 summarize >=0 双拦对齐）——负 cached 会让
  // missTok 虚增并误标 ttl-suspect 冤枉上游
  if (!Number.isFinite(usage.input_tokens) || usage.input_tokens < 0) return 'unattributed';
  if (!Number.isFinite(usage.cached) || usage.cached < 0) return 'unattributed';
  const missTok = Math.max(0, usage.input_tokens - usage.cached);
  if (missTok === 0) return 'new';
  // —— 确定性信号 ——
  if (context.bootChanged) return 'restart'; // 进程重启（上一条遥测属旧 boot）
  if (context.modelChanged) return 'switch-model'; // provider/model 与上一条不同
  if (context.rewriteObserved) return 'rewrite'; // 本 turn 账本发生过 mut 突变吸收
  const nowT = context.nowT ?? Date.now();
  // 复审 R5（片3b P3-4）：时钟回拨守卫——nowT < recentFoldAt（回拨）时差值为负，
  // 旧写法负值恒过 <120s 检查把正常请求误标 compress-repay（abort 分支的 gap>0
  // 守卫 R2-P3-3 的对称防护）；负差值（回拨）不满足「折叠后首请求」语义
  const sinceFold = context.recentFoldAt !== undefined && context.recentFoldAt !== null ? nowT - context.recentFoldAt : Infinity;
  if (sinceFold >= 0 && sinceFold < 120_000) return 'compress-repay'; // 折叠后首请求的一次性重付
  // —— 启发式（中置信）——
  const gap = context.prevT && nowT > context.prevT ? nowT - context.prevT : 0;
  if (context.prevT && gap > (context.cacheTtlSuspectMs ?? 600_000)) {
    // 长间隔 + 缓存占比腰斩才标 ttl（长间隔但缓存稳定 = 上游保住了，不算）
    const curRatio = usage.cached / usage.input_tokens;
    const prevRatio = context.prevInput > 0 ? context.prevCached / context.prevInput : -1;
    if (prevRatio >= 0 && curRatio < prevRatio * 0.5) return 'ttl-suspect';
  }
  // abort：30s 内「重发」且 miss 巨大。三重守卫（v0.9.0-m5.8 复审 R2-P3-3）：
  // ① gap>0 显式要求（时钟回拨时 nowT≤prevT → gap=0 不进）；② 输入相似性（重发的
  // input 与上次同量级，hello→贴大文件的正常增长不误标）；③ miss > 上次 estFinal 一半。
  if (context.prevT && gap > 0 && gap < 30_000 && context.prevEstFinal > 0 && context.prevInput > 0
      && usage.input_tokens >= context.prevInput * 0.5 && usage.input_tokens <= context.prevInput * 3
      && missTok > context.prevEstFinal * 0.5) return 'abort';
  // —— 形态归因（原有路径，不变）——
  // v0.7.3：挂载前固定开销单列——账本消息可忽略（estRaw < baseline/10）且全量击穿，
  // miss 几乎全部来自 system/tools/挂载前历史（结构性），单列 host-bootstrap 归 host 桶
  if (usage.cached === 0 && !divergeAt && baseline > 0 && est && est.estRaw < baseline * 0.1) return 'host-bootstrap';
  // v0.6.27：门槛 10K → 1K（真机数据：6 个 ~9K 的新击穿全掉进了 unattributed）——
  // 全量击穿（cached=0）且无分歧点，基本就是上游的锅
  if (usage.cached === 0 && !divergeAt && missTok > 1000) return 'provider-miss';
  return 'unattributed';
}

export class Diagnoser {
  constructor({ dir, readOnly = false, onWarn } = {}) {
    this.dir = dir;
    this.readOnly = readOnly; // v0.8.0 根锁
    // 复审 R22（M1 P3）：onWarn 透传族接入（与 store/blocks 同族）——readAll 坏行信号
    // 不再走 console 死信道（「报告基于残缺数据」的唯一披露点必须生产可见）
    this.onWarn = onWarn ?? ((msg) => console.warn(`[wanjuan/diagnose] ${msg}`));
    if (!this.readOnly && !existsSync(dir)) mkdirSync(dir, { recursive: true }); // R13-P3-2：只读实例不建目录（C-P0-1 构造期副作用契约补全）
    this.path = join(dir, 'requests.jsonl');
  }

  record({ n, t = Date.now(), provider, model, usage, est, khat, calibrating, degraded = [], divergeAt = null, overrideMissKind = null, baseline = 0, context = null, boot = null }) {
    if (this.readOnly) return null; // v0.8.0 根锁：只读实例不写共享遥测（requests.jsonl 为 append 型，双进程交错会撕裂半行）
    // 复审 R11（片D P2）：落盘前数值校验——classifyMiss:22-23 的 typeof 守卫未贯彻到
    // 落盘，宿主一次非数值 usage（字符串经 normalizeUsage 算术拼接）会让
    // rec.input/missTok=NaN/字符串落盘，一条坏行污染整份月报（hitRate/byOwner 全 NaN）。
    // 复审 R11（片D P3）：负值同款钳制（isFinite 放过负数 → hitRate 负百分比直印月报）
    const input = Number.isFinite(usage?.input_tokens) ? Math.max(0, usage.input_tokens) : 0;
    const cached = Number.isFinite(usage?.cached) ? Math.max(0, usage.cached) : 0;
    const missTok = Math.max(0, input - cached);
    const missKind = overrideMissKind || classifyMiss({ usage, est, divergeAt, baseline, context: context ?? {} });

    const rec = {
      ...(n !== undefined ? { n } : {}), // v0.7.7 P2-17(D)：dsh 不传 n，落盘 undefined 键无意义
      t, provider, model,
      input, cached,
      new: missTok,
      estBy: est?.estFinal ?? 0,
      khat: khat ?? 1,
      calibrating: !!calibrating,
      missKind,
      missTok,
      degraded: Array.isArray(degraded) ? [...degraded] : [],
      divergeAt,
      baseline,
      ...(boot ? { boot } : {}), // v0.9.0-m5.7：boot 戳入档（restart 归因 + 跨进程追溯）
    };
    // v0.6.5：遥测非 durability 数据——超 5MB 轮转保留尾 2000 行，防止无限增长
    try {
      if (statSync(this.path).size > 5 * 1024 * 1024) {
        const tail = readFileSync(this.path, 'utf8').trim().split('\n').slice(-2000);
        // v0.7.6 P1(C2)：轮转改原子写——裸截断重写的崩溃窗口正是坏行来源
        // v0.10.3 复审 W3（第 1 轮）：tmp 唯一化对齐全库范式（store.writeBlock/estimate/
        // blocks.writeRaw 的 Date.now-pid-rand）——固定名在防御纵深（根锁失效/绕过 dsh 直调）
        // 下互相截断同一名，撕裂落盘整表回空
        const rtmp = `${this.path}.tmp-${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
        writeFileSync(rtmp, tail.join('\n') + '\n', 'utf8');
        renameSync(rtmp, this.path);
      }
    } catch {}
    try {
      appendFileSync(this.path, JSON.stringify(rec) + '\n', 'utf8');
    } catch (e) {
      // v0.10.3 复审 W17（第 4 轮，P3-8）：遥测自称「非 durability 数据」却比轮转段更脆
      //（目录运行期被删/ENOSPC/EPERM 裸抛穿事件链）——丢弃该条并可见化
      //（recordUsage 消费方对 null 返回安全）
      try { this.onWarn(`requests.jsonl 写入失败（该条遥测丢弃）：${e?.message ?? e}`); } catch {}
      return null;
    }
    return rec;
  }

  readAll() {
    if (!existsSync(this.path)) return [];
    const text = readFileSync(this.path, 'utf8');
    const out = [];
    let bad = 0;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      // v0.7.6 P1(C1/C2)：坏行跳过而非抛错——旧语义下一条坏行永久毒化 provider/model 探测。
      // 复审 R10（片D ①）：对象类型守卫（lastRecord 同款）——可解析标量/数组行会让
      // summarize 累加 undefined → 命中率/byOwner 全 NaN 污染月报
      try {
        const o = JSON.parse(line);
        if (o && typeof o === 'object' && !Array.isArray(o)) out.push(o);
        else bad++;
      } catch { bad++; }
    }
    // 复审 R22（M1 P3）：坏行信号走 onWarn 透传族（包 try——自定义 onWarn 抛错不中断 readAll）
    if (bad > 0) { try { this.onWarn(`requests.jsonl 有 ${bad} 行损坏，已跳过`); } catch {} }
    return out;
  }

  size() { return this.readAll().length; }

  // v0.9.0-m5.7：尾部读取最近一条遥测（归因时序上下文）。全量读较重——调用方（dsh）
  // 按会话缓存，仅在进程内首次需要时调用，勿放请求热路径。
  lastRecord() {
    if (!existsSync(this.path)) return null;
    try {
      const lines = readFileSync(this.path, 'utf8').trim().split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const o = JSON.parse(lines[i]);
          // 复审 R10（片D1 P3）：与 readAll:116 守卫对称补 !Array.isArray——尾部数组行
          // 会被当 prevRec 返回（叠加 legacy 记录 bootChanged 恒真 → 首请求误归因 restart）
          if (o && typeof o === 'object' && !Array.isArray(o)) return o;
        } catch { continue; }
      }
      return null;
    } catch { return null; }
  }

  summarize() {
    const rs = this.readAll();
    if (rs.length === 0) {
      return { total: 0, hitRate: 0, coreHitRate: 0, expectedMissTok: 0, anomalyMissTok: 0, byOwner: { host: 0, upstream: 0, wanjuan: 0, environment: 0, unattributed: 0 } };
    }

    let input = 0, cached = 0;
    let expectedMissTok = 0, anomalyMissTok = 0;
    let hostMissTok = 0, upstreamMissTok = 0, envMissTok = 0;
    const byOwner = { host: 0, upstream: 0, wanjuan: 0, environment: 0, unattributed: 0 };

    for (const r of rs) {
      // 复审 R11（片D P2）：字段级 isFinite 守卫——坏字段记录按 0 计，不再 NaN 污染。
      // 复审 R11（bbf4e520 P3-1）：≥0 双拦对齐全库范式（estimate.mjs:262/dsh.mjs:64/
      // ledger.mjs:244 均为 isFinite+≥0）——存量磁盘行的负值（旧版本无钳制期落盘/
      // 绕过 dsh 的直接写入）不再进汇总，hitRate 不再出负百分比
      const ri = Number.isFinite(r.input) && r.input >= 0 ? r.input : 0;
      const rc = Number.isFinite(r.cached) && r.cached >= 0 ? r.cached : 0;
      const rm = Number.isFinite(r.missTok) && r.missTok >= 0 ? r.missTok : 0;
      input += ri; cached += rc;
      const isExpected = EXPECTED_MISS.has(r.missKind);

      if (isExpected) {
        expectedMissTok += rm;
      } else {
        anomalyMissTok += rm;
        if (HOST_MISS.has(r.missKind)) { hostMissTok += rm; byOwner.host += rm; }
        else if (UPSTREAM_MISS.has(r.missKind)) { upstreamMissTok += rm; byOwner.upstream += rm; }
        else if (ENV_MISS.has(r.missKind)) { envMissTok += rm; byOwner.environment += rm; }
        else if (WANJUAN_MISS.has(r.missKind)) { byOwner.wanjuan += rm; }
        else { byOwner.unattributed += rm; }
      }
    }

    // 复审 R11（片D P3-2）：cached>input 异常遥测时命中率 >100%——min(1,·) 钳制
    const hitRate = input === 0 ? 0 : Math.min(1, cached / input);
    // v0.9.0-m5.8 复审 R2-P3-2：环境击穿（restart/abort）同样剥离出核心分母——
    // 它们不是万卷可改善的 miss，留在分母会系统性压低 coreHitRate
    const coreInput = input - hostMissTok - upstreamMissTok - envMissTok;
    const coreHitRate = coreInput <= 0 ? hitRate : Math.min(1, cached / coreInput);

    return {
      total: rs.length,
      hitRate,
      coreHitRate,
      expectedMissTok,
      anomalyMissTok,
      byOwner,
    };
  }
}
