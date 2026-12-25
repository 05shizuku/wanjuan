#!/usr/bin/env node
// tools/repair-ghost-stubs.mjs — W42b 跨会话幽灵 stub 对账修复（v0.10.4 第 12 批）
// 修复对象：v0.6.34 前 range 字典序解析时代误物化的 folded stub（ids 比 raw 多、原文无源）。
// 修复动作：对「folded 且不在 raw 有效行」的幽灵写 evict(reconcile)（append-only 合法修正，
//          原 text 本就不存在，不丢任何真实数据）。raw 有坏行/缺失的账本跳过（无法判定）。
// 安全：只读重放识别 + 逐账本串行修复 + 每账本修复后重放验证；默认 dry-run，--fix 实际写入。
// 用法：node tools/repair-ghost-stubs.mjs <数据目录> [--fix]
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Ledger } from '../src/ledger.mjs';

const dir = process.argv[2];
const fix = process.argv.includes('--fix');
if (!dir || !existsSync(dir)) {
  console.error('用法: node tools/repair-ghost-stubs.mjs <wanjuan数据目录> [--fix]');
  process.exit(1);
}

const targets = [];
const sd = join(dir, 'sessions');
if (existsSync(sd)) {
  try { for (const e of readdirSync(sd, { withFileTypes: true })) { if (e.isDirectory()) targets.push({ label: e.name.replace('session-', '').slice(0, 8), path: join(sd, e.name) }); } } catch {}
}
if (existsSync(join(dir, 'ledger.0000.jsonl')) || existsSync(join(dir, 'ledger.0001.jsonl'))) targets.push({ label: 'root(收编)', path: dir });

console.log(`== 幽灵 stub 对账修复 == ${targets.length} 个账本 ==  模式: ${fix ? '实际修复(--fix)' : 'dry-run（加 --fix 写入）'} ==\n`);
let totalGhosts = 0, fixedLedgers = 0;

for (const t of targets) {
  let store, ledger;
  try {
    store = new Store({ dir: t.path, readOnly: !fix });
    ledger = new Ledger({ store });
  } catch (e) { console.log(`[${t.label}] 账本读取失败: ${e.message}`); continue; }
  let ledgerGhosts = 0;
  const details = [];
  for (const b of ledger.listBlocks()) {
    if (!Array.isArray(b.ids) || b.ids.length === 0) continue;
    try {
      const rawMsgs = ledger.blocks.readRaw(b.id, b.rawRef || undefined, { tolerant: true });
      if ((ledger.blocks.lastReadBadLines ?? 0) > 0) continue; // raw 有坏行无法判定，跳过
      const rawIds = new Set(rawMsgs.map((m) => m.id));
      const ghosts = b.ids.filter((id) => {
        const mm = ledger.messages.get(id);
        return !rawIds.has(id) && mm && mm.status === 'folded' && mm.blockId === b.id;
      });
      if (ghosts.length > 0) {
        ledgerGhosts += ghosts.length;
        details.push(`  块 ${b.id}: ids=${b.ids.length} raw=${rawMsgs.length}，幽灵 ${ghosts.length} 条`);
        if (fix) {
          ledger.recordEvict({ ids: ghosts, why: 'reconcile' });
        }
      }
    } catch { /* raw 缺失等跳过该块 */ }
  }
  if (ledgerGhosts > 0) {
    totalGhosts += ledgerGhosts;
    fixedLedgers += 1;
    console.log(`[${t.label}] ${fix ? '已修复' : '发现'} ${ledgerGhosts} 条幽灵 stub：`);
    for (const d of details) console.log(d);
    if (fix) {
      // 修复后重放验证
      const ledger2 = new Ledger({ store: new Store({ dir: t.path, readOnly: true }) });
      let residual = 0;
      for (const b of ledger2.listBlocks()) {
        if (!Array.isArray(b.ids) || b.ids.length === 0) continue;
        try {
          const rawMsgs = ledger2.blocks.readRaw(b.id, b.rawRef || undefined, { tolerant: true });
          if ((ledger2.blocks.lastReadBadLines ?? 0) > 0) continue;
          const rawIds = new Set(rawMsgs.map((m) => m.id));
          residual += b.ids.filter((id) => {
            const mm = ledger2.messages.get(id);
            return !rawIds.has(id) && mm && mm.status === 'folded';
          }).length;
        } catch {}
      }
      console.log(`  修复后重放验证: 残留幽灵 ${residual} 条 ${residual === 0 ? '✓' : '✗ 仍有残留'}`);
    }
  }
}

console.log(`\n== 结论: ${fix ? '修复' : '发现'} ${totalGhosts} 条幽灵 stub（${fixedLedgers} 个账本）${fix ? '' : '——加 --fix 实际写入'} ==`);
