#!/usr/bin/env node
// tools/daily-snapshot.mjs — 万卷周度哨兵（v0.8.0 护栏观测；原 v0.6.30 观察协议换代）
// 只读诊断：不写任何文件、不改任何状态。运行环境：PATH 里有系统 node 即可（本脚本无硬编码路径）。
// 数据源：
//   1. <dir>/wanjuan.log.jsonl          —— nudge 链路计数 + 7 天异常扫描（256KB 轮转只留尾 100 行，长窗计数为下界）
//   2. <dir>/requests.jsonl + sessions/*/requests.jsonl —— degraded 频次 / 极端会话 k̂ 尾部
//   3. <dir>/models-calib.json + wanjuan.lock + calib.json（根目录与 sessions/ 两处形态都扫）
// 用法：node tools/daily-snapshot.mjs <数据目录>（目录必填：argv 或环境变量 WANJUAN_DATA_DIR）
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2] ?? process.env.WANJUAN_DATA_DIR;
if (!dir) {
  console.error('用法: node tools/daily-snapshot.mjs <数据目录>（或设环境变量 WANJUAN_DATA_DIR）');
  process.exit(1);
}
if (!existsSync(dir)) {
  console.error(`数据目录不存在: ${dir}`);
  process.exit(1);
}
const day = process.env.SNAPSHOT_DAY ?? '(未标注)';
const WEEK_MS = 7 * 24 * 3600 * 1000;

console.log(`== 万卷周度哨兵（Day ${day}）==  数据目录: ${dir}`);

