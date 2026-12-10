// src/report.mjs
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

function pct(x) { return (x * 100).toFixed(2) + '%'; }
function tok(n) { return n >= 1_000_000 ? (n / 1_000_000).toFixed(2) + 'M' : n >= 1000 ? (n / 1000).toFixed(1) + 'K' : String(n); }

export function buildReport({ dir, rootDir, ledger, diagnoser }) {
  const summary = diagnoser.summarize();
  const active = ledger ? ledger.getActiveMessages() : [];
  const blocks = ledger ? ledger.listBlocks() : [];
  const leaves = ledger ? ledger.getLeafBlocks() : [];
  // 复审 R11（片D P3-4）：与块级 isFinite 硬化同款升级——活跃消息 tok=NaN 不再「共 NaN tok」
  const activeTok = active.reduce((s, m) => s + (Number.isFinite(m.tok) ? m.tok : 0), 0);
  // v0.10.2 复审：块级 srcTok/sumTok 缺失（旧卷/手写账本 fold 事件无该轴）防 NaN——
  // 与 ledger.assertInvariants 同款防御，杜绝「叶子块 srcTok=NaN tok」月报残面；
  // 复审 R2 硬化：Number.isFinite 连 NaN/字符串一并拦截（?? 0 只防 undefined/null）
  const leafSrcTok = leaves.reduce((s, b) => s + (Number.isFinite(b.srcTok) ? b.srcTok : 0), 0);
  const leafSumTok = leaves.reduce((s, b) => s + (Number.isFinite(b.sumTok) ? b.sumTok : 0), 0);
  const tiers = { 1: 0, 2: 0, 3: 0 };
  for (const b of blocks) tiers[b.tier] = (tiers[b.tier] ?? 0) + 1;

  const lines = [];
  lines.push('== 万卷月报 ==');
  // v0.8.0 根锁：常驻锁状态行（复审建议项；周度哨兵观察点⑤）
  try {
    // R13-P3-1：锁在数据根（rootDir），非会话目录——非 owner 会话此前恒报「根锁：无」
    const lk = JSON.parse(readFileSync(join(rootDir ?? dir, 'wanjuan.lock'), 'utf8'));
    // 复审 R11（bbf4e520 P3-2）：字段校验——JSON 合法但缺 pid/at 的锁文件不再伪装成
    // 正常锁状态（pid=undefined/29 万分钟假时间戳），与 lock.mjs:195 pid 校验对称
    if (!lk || !Number.isFinite(lk.pid) || lk.pid <= 0) {
      lines.push(`根锁：存在但字段异常（疑似损坏）：${JSON.stringify(lk).slice(0, 80)}`);
    } else {
      const ageMin = Number.isFinite(lk.at) ? Math.round((Date.now() - lk.at) / 60000) : null;
      lines.push(`根锁：pid=${lk.pid}（${ageMin === null ? '获取时间未知' : `${ageMin} 分钟前获取`}，第二实例将只读）`);
    }
  } catch (e) {
    // v0.9.0-m5.6（复审 C-P2-3）：区分「无锁文件」与「锁文件损坏/半截」——后者报「无实例持锁」误导排查
    lines.push(e?.code === 'ENOENT' ? '根锁：无（无实例持锁）' : `根锁：存在但不可读（疑似半截/损坏）：${e.message}`);
  }
  lines.push('');
  lines.push(`请求总数：${summary.total}`);
  lines.push(`总命中率：${pct(summary.hitRate)}`);
  lines.push(`⭐ 万卷核心命中率：${pct(summary.coreHitRate)} （已剥离宿主/上游/环境责任）`);
  lines.push('');
  lines.push('异常 miss 责任归属：');
  lines.push(`  宿主违约 (Host)：${tok(summary.byOwner.host)} tokens`);
  lines.push(`  上游盲区 (Upstream)：${tok(summary.byOwner.upstream)} tokens`);
  lines.push(`  环境/重启中止 (Environment)：${tok(summary.byOwner.environment ?? 0)} tokens`);
  lines.push(`  万卷自身 (Wanjuan)：${tok(summary.byOwner.wanjuan)} tokens`);
  lines.push(`  未归因 (Unattributed)：${tok(summary.byOwner.unattributed)} tokens`);
  lines.push('');
  lines.push(`活跃消息：${active.length} 条，共 ${tok(activeTok)} tok`);
  lines.push(`块总数：${blocks.length}（tier-1=${tiers[1]} tier-2=${tiers[2]} tier-3=${tiers[3]}）`);
  lines.push(`叶子块：${leaves.length}，srcTok=${tok(leafSrcTok)}，sumTok=${tok(leafSumTok)}`);
  // v0.9.0-m5.9（复审 F3/R6-P2-1 范式）：账本降级信号入报——orphan-mut / stub-snapshot-skipped
  // 等不再只活在内存（compactNow 会清，月报是持久可见窗口）。
  // 复审 R7-P3-3：malformed-event 类 kind 带动态后缀去重失效，千级坏行可达数十万字符——截断展示
  try {
    const dg = ledger?.getDegraded?.() ?? [];
    if (dg.length > 0) {
      const head = dg.slice(0, 5).join('、');
      const more = dg.length > 5 ? `……等共 ${dg.length} 条` : '';
      lines.push(`账本降级信号：${head}${more}`);
    }
  } catch {
    lines.push('账本降级信号：不可读'); // 吞错不得静默缺行（观测闭环目的）
  }
  // v0.6.25：说明残留块文件的性质（原文可达兜底，非垃圾）
  if (blocks.length > leaves.length) lines.push(`（另有 ${blocks.length - leaves.length} 个历史块元数据留存磁盘，原文归档可 wj_search/wj_decompress 取回，不计入活跃统计）`);
  // v0.8.5 P2-5：孤儿档案计数（账本无此块的 raw/meta——折叠中断残留，reconcile 时回收）
  let orphanFiles = 0;
  try {
    for (const f of readdirSync(dir)) {
      const m = f.match(/^block\.(b\d+)\.(raw\.jsonl|json)$/);
      if (m && ledger && !ledger.getBlock(m[1])) orphanFiles += 1;
    }
  } catch {}
  if (orphanFiles > 0) lines.push(`孤儿档案：${orphanFiles} 个（下次 wj_reconcile 自动移入 archive/orphan-*/，原文仍可读）`);
  // v0.6.21：折叠节省估算（观察期核心数据）——原文本应发送的 token 减去摘要实际占用
  if (leafSrcTok > 0) {
    const saved = Math.max(0, leafSrcTok - leafSumTok);
    const pctTxt = `压缩率 ${((saved / leafSrcTok) * 100).toFixed(1)}%`;
    lines.push(`折叠节省：≈${tok(saved)} tok（${tok(leafSrcTok)} → ${tok(leafSumTok)}，${pctTxt}）`);
  }
  return lines.join('\n');
}

// 补回被误删的函数
export function reportFromDisk({ dir }) {
  const reqPath = join(dir, 'requests.jsonl');
  if (!existsSync(reqPath)) return '== 万卷月报 ==\n\n无请求记录。';
  const text = readFileSync(reqPath, 'utf8');
  const out = [];
  let bad = 0;
  // v0.9.0-m5.6（复审 C-P2-2）：坏行语义对齐 diagnose.readAll——逐行跳过 + 计数，
  // 不再一条坏行炸整份报告（轮转边界行最易坏）
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    // 复审 R10（片D1 P3）：对象类型守卫对齐 readAll R10 硬化——标量/数组行不再计入总数
    try {
      const o = JSON.parse(line);
      if (o && typeof o === 'object' && !Array.isArray(o)) out.push(o);
      else bad++;
    } catch { bad++; }
  }
  const badNote = bad > 0 ? `\n（跳过坏行 ${bad} 条）` : '';
  return '== 万卷月报（仅请求侧）==\n请求总数：' + out.length + badNote;
}