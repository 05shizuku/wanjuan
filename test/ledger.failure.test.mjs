// test/ledger.failure.test.mjs
// 原则：每个失败 loud + isolated。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Ledger, InvariantError } from '../src/ledger.mjs';

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'wj-ledger-f-'));
  const store = new Store({ dir });
  return { dir, store, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('unfold：why 非法报错', () => {
  const { store, cleanup } = fresh();
  try {
    const l = new Ledger({ store });
    assert.throws(
      () => l.recordUnfold({ block: 'b1', why: 'bogus' }),
      (e) => e instanceof InvariantError && e.invariant === '原文可达'
    );
  } finally { cleanup(); }
});

test('evict 不存在消息：不抛错，幂等', () => {
  const { store, cleanup } = fresh();
  try {
    const l = new Ledger({ store });
    assert.doesNotThrow(() => l.recordEvict({ ids: ['nope'], why: 'reconcile' }));
  } finally { cleanup(); }
});

test('失败不传染：InvariantError 后其他操作正常', () => {
  const { store, cleanup } = fresh();
  try {
    const l = new Ledger({ store });
    l.recordMsg({ id: 'm1', tok: 10 });
    try {
      l.recordFold({ block: 'b1', range: ['m1', 'm1'], srcTok: 10, sumTok: 3, tier: 1 });
    } catch (e) {
      assert.ok(e instanceof InvariantError);
    }
    l.recordFold({ block: 'b1', range: ['m1', 'm1'], srcTok: 10, sumTok: 3, tier: 1, rawRef: 'r1' });
    assert.equal(l.messages.get('m1').status, 'folded');
  } finally { cleanup(); }
});

test('重复 recordMsg：幂等，不改变已有 tok', () => {
  const { store, cleanup } = fresh();
  try {
    const l = new Ledger({ store });
    l.recordMsg({ id: 'm1', tok: 10 });
    l.recordMsg({ id: 'm1', tok: 999 });
    assert.equal(l.messages.get('m1').ev.tok, 10);
  } finally { cleanup(); }
});

test('pendingCompress 指向不存在的块：assertInvariants 不抛错但记 degrade', () => {
  const { store, cleanup } = fresh();
  try {
    const l = new Ledger({ store });
    l.recordMsg({ id: 'm1', tok: 10 });
    l.setPendingCompress('b-future');
    assert.doesNotThrow(() => l.assertInvariants());
    assert.ok(l.getDegraded().includes('pending-without-block'));
  } finally { cleanup(); }
});

test('recordPromote：单子块正常晋升', () => {
  const { store, cleanup } = fresh();
  try {
    const l = new Ledger({ store });
    l.recordMsg({ id: 'm1', tok: 10 });
    l.recordFold({ block: 'b1', range: ['m1', 'm1'], srcTok: 10, sumTok: 2, tier: 1, rawRef: 'r1' });
    l.recordPromote({ parent: 'b2', children: ['b1'], srcTok: 2, sumTok: 1, tier: 2 });
    assert.deepEqual(l.blocks.get('b2').children, ['b1']);
  } finally { cleanup(); }
});

// ===== v0.9.0-m5.6 第一轮复审修复回归 =====

test('unfold 虚拟父块：append 前拦截，坏事件不再落盘（B-P1-2）', () => {
  const { store, cleanup } = fresh();
  try {
    const l = new Ledger({ store });
    l.recordMsg({ id: 'm1', tok: 10 });
    l.recordFold({ block: 'b1', range: ['m1', 'm1'], srcTok: 10, sumTok: 2, tier: 1, rawRef: 'r1' });
    l.recordPromote({ parent: 'b2', children: ['b1'], srcTok: 2, sumTok: 1, tier: 2 });
    assert.throws(
      () => l.recordUnfold({ block: 'b2', why: 'repair' }),
      (e) => e.invariant === '原文可达' && /虚拟父块/.test(e.message)
    );
    // 事件未落盘：重放零 degraded（旧实现 append 后 _apply 抛错 → 账本永久带病）
    const l2 = new Ledger({ store });
    assert.equal(l2.getDegraded().length, 0, '重放无 degraded');
  } finally { cleanup(); }
});

test('recordEvict：ids 形状非法 append 前拦截（B-P2-1）', () => {
  const { store, cleanup } = fresh();
  try {
    const l = new Ledger({ store });
    assert.throws(() => l.recordEvict({ ids: 'x', why: 'reconcile' }), (e) => e.invariant === '归属唯一');
    assert.throws(() => l.recordEvict({ ids: [], why: 'reconcile' }), (e) => e.invariant === '归属唯一');
    assert.throws(() => l.recordEvict({ ids: [1, 2], why: 'reconcile' }), (e) => e.invariant === '归属唯一');
  } finally { cleanup(); }
});

test('recordMut：对 folded 消息拒绝突变（B-P2-7）', () => {
  const { store, cleanup } = fresh();
  try {
    const l = new Ledger({ store });
    l.recordMsg({ id: 'm1', tok: 10 });
    l.recordFold({ block: 'b1', ids: ['m1'], srcTok: 10, sumTok: 2, tier: 1, rawRef: 'r1' });
    assert.throws(
      () => l.recordMut({ id: 'm1', at: 1, bytes: 5, content: 'x' }),
      (e) => e.invariant === '归属唯一' && /非 active/.test(e.message)
    );
  } finally { cleanup(); }
});

test('orphan-mut：目标不存在的突变重放可见（v0.9.0-m5.9，模型自适应待办兑现）', () => {
  const { store, cleanup } = fresh();
  try {
    store.append({ k: 'mut', id: 'ghost', at: 1 });
    const l = new Ledger({ store });
    assert.ok(l.getDegraded().includes('orphan-mut'), '孤儿突变记 degrade（不再静默）');
    assert.equal(l.messages.has('ghost'), false, '不物化幽灵消息');
  } finally { cleanup(); }
});

// ===== v0.10.2 复审回归钉（修复 #3 range 校验 + #1 NaN 防御） =====

test('recordFold：畸形 range 前置拦截（复审 #3，InvariantError 语义自洽，坏事件不落盘）', () => {
  const { store, cleanup } = fresh();
  try {
    const l = new Ledger({ store });
    for (const bad of [null, undefined, 'x', ['m1'], ['m1', 'm2', 'm3'], [1, 2], {}]) {
      assert.throws(
        () => l.recordFold({ block: 'bx', range: bad, srcTok: 1, sumTok: 1, tier: 1, rawRef: 'r' }),
        (e) => e instanceof InvariantError && e.invariant === '参数完备',
        `range=${JSON.stringify(bad) ?? String(bad)} 应抛参数完备`
      );
    }
    // 校验在 append 前：账本零坏事件
    assert.equal(store.replay().events.length, 0);
  } finally { cleanup(); }
});

test('assertInvariants：旧卷 fold 缺 srcTok 时 totalTok 有限（复审 #1/#7 NaN 防御）', () => {
  const { store, cleanup } = fresh();
  try {
    // 模拟旧版本/手写账本：fold 事件无 srcTok 轴
    store.append({ k: 'msg', id: 'm1', at: 1, tok: 10 });
    store.append({ k: 'fold', block: 'b1', range: ['m1', 'm1'], tier: 1, rawRef: 'r1' });
    const l = new Ledger({ store });
    const inv = l.assertInvariants();
    assert.ok(Number.isFinite(inv.totalTok), `totalTok 应有限，实际 ${inv.totalTok}`);
    assert.equal(inv.totalTok, 0, '缺失 srcTok 按 0 计（leafTok=0 + activeTok=0）');
  } finally { cleanup(); }
});