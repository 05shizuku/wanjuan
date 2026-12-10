// tools/decompress-audit.mjs
// 只读诊断：统计 wj_decompress 调用轨迹。不写入，不改 src/。
// 用法：node tools/decompress-audit.mjs "E:\DSH NEXT\.dsh\profiles\desktop\.wanjuan"
import { Store } from '../src/store.mjs';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const root = process.argv[2];
if (!root) {
  console.error('用法：node tools/decompress-audit.mjs <wanjuan数据目录>');
  process.exit(1);
}

function listSessionDirs(base) {
  const out = [];
  const sessionsDir = join(base, 'sessions');
  if (existsSync(sessionsDir)) {
    // 复审 R11（片D P3-3）：withFileTypes 过滤杂散文件（daily-snapshot/full-audit 同族已修）
    let entries = [];
    try { entries = readdirSync(sessionsDir, { withFileTypes: true }); } catch { entries = []; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const p = join(sessionsDir, e.name);
      if (existsSync(p)) out.push(p);
    }
  }
  // v0.9.0-m5.6（复审 C-P2-4）：对数压缩后根目录只剩 ledger.0000.jsonl（实证形态）——补查
  if (existsSync(join(base, 'ledger.0001.jsonl')) || existsSync(join(base, 'ledger.0000.jsonl'))) out.push(base);
  return out;
}

function analyzeSession(sdir) {
  let events = [];
  try {
    // v0.10.2 复审 P3-3①：readOnly——只读诊断不得对被审目录有写副作用
    //（Store 构造期 tmp 清扫会 unlink >1h 的 *.tmp，违反 C-P0-1 只读契约家族）
    const store = new Store({ dir: sdir, readOnly: true });
    events = store.replay().events;
  } catch (e) {
    return { sdir, error: e.message, unfolds: [], bigRequests: [] };
  }

  const unfolds = [];
  for (let i = 0; i < events.length; i++) {
    if (events[i].k !== 'unfold') continue;
    let prevAt = null, nextAt = null;
    for (let j = i - 1; j >= 0; j--) if (events[j].k === 'msg') { prevAt = events[j].at; break; }
    for (let j = i + 1; j < events.length; j++) if (events[j].k === 'msg') { nextAt = events[j].at; break; }
    // 复审 R10（片D ②）：isFinite 守卫——坏事件 at 为非数字真值时 new Date().toISOString()
    // 抛 RangeError 崩全脚本（L87 注释自称已对齐，实为缺口）
    const rawAt = nextAt ?? prevAt;
    unfolds.push({ block: events[i].block, why: events[i].why, approxAt: Number.isFinite(rawAt) ? rawAt : null });
  }

  const reqPath = join(sdir, 'requests.jsonl');
  const bigRequests = [];
  if (existsSync(reqPath)) {
    // 复审 R10（片D2 ④）：readFileSync 包 try——读失败（权限/占用）不再崩全脚本，
    // 与同文件 analyzeSession 及家族逐文件容错口径对齐
    let text = '';
    try { text = readFileSync(reqPath, 'utf8'); } catch (err) { return { sdir, error: `requests.jsonl 读取失败: ${err?.message ?? '未知'}`, unfolds: [], bigRequests: [] }; }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line);
        if (r.input > 50000) bigRequests.push({ t: r.t, input: r.input, estBy: r.estBy, missKind: r.missKind });
      } catch {}
    }
  }

  return { sdir, unfolds, bigRequests };
}

console.log('=== wanjuan decompress 审计 ===');
console.log('根目录：', root, '\n');

const sessions = listSessionDirs(root);
if (sessions.length === 0) {
  console.log('未找到任何会话。');
  process.exit(0);
}
console.log(`发现 ${sessions.length} 个会话目录\n`);

let totalUnfolds = 0, totalBig = 0;
for (const sdir of sessions) {
  const r = analyzeSession(sdir);
  if (r.error) { console.log(`[FAIL] ${sdir}\n   读取失败：${r.error}\n`); continue; }
  if (r.unfolds.length === 0 && r.bigRequests.length === 0) continue;

  console.log(`[SESSION] ${sdir}`);
  console.log(`   unfold 事件数（v0.10.1 起 decompress 只读不落 unfold，现仅反映 wj_unfold 修复路径）：${r.unfolds.length}`);
  for (const u of r.unfolds) {
    // 复审 R11（片D wf ⑤）：巨大有限值（|t|>8.64e15）同款范围守卫（三工具对齐）
    const okT = (t) => Number.isFinite(t) && Math.abs(t) <= 8.64e15;
    console.log(`     - 块 ${u.block}，why=${u.why}，近似时间 ${okT(u.approxAt) ? new Date(u.approxAt).toISOString() : '未知'}`);
  }
  console.log(`   input>50K 的请求数：${r.bigRequests.length}`);
  // v0.10.2 复审 R5（片3b P3-5）：t 缺失/非法时 new Date(...).toISOString() 抛 RangeError
  // 崩整个脚本——与 L82 unfold 行的同款防护对齐（daily-snapshot C-P3-15 同族）
  const fmtT = (t) => ((Number.isFinite(t) && Math.abs(t) <= 8.64e15) ? new Date(t).toISOString() : '时间未知');
  for (const b of r.bigRequests.slice(0, 20)) {
    console.log(`     - ${fmtT(b.t)} input=${b.input} estBy=${b.estBy} miss=${b.missKind}`);
  }
  if (r.bigRequests.length > 20) console.log(`     ... 还有 ${r.bigRequests.length - 20} 条`);
  console.log();
  totalUnfolds += r.unfolds.length;
  totalBig += r.bigRequests.length;
}
console.log(`\n合计：unfold ${totalUnfolds} 次，大请求 ${totalBig} 条`);
