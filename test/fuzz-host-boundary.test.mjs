// test/fuzz-host-boundary.test.mjs
// v0.9.0-m5.15（模糊测试轮）：宿主事件流信任边界的系统性模糊验证——
// 宿主是万卷的外部输入源，畸形事件（缺字段/错类型/极端值）不得击穿不变式。
// 确定性 PRNG（固定种子），CI 可复现。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../src/dsh.mjs';

function fresh(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wj-fuzz-'));
  const registered = [];
  const eventHandlers = {};
  const ctx = {
    on: (evt, fn) => { eventHandlers[evt] = fn; },
    tools: { register: (d) => registered.push(d) },
    ...overrides,
  };
  return { dir, ctx, registered, eventHandlers, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

// 确定性 PRNG
let seed = 1337;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];

// 畸形值弹药库：宿主可能发来的各种病态形态
const BAD_SCALARS = [null, undefined, NaN, Infinity, -Infinity, -1, 0, 'x', '', [], {}, Symbol ? 'sym' : 's', 1e308, -1e308, 0.1];
const BAD_STRINGS = ['', 'x'.repeat(100000), '\u0000mid', '中文🎯emoji', '../../etc/passwd', '{}', 'null', 'undefined', '[[['];
const BAD_IDS = [null, undefined, '', 123, {}, 'u'.repeat(500), 'u\n1', NaN];

function badMessage() {
  const m = {};
  if (rnd() < 0.9) m.id = pick(BAD_IDS);
  if (rnd() < 0.8) m.role = pick(['user', 'assistant', null, 123]);
  if (rnd() < 0.7) {
    const c = pick([null, undefined, BAD_STRINGS.map((s) => ({ type: 'text', text: s }))[0], { type: 'weird' }, [], 42, NaN]);
    if (c !== undefined) m.content = c;
  }
  if (rnd() < 0.5) m.tok = pick(BAD_SCALARS);
  if (rnd() < 0.3) m.source = pick([null, {}, { kind: null }, 'not-an-object']);
  return m;
}

function badEvent(i) {
  const types = ['user/message', 'assistant/message', 'tool/result', 'turn/end', 'unknown/type', null, undefined, 42];
  const type = pick(types);
  const ev = { type, sessionId: pick(['s1', 's2', null, undefined, '', 123]), seq: pick([i, -1, 0, NaN, 'x', null, 1e308]), time: pick([i, -5, NaN, null]) };
  if (rnd() < 0.8) {
    ev.data = pick([
      null, undefined, {},
      badMessage(),
      { message: badMessage() },
      { message: pick([null, undefined, 42, 'str']) },
      { usage: pick([null, {}, { inputTokens: NaN }, { inputTokens: -5, cacheReadTokens: Infinity }, { input: 42 }, 42, 'str']) },
      { turn: pick([NaN, 'x', null, -1, 1e308]) },
    ]);
  }
  if (rnd() < 0.2) ev.surface = pick([null, {}, { nodes: 'not-array' }, { nodes: [null, 'x', -1] }]);
  if (rnd() < 0.2) ev.eventAt = pick([null, () => { throw new Error('宿主炸了'); }, () => undefined]);
  return ev;
}

test('fuzz：500 轮畸形宿主事件——不变式恒成立，无未捕获异常泄漏', () => {
  const { ctx, eventHandlers, cleanup } = fresh();
  try {
    ctx.compaction = { compactRegion: async () => ({ ok: true }) };
    apply(ctx, { dir: mkdtempSync(join(tmpdir(), 'wj-fuzz-dir-')), shadowMode: false });
    const handler = eventHandlers['session/event'];
    assert.equal(typeof handler, 'function');
    for (let i = 0; i < 500; i++) {
      const ev = badEvent(i);
      assert.doesNotThrow(() => handler(ev), `轮 ${i}：事件处理同步抛出未捕获异常（type=${ev.type}）`);
      // 每 50 轮做一次不变式全查（账本不因畸形输入而损坏）
      if (i % 50 === 0) {
        for (const [, srec] of ctx._wj._sessions) {
          const inv = srec.wj.ledger.assertInvariants();
          assert.ok(Number.isFinite(inv.totalTok), `轮 ${i}：totalTok 有限（无 NaN 污染）`);
        }
      }
    }
    // 终态：全部会话不变式 + 无砖化
    for (const [, srec] of ctx._wj._sessions) {
      srec.wj.ledger.assertInvariants();
      assert.equal(srec.wj.ledger.store.getDegraded().filter((d) => String(d).includes('brick')).length, 0);
    }
  } finally { cleanup(); }
});

test('fuzz：工具层畸形参数——wrappedHandler 兜底，无状态损坏', async () => {
  const { ctx, registered, cleanup } = fresh();
  try {
    apply(ctx, { dir: mkdtempSync(join(tmpdir(), 'wj-fuzz-dir2-')), shadowMode: false });
    const badArgsPool = [
      undefined, null, {}, { ids: null }, { ids: [] }, { ids: ['不存在'] },
      { ids: [null, undefined, 42] }, { ids: 'not-array' }, { range: null },
      { range: ['a'] }, { range: ['b2', 'b1'] }, { blockId: null }, { blockId: '../etc/passwd' },
      { blockId: 'b999999' }, { query: null }, { query: 42 }, { logTail: -5 },
      { summary: null }, { summary: 'x'.repeat(100000), ids: ['u1'] },
      { ids: ['u1'], summary: '' }, { ids: ['u1'], summary: 'x', seqSpan: 'not-array' },
    ];
    for (const tool of registered) {
      for (const args of badArgsPool) {
        // wrappedHandler 兜底：不抛出（错误转 isError content）
        const out = await tool.handler(args);
        assert.ok(out && (out.isError === true || out.content !== undefined), `工具 ${tool.name} args=${JSON.stringify(args)?.slice(0, 60)} 返回形态异常`);
      }
    }
    // 状态终检：畸形参数不得损坏账本/实例
    const inv = ctx._wj._currentWj().ledger.assertInvariants();
    assert.ok(Number.isFinite(inv.totalTok));
  } finally { cleanup(); }
});

test('fuzz：重复 apply 与畸形 config——幂等与不崩', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-fuzz-dir3-'));
  try {
    const { ctx } = fresh(dir);
    const badConfigs = [null, undefined, {}, { dir: '' }, { dir: null }, { shadowMode: 'yes' }, { compactionThreshold: -1 }, { bridgeTimeoutMs: NaN }, 'not-an-object', 42];
    for (const cfg of badConfigs) {
      assert.doesNotThrow(() => apply(ctx, cfg), `config=${JSON.stringify(cfg)} 应用抛出`);
    }
    assert.ok(ctx._wj, '实例存在');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
