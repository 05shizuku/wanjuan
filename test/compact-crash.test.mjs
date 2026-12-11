// test/compact-crash.test.mjs
// v0.9.0-m5.9（B-P2-3 第一批）：compact 混合态收敛——0000 与旧卷共存（归档中断形态）
// 重放状态与压缩前逐字段一致；M4.1 核心机制首次有回归钉。
//
// 投影排除轴声明（复审 R7-P3-2）：本测试投影不含 folded stub 的 content/cls/gen/bytes——
// 压缩前内存真实 ev 有这些轴、重放后快照 stub 没有（m5.2 既有边界；content 轴已由
// 第 6 轮 enrichFromRaw 提供 raw 回灌路径）。「一致」指投影字段一致，非内存逐字节等价。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readdirSync, mkdirSync, renameSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.mjs';
import { Ledger } from '../src/ledger.mjs';
import { BlocksManager } from '../src/blocks.mjs';
import { Compressor } from '../src/compress.mjs';

function fresh(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wj-cc-'));
  const store = new Store({ dir, ...overrides });
  const ledger = new Ledger({ store });
  const blocks = new BlocksManager({ store });
  const compressor = new Compressor({ ledger, blocks });
  return { dir, store, ledger, blocks, compressor, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

// 状态投影：消息（status/blockId + 快照三轴 + mutatedAt）/块（结构字段含 seqSpan）。
// evicted stub 无 tok/at/seq 属 m5.2 文档化取舍（evict 不带快照，裁决见 fold 快照草案「明确不做」），
// 投影按 status 置 null 显式化，不隐藏该差异。
function snapshotState(ledger) {
  return {
    messages: [...ledger.messages.entries()]
      .map(([id, m]) => ({
        id,
        status: m.status,
        blockId: m.blockId ?? null,
        tok: m.status === 'evicted' ? null : (m.ev.tok ?? null),
        at: m.status === 'evicted' ? null : (m.ev.at ?? null),
        seq: m.status === 'evicted' ? null : (m.ev.seq ?? null),
        mutatedAt: m.status === 'evicted' ? null : (m.ev.mutatedAt ?? null),
      }))
      .sort((a, b) => (a.id < b.id ? -1 : 1)),
    blocks: [...ledger.blocks.entries()]
      .map(([id, b]) => ({
        id,
        tier: b.tier,
        srcTok: b.srcTok,
        sumTok: b.sumTok,
        ids: b.ids ?? null,
        seqSpan: b.seqSpan ?? null,
        stubsTok: (b.stubs ?? []).map((s) => s.tok),
        promotedInto: b.promotedInto ?? null,
        children: b.children ?? null,
        atRange: b.atRange ?? null,
      }))
      .sort((a, b) => (a.id < b.id ? -1 : 1)),
  };
}

const stripSeqSpan = (st) => ({
  messages: st.messages,
  blocks: st.blocks.map(({ seqSpan, ...rest }) => rest),
});

function writeMinimalStream(dir, ledger) {
  // 人工构造「归档中断」混合态：0000 极简流已写、旧卷留待处理
  const events = ledger._compactionEvents();
  writeFileSync(join(dir, 'ledger.0000.jsonl'), events.map((e) => JSON.stringify(e) + '\n').join(''), 'utf8');
}

test('compact 混合态收敛：0000 与旧卷共存（归档中断形态）重放状态与压缩前一致（B-P2-3）', () => {
  const { dir, store, ledger, blocks, compressor, cleanup } = fresh();
  try {
    ledger.recordMsg({ id: 'm1', tok: 10, at: 1, seq: 1, content: 'a' });
    ledger.recordMsg({ id: 'm2', tok: 20, at: 2, seq: 2, content: 'b' });
    ledger.recordMsg({ id: 'm3', tok: 30, at: 3, seq: 3, content: 'c' });
    ledger.recordMsg({ id: 'm4', tok: 40, at: 4, seq: 4, content: 'd' });
    compressor.compress({ ids: ['m1', 'm2'], summary: 's', sumTok: 5 });
    ledger.recordMut({ id: 'm3', at: 10, bytes: 1, content: 'c2', tok: 35 });
    ledger.recordEvict({ ids: ['m4'], why: 'reconcile' });
    const before = snapshotState(ledger);

    writeMinimalStream(dir, ledger);
    assert.ok(existsSync(join(dir, 'ledger.0001.jsonl')), '前置：旧卷仍在（归档中断形态）');

    const l2 = new Ledger({ store }); // 重放：0000 + 0001 混合
    const after = snapshotState(l2);

    // R7-P2-1：seqSpan 轴显式钉住——压缩前 null → 重放后 spanByBlock 重算（良性方向：信息变多）
    const b1After = after.blocks.find((b) => b.id === 'b1');
    assert.deepEqual(b1After.seqSpan, [1, 2], 'seqSpan 重算值显式钉住（spanByBlock 成为唯一来源）');

    // 其余字段（剔除 seqSpan 轴）逐字段一致
    assert.deepEqual(stripSeqSpan(after), stripSeqSpan(before), '混合态重放收敛（投影字段一致）');

    // R7-P2-2：收敛 = 无砖化——双层 degraded 必须为空
    assert.deepEqual(l2.getDegraded(), [], 'ledger 层零降级');
    assert.deepEqual(store.getDegraded(), [], 'store 层零坏行');

    // 收敛后新写入正常（无砖化）
    l2.recordMsg({ id: 'm5', tok: 50, at: 5, seq: 5, content: 'e' });
    assert.ok(l2.getActiveMessages().some((m) => m.id === 'm5'), '收敛后追加正常');
    l2.assertInvariants();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('compact 混合态收敛：快照三轴跨归档中断存活（fold 快照与 B-P2-3 交叉）', () => {
  const { dir, store, ledger, blocks, compressor, cleanup } = fresh();
  try {
    ledger.recordMsg({ id: 'u1', tok: 120, at: 1732789200000, seq: 41, content: 'x' });
    compressor.compress({ ids: ['u1'], summary: 's' });
    writeMinimalStream(dir, ledger);
    // 旧卷未归档（中断形态）
    const l2 = new Ledger({ store });
    const stub = l2.messages.get('u1');
    assert.equal(stub.status, 'folded');
    assert.equal(stub.ev.tok, 120, '混合态重放后快照 tok 仍回填');
    assert.equal(stub.ev.seq, 41, '混合态重放后快照 seq 仍回填');
    assert.deepEqual(l2.getDegraded(), [], '零降级');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ===== v0.9.0-m5.11（B-P2-3 终章）：fork-kill 真实崩溃注入 =====

test('fork-kill：compact 归档中途真实进程死亡 → 重放收敛（B-P2-3 终章）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-cc-fork-'));
  const childPath = fileURLToPath(new URL('../tools/crash-child.mjs', import.meta.url));
  try {
    const child = fork(childPath, [dir, 'mid-archive'], { stdio: 'inherit' });
    const code = await new Promise((resolve) => child.on('exit', (code, signal) => resolve(code ?? signal)));
    assert.equal(code, 9, '子进程在归档中途退出（模拟真实崩溃）');
    assert.ok(existsSync(join(dir, 'ledger.0000.jsonl')), '0000 已写');
    assert.ok(existsSync(join(dir, 'archive')), '部分归档已发生（中断点成立）');

    const store = new Store({ dir });
    const ledger = new Ledger({ store });
    const pre = JSON.parse(readFileSync(join(dir, 'pre-state.json'), 'utf8'));

    // 重放状态 = 压缩前状态（子进程落盘的基准，逐字段）
    const after = [...ledger.messages.entries()]
      .map(([id, m]) => ({ id, status: m.status, tok: m.status === 'evicted' ? null : (m.ev.tok ?? null), at: m.status === 'evicted' ? null : (m.ev.at ?? null), seq: m.status === 'evicted' ? null : (m.ev.seq ?? null), mutatedAt: m.status === 'evicted' ? null : (m.ev.mutatedAt ?? null) }))
      .sort((a, b) => (a.id < b.id ? -1 : 1));
    assert.deepEqual(after, pre.messages, '真实崩溃后消息状态逐字段收敛（含快照三轴与 mut 值）');
    const afterBlocks = [...ledger.blocks.entries()].map(([id, b]) => ({ id, tier: b.tier, srcTok: b.srcTok, sumTok: b.sumTok, ids: b.ids ?? null })).sort((a, b) => (a.id < b.id ? -1 : 1));
    assert.deepEqual(afterBlocks, pre.blocks, '块结构收敛');
    assert.deepEqual(ledger.getDegraded(), [], '零降级');
    assert.deepEqual(store.getDegraded(), [], 'store 层零坏行');
    ledger.assertInvariants();
    // 收敛后新写入正常
    ledger.recordMsg({ id: 'm31', tok: 310, at: 31, seq: 31, content: 'post-crash' });
    assert.ok(ledger.getActiveMessages().some((m) => m.id === 'm31'), '崩溃恢复后追加正常');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('compact 部分归档中断：前 k 卷已归档、后续卷残留（排列 C，R7-P3-5）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-cc-'));
  const store = new Store({ dir, segBytes: 250 }); // 小段强制多卷
  const ledger = new Ledger({ store });
  const blocks = new BlocksManager({ store });
  const compressor = new Compressor({ ledger, blocks });
  try {
    for (let i = 1; i <= 8; i++) {
      ledger.recordMsg({ id: `m${i}`, tok: 10 * i, at: i, seq: i, content: `content-${i}-${i * i}` });
    }
    compressor.compress({ ids: ['m1', 'm2'], summary: 's', sumTok: 5 });
    const before = snapshotState(ledger);

    writeMinimalStream(dir, ledger);
    // 排列 C：归档前 k 个旧卷（保留最后一卷——fold 事件所在），模拟 rename 中断
    // v0.10.3 复审 W1：镜像 store.mjs（\d{4,} + 数值序）——混合位数下字典序会把 10000 排在 9999 前
    const oldVolumes = readdirSync(dir).filter((f) => /^ledger\.(\d{4,})\.jsonl$/.test(f) && f !== 'ledger.0000.jsonl')
      .sort((a, b) => Number(a.match(/^ledger\.(\d{4,})\.jsonl$/)[1]) - Number(b.match(/^ledger\.(\d{4,})\.jsonl$/)[1]));
    assert.ok(oldVolumes.length >= 2, `前置：多卷存在（实际 ${oldVolumes.length} 卷）`);
    const adir = join(dir, 'archive', 'partial-test');
    mkdirSync(adir, { recursive: true });
    for (const f of oldVolumes.slice(0, oldVolumes.length - 1)) renameSync(join(dir, f), join(adir, f));

    const l2 = new Ledger({ store }); // 重放：0000 + 残留卷（前 2 卷已归档）
    const after = snapshotState(l2);
    const b1After = after.blocks.find((b) => b.id === 'b1');
    assert.deepEqual(b1After.seqSpan, [1, 2], 'seqSpan 重算显式钉住');
    assert.deepEqual(stripSeqSpan(after), stripSeqSpan(before), '部分归档混合态收敛（投影字段一致）');
    assert.deepEqual(l2.getDegraded(), [], 'ledger 层零降级');
    assert.deepEqual(store.getDegraded(), [], 'store 层零坏行');
    l2.assertInvariants();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
