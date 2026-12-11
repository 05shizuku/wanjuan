// test/regression-w2.test.mjs
// v0.10.3 第 4 轮修复回归钉（子代理 B2 报告采纳项）：
//   W9：_compactionEvents 从内存重建 stubs/atRange（旧格式 fold 压缩后不再三无）
//   W10：recordPromote 环防护 + assertInvariants promote 环检测
//   W11：双栖块 decompress 并入自身原文
//   W14：estimate 请求形状防御
//   W16：recordMsg seq 钳制
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Ledger, InvariantError } from '../src/ledger.mjs';
import { BlocksManager } from '../src/blocks.mjs';
import { Compressor } from '../src/compress.mjs';
import { Restorer } from '../src/restore.mjs';
import { Estimator } from '../src/estimate.mjs';

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'wj-w2-'));
  const store = new Store({ dir });
  const ledger = new Ledger({ store });
  const blocks = new BlocksManager({ store });
  const compressor = new Compressor({ ledger, blocks });
  const restorer = new Restorer({ ledger, blocks });
  return { dir, store, ledger, blocks, compressor, restorer, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('W9：旧格式 fold（无 stubs）压缩后 stub 三轴从内存重建', () => {
  const { store, ledger, cleanup } = fresh();
  try {
    ledger.recordMsg({ id: 'm1', at: 111, tok: 7, seq: 3, content: 'a' });
    // 直调 recordFold 不传 stubs/atRange——模拟 m5.8 之前落盘的旧格式 fold
    ledger.recordFold({ block: 'b1', ids: ['m1'], range: ['m1', 'm1'], srcTok: 7, sumTok: 1, tier: 1, rawRef: 'block.b1.raw.jsonl' });
    const events = ledger._compactionEvents();
    const foldEv = events.find((e) => e.k === 'fold');
    assert.ok(Array.isArray(foldEv.stubs), '压缩流带内存重建 stubs');
    assert.equal(foldEv.stubs[0].tok, 7, 'stub tok 重建');
    assert.equal(foldEv.stubs[0].at, 111, 'stub at 重建');
    assert.equal(foldEv.stubs[0].seq, 3, 'stub seq 重建');
    assert.deepEqual(foldEv.atRange, [111, 111], 'atRange 从内存 at 并集回填');
    // 重放等价性：compact 后 stub 不再三无（m5.8 根修⑥不回退）
    store.compact(events);
    const ledger2 = new Ledger({ store });
    const m1 = ledger2.messages.get('m1');
    assert.equal(m1.status, 'folded');
    assert.equal(m1.ev.tok, 7, '重放 stub tok 保持');
    assert.equal(m1.ev.at, 111, '重放 stub at 保持');
    assert.equal(m1.ev.seq, 3, '重放 stub seq 保持');
  } finally { cleanup(); }
});

test('W9：新格式 fold（带 stubs）与内存重建合并等价——事件内容不变', () => {
  const { ledger, compressor, cleanup } = fresh();
  try {
    ledger.recordMsg({ id: 'm1', at: 10, tok: 5, seq: 1, content: 'a' });
    compressor.compress({ ids: ['m1'], summary: 's', sumTok: 1 }); // compress 携带 stubs
    const events = ledger._compactionEvents();
    const foldEv = events.find((e) => e.k === 'fold');
    assert.equal(foldEv.stubs.length, 1, '成员数不变');
    assert.equal(foldEv.stubs[0].tok, 5, 'tok 值一致');
  } finally { cleanup(); }
});

test('W10：recordPromote 自环拒绝', () => {
  const { ledger, compressor, cleanup } = fresh();
  try {
    ledger.recordMsg({ id: 'm1', tok: 5, content: 'a' });
    compressor.compress({ ids: ['m1'], summary: 'b1', sumTok: 1 });
    assert.throws(
      () => ledger.recordPromote({ parent: 'b1', children: ['b1'] }),
      (e) => e instanceof InvariantError && /children 含自身/.test(e.message),
      '自环（children 含 parent）拒绝'
    );
    assert.throws(
      () => ledger.recordPromote({ parent: undefined, children: ['b1'] }),
      (e) => e instanceof InvariantError && /parent 非法/.test(e.message),
      'parent 类型校验（undefined 直通曾落幽灵父块）'
    );
  } finally { cleanup(); }
});

test('W10：两步 A→B、B→A promote 环被祖先链检查拒绝', () => {
  const { ledger, compressor, cleanup } = fresh();
  try {
    ledger.recordMsg({ id: 'm1', tok: 5, content: 'a' });
    ledger.recordMsg({ id: 'm2', tok: 5, content: 'b' });
    compressor.compress({ ids: ['m1'], summary: 'b1', sumTok: 1 });
    compressor.compress({ ids: ['m2'], summary: 'b2', sumTok: 1 });
    ledger.recordPromote({ parent: 'b3', children: ['b1'], srcTok: 5, sumTok: 1, tier: 2 }); // b1→b3
    // b2 → b3 已合法；再让 b3 成为 b2 的子块 = b3 的祖先链……b3 无 promotedInto。
    // 构造 b2 为父、b3 为子：b3 的祖先链无 b2，合法；随后再 promote({parent:'b3', children:['b2']})
    // 会因 b2 的 promotedInto=b3 命中 parent='b3' 被拒（祖先链环）
    ledger.recordPromote({ parent: 'b2', children: ['b3'], srcTok: 5, sumTok: 1, tier: 3 });
    assert.throws(
      () => ledger.recordPromote({ parent: 'b3', children: ['b2'] }),
      (e) => e instanceof InvariantError && /祖先链已含/.test(e.message),
      '祖先链环（b2→b3 后再 b3→b2）拒绝'
    );
  } finally { cleanup(); }
});

test('W10：assertInvariants 检测手写账本的 promote 环', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-w2-ring-'));
  try {
    // 三行 promote 构造 promotedInto 双向环：首两行各建虚拟父（children 引用不落
    // promotedInto——目标块尚不存在），第三行重放时 b2 已存在 → b2.promotedInto=b1，
    // 与第二行的 b1.promotedInto=b2 构成真环
    writeFileSync(join(dir, 'ledger.0000.jsonl'),
      JSON.stringify({ k: 'msg', id: 'm1', at: 1, bytes: 1, tok: 1, cls: 'text', gen: 0 }) + '\n'
      + JSON.stringify({ k: 'promote', parent: 'b1', children: ['b2'] }) + '\n'
      + JSON.stringify({ k: 'promote', parent: 'b2', children: ['b1'] }) + '\n'
      + JSON.stringify({ k: 'promote', parent: 'b1', children: ['b2'] }) + '\n', 'utf8');
    const ledger = new Ledger({ store: new Store({ dir }) });
    assert.throws(() => ledger.assertInvariants(), /promote 层级含环/, '重放后不变式断言报环');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('W11：双栖块 decompress context 并入自身原文', () => {
  const { ledger, compressor, restorer, cleanup } = fresh();
  try {
    ledger.recordMsg({ id: 'm1', tok: 5, seq: 1, content: 'alpha' });
    ledger.recordMsg({ id: 'm2', tok: 5, seq: 2, content: 'beta' });
    compressor.compress({ ids: ['m1'], summary: 'b1', sumTok: 1 });
    compressor.compress({ ids: ['m2'], summary: 'b2', sumTok: 1 });
    ledger.recordPromote({ parent: 'b1', children: ['b2'], srcTok: 10, sumTok: 2, tier: 2 }); // b1 双栖
    const out = restorer.decompress('b1', 'context');
    assert.ok(Array.isArray(out), '返回数组');
    const ids = out.map((m) => m.id);
    assert.ok(ids.includes('m1'), '自身原文并入（旧语义永远不可达）');
    assert.ok(ids.includes('m2'), '子块原文保留');
    // file 模式同款：返回 [子块路径, 自身路径]
    const paths = restorer.decompress('b1', 'file');
    assert.equal(paths.length, 2, 'file 模式双栖块返回子块路径 + 自身路径');
  } finally { cleanup(); }
});

test('W14：estimate 请求形状防御（零值 + degrade 可见化，结构字段与正常分支一致）', () => {
  const est = new Estimator({});
  const r1 = est.estimate({ messages: 'abc' }, { provider: 'p', model: 'm' });
  assert.equal(r1.estRaw, 0, '字符串 messages 不再迭代字符');
  assert.equal(r1.estFinal, 0);
  const r2 = est.estimate(null, { provider: 'p', model: 'm' });
  assert.equal(r2.estFinal, 0, 'null request 不再裸 TypeError');
  assert.ok(est.getDegraded().includes('bad-request-shape'), 'degrade 可见化');
  // 审核采纳（字段集防漂移）：防御分支与「空 messages 正常分支」全字段 parity
  const rNormal = est.estimate({ messages: [] }, { provider: 'p', model: 'm' });
  const rBad = est.estimate({ messages: 'abc' }, { provider: 'p', model: 'm' });
  assert.deepEqual(Object.keys(rBad).sort(), Object.keys(rNormal).sort(), '字段集一致');
  assert.deepEqual(rBad, rNormal, '零值结构逐字段一致（同 0 值路径）');
});

test('W16：recordMsg 非有限 seq 丢弃（不再直通落盘）', () => {
  const { ledger, cleanup } = fresh();
  try {
    const s1 = ledger.recordMsg({ id: 'm1', tok: 1, seq: 'abc' });
    assert.ok(!('seq' in s1), '字符串 seq 丢弃');
    const s2 = ledger.recordMsg({ id: 'm2', tok: 1, seq: NaN });
    assert.ok(!('seq' in s2), 'NaN seq 丢弃');
    const s3 = ledger.recordMsg({ id: 'm3', tok: 1, seq: 0 });
    assert.equal(s3.seq, 0, 'seq=0 合法保留');
  } finally { cleanup(); }
});
