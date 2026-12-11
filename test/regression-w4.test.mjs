// test/regression-w4.test.mjs
// v0.10.3 第 7 批（红队对抗）回归钉：
//   W29：重提升死引用——assertInvariants loud + 压缩流终态过滤 + 重放自愈
//   W30：exec.agent.session.id 身份通道——多会话交错下工具归属正确（红队实证宿主两参契约）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Ledger, InvariantError } from '../src/ledger.mjs';
import { BlocksManager } from '../src/blocks.mjs';
import { Compressor } from '../src/compress.mjs';
import { Restorer } from '../src/restore.mjs';
import { apply } from '../src/dsh.mjs';

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'wj-w4-'));
  const store = new Store({ dir });
  const ledger = new Ledger({ store });
  const blocks = new BlocksManager({ store });
  const compressor = new Compressor({ ledger, blocks });
  const restorer = new Restorer({ ledger, blocks });
  return { dir, store, ledger, blocks, compressor, restorer, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('W31：数组型 content（宿主 ContentBlock 主形态）unfold 回灌 + mut 持久化跨重放', () => {
  const { ledger, compressor, restorer, store, blocks, cleanup } = fresh();
  try {
    const arrContent = [{ type: 'text', text: '数组一' }];
    ledger.recordMsg({ id: 'mA1', at: 1, tok: 500, content: arrContent });
    compressor.compress({ ids: ['mA1'], summary: '块摘要', sumTok: 10 });
    // 自压缩：msg 事件被丢，stub 无 content（三连复现的前提形态）
    store.compact(ledger._compactionEvents());
    const ledger2 = new Ledger({ store });
    const restorer2 = new Restorer({ ledger: ledger2, blocks });
    assert.equal(ledger2.messages.get('mA1').ev.content, undefined, '前置：压缩重放后 stub 无 content');
    // unfold（复刻工具层序列：unfold 前取 blockRec → recordUnfold → lackedBefore（unfold 后
    // 消息已 active，与 dsh.mjs 真实顺序一致）→ readRaw → enrich → mut）
    const blockRec = ledger2.getBlock('b1');
    ledger2.recordUnfold({ block: 'b1', why: 'repair' });
    const lacked = new Set((blockRec.ids ?? []).filter((id) => {
      const mm = ledger2.messages.get(id);
      return mm && mm.status === 'active' && mm.ev.content === undefined;
    }));
    const rawMsgs = blocks.readRaw('b1', blockRec.rawRef);
    restorer2.enrichFromRaw(rawMsgs);
    const mm = ledger2.messages.get('mA1');
    assert.deepEqual(mm.ev.content, arrContent, '数组 content 回灌（旧实现字符串硬守卫挡住）');
    // mut 持久化（与工具层同款逻辑）
    const nowMs = Date.now();
    for (const m of ledger2.getActiveMessages()) {
      if (!lacked.has(m.id)) continue;
      const c = m.content;
      if (c === undefined || c === null || (typeof c === 'string' && c.length === 0)) continue;
      ledger2.recordMut({ id: m.id, at: nowMs, bytes: Buffer.byteLength(typeof c === 'string' ? c : JSON.stringify(c)), content: c, tok: m.tok ?? 0 });
    }
    // 重放：mut 持久化的数组 content 跨重启可达（旧实现 mut 事件=0）
    const ledger3 = new Ledger({ store });
    assert.deepEqual(ledger3.messages.get('mA1').ev.content, arrContent, '数组 content 跨重放保持（R27 回灌持久化承诺在宿主主形态下兑现）');
  } finally { cleanup(); }
});

test('W29：换父死引用——assertInvariants loud、压缩流终态过滤、重放自愈、叶子视图一致', () => {
  const { ledger, compressor, store, cleanup } = fresh();
  try {
    ledger.recordMsg({ id: 'm1', at: 1, tok: 200, seq: 1, content: 'alpha' });
    ledger.recordMsg({ id: 'm2', at: 2, tok: 200, seq: 2, content: 'beta' });
    compressor.compress({ ids: ['m1'], summary: 'b1 摘要', sumTok: 10 });
    compressor.compress({ ids: ['m2'], summary: 'b2 摘要', sumTok: 10 });
    ledger.recordPromote({ parent: 'b3', children: ['b1', 'b2'], srcTok: 400, sumTok: 20, tier: 2 });
    // b2 换父 b3→b1（库 API 合法）——b3.children 残留死引用 b2
    ledger.recordPromote({ parent: 'b1', children: ['b2'], srcTok: 200, sumTok: 10, tier: 2 });
    // ① 内存态 loud（红队实证的漂移入口：死引用让层级元数据与子块终态不一致）
    assert.throws(() => ledger.assertInvariants(), (e) => e instanceof InvariantError && /死引用/.test(e.message));
    // ② 压缩流 promote 事件与内存终态一致——每个 children 的 promotedInto 都指向该 parent
    const events = ledger._compactionEvents();
    for (const p of events.filter((e) => e.k === 'promote')) {
      for (const c of p.children) {
        assert.equal(ledger.blocks.get(c)?.promotedInto, p.parent, `promote ${p.parent} 的子块 ${c} 是活引用`);
      }
    }
    // ③ 重放自愈 + 终态一致（旧实现把 b2 重挂回 b3）
    store.compact(events);
    const ledger2 = new Ledger({ store });
    assert.doesNotThrow(() => ledger2.assertInvariants(), '重放后死引用已被过滤自愈');
    assert.equal(ledger2.blocks.get('b2').promotedInto, 'b1', 'b2 终态父 = 内存终态（旧实现翻转为 b3）');
    assert.equal(ledger2.blocks.get('b1').promotedInto, 'b3', 'b1 终态父一致');
    assert.deepEqual(
      ledger2.getLeafBlocks().map((b) => b.id).sort(),
      ledger.getLeafBlocks().map((b) => b.id).sort(),
      'getLeafBlocks 压缩前后一致'
    );
  } finally { cleanup(); }
});

test('W32：虚拟父块挂到早插入序 fold 块下——压缩流拓扑排序保证重放终态一致', () => {
  const { ledger, compressor, store, cleanup } = fresh();
  try {
    ledger.recordMsg({ id: 'm1', at: 1, tok: 100, seq: 1, content: 'alpha' });
    ledger.recordMsg({ id: 'm2', at: 2, tok: 100, seq: 2, content: 'beta' });
    compressor.compress({ ids: ['m1'], summary: 'b1 摘要', sumTok: 10 });
    compressor.compress({ ids: ['m2'], summary: 'b2 摘要', sumTok: 10 });
    // b3 虚拟父（promote 物化，Map 插入序最晚）；再把 b3 挂到 b2（Map 序早于 b3）下
    ledger.recordPromote({ parent: 'b3', children: ['b1'], srcTok: 100, sumTok: 10, tier: 2 });
    ledger.recordPromote({ parent: 'b2', children: ['b3'], srcTok: 100, sumTok: 10, tier: 3 });
    // 内存终态：b1→b3、b3→b2、b2 为根——无死引用，assertInvariants 应通过
    assert.doesNotThrow(() => ledger.assertInvariants(), '前置：内存终态无死引用');
    // 旧代码按 Map 序发射（promote b2:[b3] 先于 promote b3:[b1]）——重放处理 b2 的
    // promote 时 b3 尚未物化 → 跳过 promotedInto → 终态 b3 无父（死引用 + loud）
    const events = ledger._compactionEvents();
    const promotes = events.filter((e) => e.k === 'promote').map((e) => e.parent);
    assert.deepEqual(promotes, ['b3', 'b2'], '拓扑排序：b3（被引用为子块）先于 b2（引用方）发射');
    store.compact(events);
    const ledger2 = new Ledger({ store });
    assert.doesNotThrow(() => ledger2.assertInvariants(), '重放后无死引用（旧实现终态 b3 丢父 + loud）');
    assert.equal(ledger2.blocks.get('b3').promotedInto, 'b2', 'b3 终态父 = 内存终态');
    assert.equal(ledger2.blocks.get('b1').promotedInto, 'b3', 'b1 终态父 = 内存终态');
    assert.deepEqual(
      ledger2.getLeafBlocks().map((b) => b.id).sort(),
      ledger.getLeafBlocks().map((b) => b.id).sort(),
      'getLeafBlocks 压缩前后一致（旧实现 b2 误变 leaf）'
    );
  } finally { cleanup(); }
});

function freshCtx(dir) {
  const registered = [];
  const eventHandlers = {};
  const ctx = {
    dshHome: dir,
    effect: (fn) => fn(),
    on: (evt, fn) => { eventHandlers[evt] = fn; },
    waterfall: (evt, fn) => {},
    tools: { register: (def) => registered.push(def) },
    connection: { on: () => {} },
    tokenMeter: { measure: () => ({}), estimateMessage: () => 0 },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  };
  return { ctx, registered, eventHandlers };
}

test('W30：exec.agent.session.id 身份通道——多会话交错下工具归属正确（红队实证宿主两参契约）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-w4-w30-'));
  try {
    const { ctx, registered, eventHandlers } = freshCtx(dir);
    apply(ctx, { dir, logToFile: false });
    const handler = eventHandlers['session/event'];
    // A 会话入账 → B 会话入账（_currentSessionId 单槽被 B 占据）
    handler({ type: 'user/message', sessionId: 'session-aaa', seq: 1, time: 1000, data: { id: 'mA1', content: 'A 内容' } });
    handler({ type: 'user/message', sessionId: 'session-bbb', seq: 1, time: 1001, data: { id: 'mB1', content: 'B 内容' } });
    const compress = registered.find((d) => d.name === 'wj_compress');
    // A 的工具调用带两参 exec 身份（dsh-tools 真实契约：tool.execute(exec.arguments, exec)）
    const out = await compress.handler({ ids: ['mA1'], summary: 'A 折叠' }, { agent: { session: { id: 'session-aaa' } } });
    assert.match(out.content[0].text, /已折叠/, 'A 的折叠请求成功');
    const srecA = ctx._wj.getOrCreate('session-aaa');
    const srecB = ctx._wj.getOrCreate('session-bbb');
    assert.equal(srecA.wj.ledger.listBlocks().length, 1, '块落在 A 账本（旧单槽实现错绑 B → mA1 miss 报错）');
    assert.equal(srecB.wj.ledger.listBlocks().length, 0, 'B 账本未被污染');
    // 对照：单参直调（旧宿主/测试形态）回退单槽——最后一次事件（mA1 入账）已把
    // _currentSessionId 切回 session-aaa，单参折叠 B 的消息应 miss 报错（回退语义保留）
    handler({ type: 'user/message', sessionId: 'session-bbb', seq: 2, time: 1002, data: { id: 'mB2', content: 'B2 内容' } });
    const out2 = await compress.handler({ ids: ['mA1'], summary: '重复折叠 A1' });
    assert.match(out2.content[0].text, /执行失败/, '单参直调按单槽（最后活跃会话 aaa）处理——mA1 已折叠故 miss 报错');
    const out3 = await compress.handler({ ids: ['mB2'], summary: 'B2 折叠' }, { agent: { session: { id: 'session-bbb' } } });
    assert.match(out3.content[0].text, /已折叠/, '两参身份切换回 B——mB2 折叠成功');
    assert.equal(srecB.wj.ledger.listBlocks().length, 1, 'B 账本恰 1 块（mB2 折叠）');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