// ---- 1. nudge 链路计数 + 压缩率趋势（log 按时间窗切分：近 7 天 vs 前 7 天） ----
const logPath = join(dir, 'wanjuan.log.jsonl');
const mkCounts = () => ({ 产出: 0, 已注入: 0, 接受: 0, reject: 0, 注入失败: 0, 构建: 0, 陈旧: 0 });
const counts = mkCounts();
let logLines = 0;
const scanLine = (line, bucket) => {
  bucket.产出 += line.includes('nudge 已产出') ? 1 : 0;
  bucket.已注入 += line.includes('[nudge] 已注入') ? 1 : 0;
  bucket.接受 += line.includes('[nudge] 接受') ? 1 : 0;
  bucket.reject += line.includes('reject 降频') ? 1 : 0;
  bucket.注入失败 += (line.includes('pre-step 注入失败') || line.includes('pre-step waterfall 注册失败')) ? 1 : 0;
  bucket.构建 += line.includes('[nudge] 构建失败') ? 1 : 0;
  bucket.陈旧 += line.includes('pending 已陈旧') ? 1 : 0;
};
let recentLines = [];
if (existsSync(logPath)) {
  const now = Date.now();
  for (const line of readFileSync(logPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    logLines += 1;
    let t = 0;
    try { t = JSON.parse(line).t ?? 0; } catch {}
    scanLine(line, counts);
    if (t > now - WEEK_MS) {
      recentLines.push(line);
    }
    // v0.9.0-m5.6（复审 C-P3-14）：删除死桶 countsPrev 的扫描——趋势由 1b 的
    // recent7Counts/prev7Counts 正确统计，此桶从未被打印且把「近 7 天」行重复计入。
  }
} else {
  console.log('（未找到 wanjuan.log.jsonl）');
}
const rate = (c) => (c.已注入 > 0 ? ((c.接受 / c.已注入) * 100).toFixed(1) + '%' : 'N/A');
console.log(`[log ${logLines} 行，轮转截断注意] nudge 已产出=${counts.产出} 已注入=${counts.已注入} 接受=${counts.接受} reject=${counts.reject} 注入失败=${counts.注入失败} 构建失败=${counts.构建} 陈旧丢弃=${counts.陈旧}`);
console.log(`[指标] 主动压缩率（接受/已注入）= ${rate(counts)}`);

// ---- 1b. 近 7 天窗口趋势（周度哨兵专用：当前 7 天窗 vs 上一 7 天窗，全部来自 log 时间戳） ----
const recent7Counts = mkCounts();
const prev7Counts = mkCounts();
if (existsSync(logPath)) { // v0.9.0-m5.6（复审 C-P1-1）：日志缺失跳过 1b——原先裸 readFileSync ENOENT 崩掉整个脚本（2-5 节全部不执行）
  const now = Date.now();
  for (const line of readFileSync(logPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let t = 0;
    try { t = JSON.parse(line).t ?? 0; } catch {}
    if (t > now - WEEK_MS) scanLine(line, recent7Counts);
    else if (t > now - 2 * WEEK_MS) scanLine(line, prev7Counts);
  }
}
console.log(`[趋势·近7天] 注入=${recent7Counts.已注入} 接受=${recent7Counts.接受} 率=${rate(recent7Counts)} | [前7天] 注入=${prev7Counts.已注入} 接受=${prev7Counts.接受} 率=${rate(prev7Counts)}`);

// ---- 1c. 验收16：降级率漂移（周环比 >20% 告警）+ 验收15：可感知故障计数 ----
const reqFilesAll = [];
if (existsSync(join(dir, 'requests.jsonl'))) reqFilesAll.push(join(dir, 'requests.jsonl'));
// 复审 R11（片D P3）：withFileTypes + try 同款守卫（sessions 为文件/含杂散文件不崩）
let snapshotSessionEntries = [];
if (existsSync(join(dir, 'sessions'))) {
  try { snapshotSessionEntries = readdirSync(join(dir, 'sessions'), { withFileTypes: true }); } catch { snapshotSessionEntries = []; }
}
for (const e of snapshotSessionEntries) {
  if (!e.isDirectory()) continue;
  const f = join(dir, 'sessions', e.name, 'requests.jsonl');
  if (existsSync(f)) reqFilesAll.push(f);
}
let recentDeg = 0, recentRec = 0, prevDeg = 0, prevRec = 0;
{
  const now = Date.now();
  const cut = now - WEEK_MS, cut2 = now - 2 * WEEK_MS;
  for (const f of reqFilesAll) {
    let rows = [];
    try { rows = readFileSync(f, 'utf8').split('\n').filter((x) => x.trim()).map((x) => { try { return JSON.parse(x); } catch { return null; } }).filter(Boolean); } catch { continue; } // v0.9.0-m5.6（复审 C-P2-5）：逐行跳坏行，不再一条坏行丢弃整文件统计
    for (const rec of rows) {
      const t = rec.t ?? 0;
      const hasDeg = Array.isArray(rec.degraded) && rec.degraded.length > 0;
      if (t > cut) { recentRec++; if (hasDeg) recentDeg++; }
      else if (t > cut2) { prevRec++; if (hasDeg) prevDeg++; }
    }
  }
}
const rateOf = (d, n) => (n >= 30 ? d / n : null); // 样本 <30 不判定（防小样本假漂移）
const rNow = rateOf(recentDeg, recentRec), rPrev = rateOf(prevDeg, prevRec);
if (rNow === null || rPrev === null) {
  console.log(`[验收16·降级率漂移] 样本不足（近7天 ${recentRec} / 前7天 ${prevRec} 条，各需 ≥30）——不判定`);
} else {
  const drift = rPrev > 0 ? (rNow - rPrev) / rPrev : (rNow > 0 ? 1 : 0);
  const pct = (x) => (x * 100).toFixed(1) + '%';
  // 复审 R10（片D2 ①）：rPrev=0 时告警被 rPrev>0 短路——0→正（前7天零样本、本窗出现
  // 降级）是验收 16 的真实告警情形，不再盲区
  const alarm = rPrev > 0
    ? (drift > 0.2 ? ' ⚠️ 周环比漂移 >20%——按 DESIGN 验收 16 应告警排查' : '')
    : (rNow > 0 ? ' ⚠️ 前7天零样本→本窗出现降级（0→正）——按 DESIGN 验收 16 应告警排查' : '');
  console.log(`[验收16·降级率漂移] 近7天 ${pct(rNow)}（${recentDeg}/${recentRec}） vs 前7天 ${pct(rPrev)}（${prevDeg}/${prevRec}）｜漂移 ${(drift * 100).toFixed(1)}%${alarm}`);
}
// 验收15 代理计数：failed 终态桥接 + 工具报错（用户可感知故障的保守代理）
const incidents = recentLines.filter((l) => /宿主压缩失败：(?!(compactRegion: no open turn|compactRegion: start seq))/.test(l) || /执行失败: /.test(l)).length;
console.log(`[验收15·可感知故障（代理）] 近7天 ${incidents} 次（failed 终态桥接 + 工具报错；目标 0/千会话，≤1/千=达标）`);

// ---- 2. degraded 频次 + 极端会话 k̂ 尾部（按记录数取前 3 大会话） ----
const reqFiles = [];
if (existsSync(join(dir, 'requests.jsonl'))) reqFiles.push(join(dir, 'requests.jsonl'));
const sessDir = join(dir, 'sessions');
// 复审 R11（片D P3）：withFileTypes + try 同款守卫
let perSessionEntries = [];
if (existsSync(sessDir)) {
  try { perSessionEntries = readdirSync(sessDir, { withFileTypes: true }); } catch { perSessionEntries = []; }
}
for (const e of perSessionEntries) {
  if (!e.isDirectory()) continue;
  const f = join(sessDir, e.name, 'requests.jsonl');
  if (existsSync(f)) reqFiles.push(f);
}
let clipCount = 0, degradedTotal = 0, recTotal = 0;
const perSession = [];
for (const f of reqFiles) {
  let records = [];
  try {
    records = readFileSync(f, 'utf8').split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); // v0.9.0-m5.6（复审 C-P2-5）：逐行跳坏行
  } catch { continue; }
  recTotal += records.length;
  for (const r of records) {
    if (Array.isArray(r.degraded)) {
      degradedTotal += r.degraded.length;
      if (r.degraded.includes('khat-observed-clipped')) clipCount += 1;
    }
  }
  if (records.length > 0) {
    const last = records[records.length - 1];
    perSession.push({ f, n: records.length, last });
  }
}
console.log(`[requests ${reqFiles.length} 文件 / ${recTotal} 条记录] khat-observed-clipped 出现于 ${clipCount} 条记录（degraded 总项 ${degradedTotal}）`);
const top3 = perSession.sort((a, b) => b.n - a.n).slice(0, 3);
console.log('[极端会话 k̂ 尾部（按记录数前 3）]');
for (const s of top3) {
  const l = s.last;
  // v0.9.0-m5.6（复审 C-P3-15）：t 缺失不再 RangeError 崩哨兵；khat 缺失显示 ? 而非 NaN
  // 复审 R11（片D wf ⑤）：巨大有限值（|t|>8.64e15）绕过 isFinite——toISOString 抛
  // RangeError 中断哨兵后续 3-5 节（C-P3-15 修复意图的残留盲区）
  const okT = Number.isFinite(l.t) && Math.abs(l.t) <= 8.64e15;
  const tStr = okT ? new Date(l.t).toISOString().slice(5, 16) : '时间未知';
  // 复审 R10（片D2 ⑤）：Number(null)/Number('') 折算为 0——khat 缺失显 '?'（C-P3-15 口径）
  const kStr = (l.khat == null || l.khat === '' || !Number.isFinite(Number(l.khat))) ? '?' : Number(l.khat).toFixed(3);
  // v0.10.3 复审 W24（第 5 轮，三审观察）：Windows 路径分隔符不匹配 dir+'/'——先剥
  // 前缀再统一显示分隔符（纯显示层，不影响统计）
  const relF = s.f.startsWith(dir) ? s.f.slice(dir.length).replace(/^[\\/]/, '.') : s.f;
  console.log(`  ${relF} 共${s.n}条 | 最新: ${tStr} input=${Number.isFinite(l.input) ? l.input : '?'} khat=${kStr}`);
}

// ---- 3. 新机制在岗证据：k̂ calib + 根锁 + 会话 baseline（两种目录形态都扫） ----
console.log('[在岗证据]');
try {
  const raw = JSON.parse(readFileSync(join(dir, 'models-calib.json'), 'utf8'));
  // v0.9.0-m5.11：calib 为 wrapped {version, records}（兼容 legacy 裸 map）——审计子代理实证旧解析口径失真
  const c = (raw && typeof raw === 'object' && raw.records && typeof raw.records === 'object') ? raw.records : raw;
  const keys = Object.keys(c ?? {});
  const sum = keys.reduce((s2, k) => s2 + (c[k]?.n ?? 0), 0);
  console.log(`  models-calib.json: ✓ ${keys.length} 个模型 / 共 ${sum} 样本（k̂ 持久化在岗）`);
} catch { console.log('  models-calib.json: ✗ 不存在或不可读（k̂ 持久化未生效？）'); }
try {
  const lk = JSON.parse(readFileSync(join(dir, 'wanjuan.lock'), 'utf8'));
  // 复审 R19（R4 P3）：字段校验与 report.mjs 同族——JSON 合法但缺 pid/at 的锁文件
  // 不再打印「约 2900 万分钟前」假时间戳误导在岗判断
  if (!lk || !Number.isFinite(lk.pid) || lk.pid <= 0) {
    console.log(`  wanjuan.lock: ⚠ 存在但字段异常（疑似损坏）：${JSON.stringify(lk).slice(0, 80)}`);
  } else {
    const ageMin = Number.isFinite(lk.at) ? Math.round((Date.now() - lk.at) / 60000) : null;
    console.log(`  wanjuan.lock: ✓ 持锁 pid=${lk.pid} boot=${lk.boot}（${ageMin === null ? '获取时间未知' : `${ageMin} 分钟前获取`}）——根锁在岗，第二实例将只读`);
  }
} catch (e) {
  // v0.10.2 复审 R5（片3b P3-6）：区分「无锁文件」与「半截/损坏」——后者按「无实例持锁」
  // 报告会误导排查（与 report.mjs C-P2-3 的区分口径对齐）
  if (e?.code === 'ENOENT') console.log('  wanjuan.lock: ✗ 无（无实例持锁，或 v0.8.0-phase1 未部署到运行实例）');
  else console.log(`  wanjuan.lock: ⚠️ 存在但不可读（疑似半截/损坏）：${e?.message ?? e}——按「宁可只读」排查`);
}
let calibSessions = 0;
if (existsSync(join(dir, 'calib.json'))) calibSessions += 1; // owner 收编形态：根目录即会话目录
if (existsSync(sessDir)) {
  // 复审 R11（片D P3）：withFileTypes + try 同款守卫
  let calibEntries = [];
  try { calibEntries = readdirSync(sessDir, { withFileTypes: true }); } catch { calibEntries = []; }
  for (const e of calibEntries) {
    if (!e.isDirectory()) continue;
    if (existsSync(join(sessDir, e.name, 'calib.json'))) calibSessions += 1;
  }
}
console.log(`  sessions calib.json: ${calibSessions} 处（含根目录收编形态；baseline 持久化覆盖面）`);

// ---- 4. 7 天异常扫描（周度哨兵五观察点） ----
const scanPats = {
  '①根锁只读误触发': /降级只读|根锁竞争|根锁创建失败|根锁存在但无法读取/,
  '②时龄护栏拦截': /可能是仍在摘要的孤儿|拒绝补偿以防双 end/,
  '③砖化征兆': /自压缩失败|malformed-event|malformed-line/,
  '④错位拒绝（P3 候选）': /is after end/,
  '注入失败': /注入失败|构建失败/,
};
let anomalyTotal = 0;
console.log('[7 天异常扫描]');
for (const [name, re] of Object.entries(scanPats)) {
  const n = recentLines.filter((l) => re.test(l)).length;
  anomalyTotal += n;
  if (n > 0) {
    const sample = (recentLines.find((l) => re.test(l)) ?? '').replace(/^\{[^,]+,/, '').slice(0, 110);
    console.log(`  ${name}: ${n} 次 | 例: ${sample}`);
  } else {
    console.log(`  ${name}: 0`);
  }
}
console.log(`  合计: ${anomalyTotal} 次`);

// ---- 5. 人工判定项（脚本无法自动判定相关性） ----
console.log('[人工] 误触率：比对 [nudge] 接受 行的折叠区间与候选相关性（accept 行见 log 尾部，可 grep「[nudge] 接受」）');
console.log('[紧急信号] ①已注入恒 0 ②单 turn 已产出 >5 ③注入失败含宿主错误 —— 任一出现立即回滚');
