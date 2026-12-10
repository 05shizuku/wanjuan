// test/compress.failure.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Ledger, InvariantError } from '../src/ledger.mjs';
import { BlocksManager } from '../src/blocks.mjs';
import { Compressor } from '../src/compress.mjs';
import { Restorer } from '../src/restore.mjs';

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'wj-comp-f-'));
  const store = new Store({ dir });
  const ledger = new Ledger({ store });
  const blocks = new BlocksManager({ store });
  const compressor = new Compressor({ ledger, blocks });
  const restorer = new Restorer({ ledger, blocks });
  return { dir, store, ledger, blocks, compressor, restorer, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('compress：区间越界报错', () => {
  const { ledger, compressor, cleanup } = fresh();
  try {
    ledger.recordMsg({ id: 'm1', tok: 10 });
    assert.throws(
      () => compressor.compress({ range: ['m0', 'm1'], summary: 'sum' }),
      (e) => e instanceof InvariantError && e.invariant === '归属唯一'
    );
  } finally { cleanup(); }
});

// ===== v0.9.0-m5.15（真机 nudge 边界）：非活跃端点的可行动提示 =====

test('compress：已折叠候选 → 可行动提示带块号（R14 nudge 过期候选边界）', () => {
  const { ledger, compressor, cleanup } = fresh();
  try {
    ledger.recordMsg({ id: 'u1', tok: 10, at: 1, content: 'a' });
    ledger.recordMsg({ id: 'u2', tok: 10, at: 2, content: 'b' });
    compressor.compress({ ids: ['u1', 'u2'], summary: 's' });
    assert.throws(
      () => compressor.compress({ range: ['u1', 'u2'], summary: 'again' }),
      (e) => /已被折叠/.test(e.message) && /b1/.test(e.message),
      '已折叠候选指明块号（无需重复折叠）'
    );
  } finally { cleanup(); }
});

test('compress：已驱逐候选 → 无需操作提示', () => {
  const { ledger, compressor, cleanup } = fresh();
  try {
    ledger.recordMsg({ id: 'u1', tok: 10, at: 1, content: 'a' });
    ledger.recordMsg({ id: 'u2', tok: 10, at: 2, content: 'b' });
    ledger.recordEvict({ ids: ['u1', 'u2'], why: 'reconcile' });
    assert.throws(
      () => compressor.compress({ range: ['u1', 'u2'], summary: 'x' }),
      (e) => /已被驱逐/.test(e.message),
      '已驱逐候选提示无需操作'
    );
  } finally { cleanup(); }
});

test('compress：完全未知的候选 → 跨会话/过期提示（R14）', () => {
  const { compressor, cleanup } = fresh();
  try {
    assert.throws(
      () => compressor.compress({ range: ['ghost1', 'ghost2'], summary: 'x' }),
      (e) => /其他会话|已过期/.test(e.message),
      '未知来源给可行动指引'
    );
  } finally { cleanup(); }
});

test('compress：跨越已折叠消息报错', () => {
  const { ledger, compressor, cleanup } = fresh();
  try {
    ledger.recordMsg({ id: 'm1', tok: 10 });
    ledger.recordMsg({ id: 'm2', tok: 10 });
    ledger.recordMsg({ id: 'm3', tok: 10 });
    compressor.compress({ range: ['m1', 'm1'], summary: 's1' });
    assert.throws(
      () => compressor.compress({ range: ['m1', 'm3'], summary: 's2' }),
      (e) => e.invariant === '参数完备' && /已被折叠（块 b1）/.test(e.message) // v0.9.0-m5.15：可行动提示指明块号（原裸「归属唯一」）
    );
  } finally { cleanup(); }
});

test('restore.decompress：块不存在时报错', () => {
  const { restorer, cleanup } = fresh();
  try {
    // v0.7.7 P2-1(D)：b-none 走白名单拒绝；不存在块用合法格式 b999
    assert.throws(() => restorer.decompress('b-none'), /b<数字>/, '非法格式应被白名单拦截');
    assert.throws(() => restorer.decompress('../etc/passwd'), /b<数字>/, '路径穿越应被白名单拦截');
    assert.throws(() => restorer.decompress('b999'), /不存在/);
  } finally { cleanup(); }
});

// ===== v0.10.2 复审 R11（片D P1-1）：context 递归字符串守卫 =====

test('restore context 递归：子块幂等提示字符串不再 spread 污染消息流（R11 片D P1-1）', () => {
  const { ledger, compressor, restorer, cleanup } = fresh();
  try {
    ledger.recordMsg({ id: 'm1', tok: 10, content: 'a' });
    ledger.recordMsg({ id: 'm2', tok: 10, content: 'b' });
    compressor.compress({ ids: ['m1'], summary: '块1' }); // b1
    compressor.compress({ ids: ['m2'], summary: '块2' }); // b2
    ledger.recordPromote({ parent: 'b3', children: ['b1', 'b2'], srcTok: 20, sumTok: 5, tier: 2 });
    ledger.recordPromote({ parent: 'b1', children: ['b2'], srcTok: 10, sumTok: 3, tier: 2 }); // b1 成为父块
    ledger.recordUnfold({ block: 'b2', why: 'repair' }); // b1 的 children 全 gone
    // 旧代码：decompress('b3') → decompress('b1') 返回幂等提示字符串 → spread 单字符直达模型
    const out = restorer.decompress('b3', 'context');
    assert.ok(Array.isArray(out), '返回数组');
    assert.ok(out.every((m) => m && typeof m === 'object'), '不含字符串垃圾');
  } finally { cleanup(); }
});

test('restore.decompress：孤儿块（meta 有但 raw 无）报错', () => {
  const { ledger, compressor, restorer, blocks, cleanup } = fresh();
  try {
    ledger.recordMsg({ id: 'm1', tok: 10 });
    compressor.compress({ range: ['m1', 'm1'], summary: 's1' });
    blocks.deleteRaw('b1');
    assert.throws(() => restorer.decompress('b1'), /原文缺失/);
  } finally { cleanup(); }
});

test('失败原子性：写账本失败时清理 raw', () => {
  const { dir, ledger, blocks, compressor, cleanup } = fresh();
  try {
    ledger.recordMsg({ id: 'm1', tok: 10 });
    ledger.setPendingCompress('b-other');
    assert.throws(
      () => compressor.compress({ range: ['m1', 'm1'], summary: 's1' }),
      (e) => e.invariant === '并发唯一'
    );
    assert.equal(existsSync(join(dir, 'block.b1.raw.jsonl')), false);
    assert.equal(existsSync(join(dir, 'block.b1.json')), false);
  } finally { cleanup(); }
});

// ===== v0.9.0-m5.17（外部复审）=====

test('同号 pending 也拦截：撞号不再绕过守卫（外部复审①回归钉）', () => {
  const { dir, ledger, compressor, cleanup } = fresh();
  try {
    ledger.recordMsg({ id: 'm1', tok: 10 });
    // 模拟「catch 删块文件后 max 回落 → 新块号与遗留 pending 撞号」——
    // 旧代码 pending==='b1' 且新 blockId==='b1'，!== 为 false 绕过守卫
    ledger.setPendingCompress('b1');
    assert.throws(
      () => compressor.compress({ range: ['m1', 'm1'], summary: 's1' }),
      (e) => e.invariant === '并发唯一' && /b1/.test(e.message),
      '存在性守卫：pending 非空一律 loud，同号也不例外'
    );
    assert.equal(existsSync(join(dir, 'block.b1.raw.jsonl')), false, '写文件前拦截，无残留');
  } finally { cleanup(); }
});

test('recordFold 半途失败·append 前：删文件（外部复审②形态 A）', () => {
  const { dir, ledger, compressor, cleanup } = fresh();
  try {
    ledger.recordMsg({ id: 'm1', tok: 10, content: 'a' });
    const orig = ledger.recordFold.bind(ledger);
    ledger.recordFold = () => { throw new Error('校验炸了（append 前）'); };
    assert.throws(() => compressor.compress({ ids: ['m1'], summary: 's' }), /校验炸了/);
    assert.equal(existsSync(join(dir, 'block.b1.raw.jsonl')), false, 'fold 未入账 → raw 删除');
    assert.equal(existsSync(join(dir, 'block.b1.json')), false, 'meta 删除');
    assert.equal(ledger.pendingCompress, null, 'finally 清账');
    assert.equal(ledger.blocks.size, 0, '账本无半途块');
    ledger.recordFold = orig;
  } finally { cleanup(); }
});

test('recordFold 半途失败·append 后：保文件不伤 fold 可达性（外部复审②形态 B）', () => {
  const { dir, ledger, compressor, cleanup } = fresh();
  try {
    ledger.recordMsg({ id: 'm1', tok: 10, content: 'a' });
    const orig = ledger.recordFold.bind(ledger);
    ledger.recordFold = (ev) => { orig(ev); throw new Error('append 后炸了'); };
    assert.throws(() => compressor.compress({ ids: ['m1'], summary: 's' }), /append 后炸了/);
    // fold 已入账 → 保留文件（fold 指向的块必须可达），降级登记
    assert.equal(existsSync(join(dir, 'block.b1.raw.jsonl')), true, 'raw 保留（fold 可达）');
    assert.equal(existsSync(join(dir, 'block.b1.json')), true, 'meta 保留');
    assert.ok(ledger.getDegraded().some((d) => String(d).includes('compress-fold-kept')), '降级登记');
    assert.equal(ledger.pendingCompress, null, 'finally 清账');
    assert.equal(ledger.blocks.has('b1'), true, 'fold 在账（一致态，非悬挂）');
    ledger.recordFold = orig;
  } finally { cleanup(); }
});

// v0.9.0-m5.6（复审 B-P1-4）守护：pendingCompress 生命周期——失败后自动清账，后续折叠不被卡死
test('pendingCompress 生命周期：失败后清账，后续折叠可用', () => {
  const { ledger, compressor, cleanup } = fresh();
  try {
    ledger.recordMsg({ id: 'm1', tok: 10 });
    const b1 = compressor.compress({ range: ['m1', 'm1'], summary: 's1' });
    assert.equal(ledger.pendingCompress, null, '成功折叠后 pending 应清空');
    ledger.recordMsg({ id: 'm2', tok: 10 });
    assert.throws(() => compressor.compress({ range: ['mX', 'm2'], summary: 's2' }));
    assert.equal(ledger.pendingCompress, null, '失败路径后 pending 必须清账（旧死机制会永久卡死）');
    const b2 = compressor.compress({ range: ['m2', 'm2'], summary: 's2' });
    assert.equal(b2, 'b2', '失败后后续折叠正常可用');
  } finally { cleanup(); }
});

// v0.10.1（第 15 轮设计裁决，用户决策）：decompress(context) 是档案只读调阅——
// 不 unfold、块保留。旧语义（调阅即消费：删块记录 → 指纹探针驱逐 → raw 沦为孤儿归档）
// 让一次调阅永久销毁一份档案，与 DESIGN 目标 4「按块可 search、可 decompress」冲突
test('decompress(context)：档案只读——不 unfold、块保留、可反复调阅', () => {
  const { ledger, compressor, restorer, cleanup } = fresh();
  try {
    ledger.recordMsg({ id: 'm1', tok: 10, content: 'x' });
    const b1 = compressor.compress({ range: ['m1', 'm1'], summary: 's1' });
    assert.equal(ledger.messages.get('m1').status, 'folded');

    const first = restorer.decompress(b1, 'context');
    const second = restorer.decompress(b1, 'context');

    assert.equal(ledger.messages.get('m1').status, 'folded', '消息保持 folded（账本不被调阅扰动）');
    assert.equal(ledger.getBlock(b1)?.id, b1, '块记录保留（可再搜、再取）');
    assert.equal(first.length, 1, '原文照常返回');
    assert.deepEqual(second, first, '二次调阅结果一致（不再「块不存在于账本中」）');
    // 显式恢复活跃消息仍走 recordUnfold（wj_unfold 路径）
    ledger.recordUnfold({ block: b1, why: 'repair' });
    assert.equal(ledger.messages.get('m1').status, 'active', 'wj_unfold 语义不变');
    assert.equal(ledger.getBlock(b1), undefined, 'wj_unfold 语义不变（删块记录）');
  } finally { cleanup(); }
});