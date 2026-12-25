#!/usr/bin/env node
// tools/full-audit.mjs — 万卷真实数据完整性审计（只读，不写任何文件）
// 审计维度：
//   1. 每个会话账本：重放完整性 + assertInvariants
//   2. 原文可达不变式：每个块的 raw 归档存在且可解析，行数与块 ids 对账
//   3. 块元数据一致性：ledger 块 ↔ 磁盘 block.*.json 对账
//   4. 孤儿文件：磁盘上有、账本里没有的块文件（信息项）
//   5. 水位精度：各会话最新观测的 (estBy+baseline) vs input 误差
// 用法：node tools/full-audit.mjs [数据目录]
import { createWanjuan } from '../src/index.mjs';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';

// v0.9.0-m5.6（复审 C-P3-16）：数据目录必填参数（不再硬编码作者机器路径）
const dir = process.argv[2];
if (!dir) {
  console.error('用法: node tools/full-audit.mjs <wanjuan数据目录>');
  process.exit(1);
}
const issues = [];

function auditSession(sessDir, label) {
  const problems = [];
  const infos = []; // 局部：防跨会话累积
  let wj;
  try {
    // v0.9.0-m5.6（复审 C-P0-1，P0）：readOnly 必传——否则 Ledger 构造期超阈值自动 compact
    // 会重写被审账本（实证：5100 事件 fixture 跑完出现 0000 卷 + 旧卷被移入 archive），
    // 与持锁宿主并发时违反单写者不变式。
    wj = createWanjuan({ dir: sessDir, readOnly: true });
  } catch (e) {
    return { problems: [`账本创建/重放失败: ${e.message}`], infos: [] };
  }
  // 1. 不变式
  try {
    wj.ledger.assertInvariants();
  } catch (e) {
    problems.push(`不变式违反: ${e.message}`);
  }
  // 2. 原文可达 + 块对账
  const blocks = wj.ledger.listBlocks();
  for (const b of blocks) {
    const rawPath = join(sessDir, b.rawRef ?? `block.${b.id}.raw.jsonl`);
    if (!existsSync(rawPath)) {
      problems.push(`块 ${b.id}: raw 归档缺失（${b.rawRef}）——原文可达不变式破坏`);
      continue;
    }
    try {
      const lines = readFileSync(rawPath, 'utf8').split('\n').filter((l) => l.trim());
      // v0.10.4 复审 W42d（真机审计口径修正）：对账用 folded 实际成员而非裸 ids 数组——
      // ids 是折叠时刻快照，后续 evict 不改数组（m5.2 合法形态，真机实证 4e5151cc b2/b3
      // 的幽灵已被驱逐机制自愈，裸数组口径误报）。folded 成员 ≠ raw 行才是真不一致
      //（v0.6.34 前字典序误物化的历史残留，多出 stub 无 content 可恢复）。
      const foldedIds = (Array.isArray(b.ids) ? b.ids : []).filter((id) => {
        const m = wj.ledger.messages.get(id);
        return m && m.status === 'folded';
      });
      if (foldedIds.length > 0 && lines.length !== foldedIds.length) {
        problems.push(`块 ${b.id}: raw 行数 ${lines.length} ≠ folded 成员 ${foldedIds.length}（v0.6.34 前字典序误物化的历史残留——原文以 raw 行为准，多出 id 无 content 可恢复；可运行 tools/repair-ghost-stubs.mjs <目录> --fix 对齐）`);
      }
    } catch (e) {
      problems.push(`块 ${b.id}: raw 归档不可解析: ${e.message}`);
    }
  }
  // 3. 磁盘块文件对账（孤儿检测）
  // 复审 R11（片D P3-3）：readdirSync 包 try——子目录枚举抛错（权限/占用）不再崩整个审计
  let diskBlocks = [];
  try {
    diskBlocks = readdirSync(sessDir).filter((f) => /^block\..+\.json$/.test(f) && !f.includes('.raw.'));
  } catch { diskBlocks = []; }
  const ledgerBlockIds = new Set(blocks.map((b) => b.id));
  for (const f of diskBlocks) {
    const id = f.replace(/^block\./, '').replace(/\.json$/, '');
    if (!ledgerBlockIds.has(id)) infos.push(`${label}: 磁盘块 ${id} 不在账本块列表（unfold 后的正常残留或漂移）`);
  }
  // 4. 活跃/折叠/驱逐计数
  const msgs = [...wj.ledger.messages.values()];
  const c = { active: 0, folded: 0, evicted: 0 };
  for (const m of msgs) c[m.status] = (c[m.status] || 0) + 1;
  return { problems, infos, stats: { active: c.active, folded: c.folded, evicted: c.evicted, blocks: blocks.length } };
}

// ---- 扫描全部会话 + root ----
// v0.9.0-m5.6（复审 C-P1-2）：sessions/ 缺失 → 空扫描 + 提示，不再无头崩
// 复审 R11（片D P3）：withFileTypes 过滤杂散文件条目 + try 包裹——sessions 为文件/
// 含杂散文件时不再 ENOTDIR 中途崩
const sessionsDirPath = join(dir, 'sessions');
let sessionEntries = [];
if (existsSync(sessionsDirPath)) {
  try { sessionEntries = readdirSync(sessionsDirPath, { withFileTypes: true }); } catch { sessionEntries = []; }
}
const sessions = sessionEntries
  .filter((e) => e.isDirectory())
  .map((e) => ({
    label: e.name.replace('session-', '').slice(0, 8),
    path: join(sessionsDirPath, e.name),
  }));
if (!existsSync(sessionsDirPath)) console.log('（未找到 sessions/ 目录——只扫根目录收编形态）');
if (existsSync(join(dir, 'ledger.0001.jsonl')) || existsSync(join(dir, 'ledger.0000.jsonl'))) {
  sessions.push({ label: 'root(收编)', path: dir });
}

console.log(`== 万卷完整性审计 ==  ${sessions.length} 个账本 ==\n`);
let totalProblems = 0;
for (const s of sessions) {
  const { problems, infos, stats } = auditSession(s.path, s.label);
  totalProblems += problems.length;
  const statLine = stats ? `活跃=${stats.active} 折叠=${stats.folded} 驱逐=${stats.evicted} 块=${stats.blocks}` : '';
  console.log(`[${s.label}] ${statLine || '(无账本)'} ${problems.length === 0 ? '✅' : '✗ ' + problems.length + ' 问题'}`);
  for (const p of problems) { console.log(`   ✗ ${p}`); issues.push(`[${s.label}] ${p}`); }
  for (const i of infos) { console.log(`   ℹ ${i}`); }
}

// ---- 5. 水位精度（最新观测） ----
console.log('\n== 水位精度（各会话最新观测：estBy+baseline vs input） ==');
const reqFiles = [];
// 复审 R10（片D2 ③）：收编（root）形态补扫——L81 账本审计已扫根目录，水位段漏
// 根 requests.jsonl 与 daily-snapshot L79 口径不一
if (existsSync(join(dir, 'requests.jsonl'))) reqFiles.push({ label: 'root(收编)', f: join(dir, 'requests.jsonl') });
// 复审 R11（片D P3）：withFileTypes + try 同款守卫
if (existsSync(sessionsDirPath)) {
  for (const e of sessionEntries) {
    if (!e.isDirectory()) continue;
    const f = join(sessionsDirPath, e.name, 'requests.jsonl');
    if (existsSync(f)) reqFiles.push({ label: e.name.replace('session-', '').slice(0, 8), f });
  }
}
for (const { label, f } of reqFiles) {
  try {
    // v0.10.2 复审 P3-2：逐行跳坏行（对齐 C-P2-5 家族）——裸 .map(JSON.parse) 一条坏行
    // 就把整会话水位段炸成「读取失败」
    const rs = [];
    for (const x of readFileSync(f, 'utf8').split('\n')) {
      if (!x.trim()) continue;
      try { const r = JSON.parse(x); if (r && r.baseline !== undefined) rs.push(r); } catch {}
    }
    if (rs.length === 0) continue;
    // v0.10.4 复审 W42c（真机审计）：账本活跃=0 的历史会话（宿主已重置/清空）——
    // 最后一条遥测是历史时刻快照，误差无当前意义（真机实证 087b9e3e 399.8%），跳过
    // （判定与账本审计段同源：activeTok/leafTok 可用时为 0 视为历史形态）
    const last = rs[rs.length - 1];
    // 复审 R10（片D ③）+ R10（片D2 ②）：isFinite 硬化——坏字段（字符串/null）记录不再
    // 静默按 0 计账面给假告警，判 '?'（daily-snapshot.mjs:151 同款对齐）
    const okEst = Number.isFinite(last.estBy);
    const okBase = Number.isFinite(last.baseline);
    const book = (okEst ? last.estBy : 0) + (okBase ? last.baseline : 0);
    const err = last.input > 0 && okEst && okBase ? (((book - last.input) / last.input) * 100).toFixed(1) : '?';
    const flag = err === '?' ? ' ?' : Math.abs(Number(err)) > 10 ? ' ⚠️' : ' ✓'; // v0.9.0-m5.6（复审 C-P3-16）：无样本不再标 ✓
    const khatStr = (last.khat == null || last.khat === '' || !Number.isFinite(Number(last.khat))) ? '?' : Number(last.khat).toFixed(2);
    console.log(`[${label}] input=${Number.isFinite(last.input) ? last.input : '?'} 账面=${(okEst && okBase) ? book : '?'} 误差 ${err}%${flag} (k̂=${khatStr})`);
  } catch (e) {
    console.log(`[${label}] 读取失败: ${e.message}`);
  }
}

console.log(`\n== 审计结论: ${totalProblems === 0 ? '✅ 全部账本健康' : '✗ ' + totalProblems + ' 个问题待处理'} ==`);
