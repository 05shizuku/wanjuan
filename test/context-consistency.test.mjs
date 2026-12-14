import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate as tick } from 'node:timers/promises';
import { apply, WanjuanPlugin } from '../src/dsh.mjs';
import { DEFAULT_MODELS, Estimator, estimateTok, registerModelTokenizer } from '../src/index.mjs';

const source = { provider: 'p', model: 'm' };
function host(t, services = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wj-consistency-'));
  const hooks = {}, tools = {};
  const plugin = apply({
    on: (k, fn) => { hooks[k] = fn; },
    tools: { register: (tool) => { tools[tool.name] = tool; } },
    ...services,
  }, { dir, logToFile: false });
  t.after(async () => {
    await tick();
    plugin._lock.release();
    rmSync(dir, { recursive: true, force: true });
  });
  const send = (type, sessionId, seq, data) => hooks['session/event']({ type, sessionId, seq, time: seq, data });
  const reply = (sid, seq, tok, input, src = source) => send('assistant/message', sid, seq, {
    message: { id: 'a' + seq, role: 'assistant', tok, content: 'reply', source: src },
    ...(input == null ? {} : { usage: { inputTokens: input } }),
  });
  const seed = (sid, n, tok = 1000) => {
    for (let i = 1; i <= n; i++) send('user/message', sid, i, { id: 'u' + i, tok, content: 'text' });
  };
  const end = (sid, turn = 1) => send('turn/end', sid, 100, { turn });
  return { dir, plugin, tools, hooks, send, reply, seed, end, wj: (sid) => plugin.getOrCreate(sid).wj };
}

test('本次回复不参与输入校准，但必须进入下一次请求的水位', (t) => {
  const { seed, reply, end, plugin, wj } = host(t);
  seed('A', 25);
  reply('A', 26, 70_000, 30_000);
  const rec = wj('A').diagnoser.lastRecord();
  assert.equal(rec.baseline, 5000);
  assert.equal(rec.estBy, 26_250);
  assert.equal(wj('A').estimator.calib.get('["p","m"]').khatObserved, 1);
  end('A');
  assert.ok(plugin._pendingNudge.has('A'), '100K / 119808 应进入提醒区间');
  reply('A', 27, 20, 100_000);
  assert.equal(wj('A').diagnoser.lastRecord().baseline, 5000);
});

test('首条只有回复和 usage 时，保留遥测，不凭空训练 k̂', (t) => {
  const { reply, wj, plugin } = host(t);
  reply('A', 1, 8000, 300);
  assert.equal(wj('A').diagnoser.lastRecord().input, 300);
  assert.equal(plugin._lastRealInput.get('A').input, 300);
  assert.equal(wj('A').estimator.getCalibrationState('p', 'm').n, 0);
});

test('无 seq 时用回复 ID 划分输入与增量，回复及后续工具结果各计一次', (t) => {
  const { seed, send, reply, end, plugin, wj } = host(t);
  seed('A', 25);
  reply('A', undefined, 40_000, 30_000);
  send('tool/result', 'A', undefined, { message: { id: 'tool', tok: 30_000, content: 'x' } });
  end('A');
  assert.equal(wj('A').diagnoser.lastRecord().baseline, 5000);
  assert.ok(plugin._pendingNudge.has('A'));
  assert.equal(wj('A').ledger.blocks.size, 0);
});

test('实时直挂 tool/result 入账，空白 tok 回退估算，重投不重复计数', (t) => {
  const { send, wj } = host(t);
  const data = { id: 'tool1', role: 'tool', content: 'x'.repeat(40_000), tok: '  ' };
  send('tool/result', 'A', 1, data);
  send('tool/result', 'A', 1, data);
  assert.deepEqual(wj('A').ledger.getActiveMessages().map(m => m.tok), [10_000]);
});

test('已打开的其他会话及时使用同一模型的输出预算，80% 提醒不漏报', async (t) => {
  let calls = 0;
  const { seed, reply, end, plugin, wj } = host(t, {
    llm: { resolveModelInfo() { calls++; return { context: { contextWindow: 1_048_576 }, defaultMaxTokens: 256_000 }; } },
  });
  seed('B', 25);
  reply('A', 1, 1, 50);
  await tick();
  reply('B', 26, 1, 640_000);
  await tick();
  end('B');
  assert.equal(calls, 1);
  assert.equal(wj('B').estimator.estimate({ messages: [] }, source).output, 256_000);
  assert.ok(plugin._pendingNudge.has('B'));
  assert.equal(DEFAULT_MODELS.p, undefined);
});

test('学习文件只给出 window 时，重启保留内置 output 和 k̂ 先验', (t) => {
  const { dir, wj } = host(t);
  writeFileSync(join(dir, 'models.learned.json'), JSON.stringify({ deepseek: { 'deepseek-chat': { window: 300_000 } } }));
  const e = wj('A').estimator.estimate({ messages: [] }, { provider: 'deepseek', model: 'deepseek-chat' });
  assert.deepEqual([e.window, e.output, e.khat], [300_000, 8192, 0.97]);
});

test('窗口刷新乱序完成时，晚到的旧结果不能覆盖新预算或落盘', async (t) => {
  const pending = [];
  const { reply, plugin, dir } = host(t, {
    llm: { resolveModelInfo: () => new Promise(r => pending.push(r)) },
  });
  const key = JSON.stringify(['p', 'm']);
  reply('A', 1, 1, 50);
  await tick();
  plugin._windowCache.get(key).at = 0;
  reply('B', 1, 1, 50);
  await tick();
  pending[1]({ context: { contextWindow: 200_000 }, defaultMaxTokens: 50_000 });
  await tick();
  pending[0]({ context: { contextWindow: 900_000 }, defaultMaxTokens: 1000 });
  await tick();
  assert.equal(plugin._windowCache.get(key).w, 200_000);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'models.learned.json'))).p.m, { window: 200_000, output: 50_000 });
});

test('切换模型但未返回 usage 时，旧模型的真实输入和基线不触发误折叠', (t) => {
  const { seed, reply, end, wj } = host(t);
  seed('A', 35);
  reply('A', 36, 100, 180_000);
  reply('A', 37, 100, null, { provider: 'deepseek', model: 'deepseek-chat' });
  end('A');
  assert.equal(wj('A').ledger.blocks.size, 0);
});

test('pre-step 以会话身份为准，不把另一会话的压缩建议送给当前模型', async (t) => {
  const { plugin } = host(t);
  plugin._currentSessionId = 'B';
  plugin._pendingNudge.set('B', { turn: 1, message: { content: 'B' } });
  const next = async () => ({ kind: 'enter', messages: [{ id: 'u' }] });
  for (const payload of [{ agent: { session: { id: 'A' } } }, { agent: { id: 'B' }, sessionId: 'A' }]) {
    assert.equal((await plugin._preStepHandler(payload, next)).messages.length, 1);
  }
  assert.equal((await plugin._preStepHandler({ agent: { session: { id: 'B' } } }, next)).messages.length, 2);
});

test('显式 A 没有宿主引用时，手动折叠和补桥都不能使用 B 的宿主', async (t) => {
  const { plugin, wj } = host(t);
  plugin._lastHostSession = { id: 'B' };
  plugin._currentSessionId = 'B';
  let calls = 0;
  plugin.tryHostCompaction = () => { calls++; };
  wj('A').ledger.recordMsg({ id: 'm', seq: 1, tok: 123, content: 'abc' });
  await plugin._toolCompress({ ids: ['m'], summary: 's' }, 'A');
  await plugin._toolReconcile('A');
  assert.equal(calls, 0);
  assert.equal(wj('A').ledger.blocks.size, 1);
});

test('成功强折后清除已失效的待投递菜单，低收益跳过时保留', (t) => {
  const { seed, end, plugin, wj } = host(t);
  for (const [sid, tok] of [['A', 1000], ['B', 1]]) {
    seed(sid, 32, tok);
    plugin._lastRealInput.set(sid, { t: Date.now(), input: 100_000 });
    end(sid);
    assert.ok(plugin._pendingNudge.has(sid));
    plugin._lastRealInput.set(sid, { t: Date.now(), input: 117_000 });
    end(sid, 2);
  }
  assert.equal(wj('A').ledger.blocks.size, 1);
  assert.equal(plugin._pendingNudge.has('A'), false);
  assert.equal(plugin._pendingNudge.has('B'), true);
});

test('Windows 下大小写相近或特殊会话名分配独立目录，重启一致', (t) => {
  const { dir, plugin } = host(t);
  plugin.getOrCreate('owner');
  const keys = ['abc', 'ABC', 'abc.', '.', '..', 'CON', 'aux.json'];
  const paths = keys.map(k => plugin.getOrCreate(k).sid);
  assert.equal(new Set(paths.map(p => p.toLowerCase())).size, keys.length);
  for (const p of paths) assert.equal(dirname(p), join(dir, 'sessions'));
  const reopened = new WanjuanPlugin({ config: { dir, readOnly: true } });
  assert.deepEqual(keys.map(k => reopened.getOrCreate(k).sid), paths);
});

test('非有限校准值不能进入 EMA 或污染其他会话', () => {
  const e = new Estimator();
  for (const overrides of [{ estRaw: Infinity }, { usageInputTokens: Infinity }, { baseline: NaN }, { baseline: -10 }]) {
    assert.equal(e.observeUsage({ ...source, usageInputTokens: 20, estRaw: 10, ...overrides }), false);
  }
  assert.equal(e.calib.size, 0);
});

test('只读实例不能通过共享 Map 改写写入者的校准结果', (t) => {
  const { wj, dir } = host(t);
  const writer = wj('A').estimator;
  writer.observeUsage({ ...source, usageInputTokens: 20, estRaw: 20 });
  const reader = new WanjuanPlugin({ config: { dir, readOnly: true } }).getOrCreate('A').wj.estimator;
  reader.observeUsage({ ...source, usageInputTokens: 500, estRaw: 10 });
  assert.equal(writer.getCalibrationState('p', 'm').n, 1);
});

test('原文调阅按序列化结果计费，图片中的大字段不能绕开 24K', async (t) => {
  const { tools, wj, plugin } = host(t);
  plugin._currentSessionId = 'A';
  const { ledger, compressor } = wj('A');
  ledger.recordMsg({ id: 'img', content: [{ type: 'image', data: 'x'.repeat(130_000) }] });
  const blockId = compressor.compress({ ids: ['img'], summary: 'picture' });
  const text = (await tools.wj_decompress.handler({ blockId })).content[0].text;
  assert.ok(estimateTok(text) <= 24_000);
  assert.match(text, /预算截断.*file/);
});

test('调阅和手动摘要使用调用会话的 tokenizer，另一会话不受影响', async (t) => {
  const { tools, wj, plugin } = host(t);
  const dispose = registerModelTokenizer('p', 'm', text => text.length);
  t.after(dispose);
  plugin._lastUsageRecord.set('A', source);
  for (const sid of ['A', 'B']) {
    wj(sid).ledger.recordMsg({ id: 'm', content: 'x'.repeat(25_000) });
    await plugin._toolCompress({ ids: ['m'], summary: 'hi' }, sid);
    const text = (await tools.wj_decompress.handler({ blockId: 'b1' }, { agent: { session: { id: sid } } })).content[0].text;
    if (sid === 'A') {
      assert.match(text.slice(0, 200), /预算截断/);
      assert.equal(wj(sid).ledger.getBlock('b1').sumTok, wj(sid).blocks.readBlockMeta('b1').summary.length);
    } else assert.equal(JSON.parse(text).恢复条数, 1);
  }
});

test('pre-step 等待期间切窗保持入口身份，非 enter 决策不消耗提醒', async (t) => {
  const { plugin } = host(t);
  for (const sid of ['A', 'B']) plugin._pendingNudge.set(sid, { turn: 2, message: { content: sid } });
  plugin._currentSessionId = 'A';
  const skip = { kind: 'skip', messages: [{ id: 's' }] };
  assert.equal(await plugin._preStepHandler({}, async () => skip), skip);
  const decision = await plugin._preStepHandler({}, async () => {
    plugin._currentSessionId = 'B';
    return { kind: 'enter', messages: [{ id: 'm' }] };
  });
  assert.equal(decision.messages[1].content[0].text, 'A');
  assert.equal(plugin._pendingNudge.get('B').injectedAt, undefined);
});

test('手动折叠等待桥接期间生成的新菜单不能被旧回调清除', async (t) => {
  const { plugin, wj } = host(t);
  plugin._hostSessions.set('A', { id: 'A' });
  wj('A').ledger.recordMsg({ id: 'm1', seq: 1, tok: 10, content: 'abc' });
  let finish;
  plugin.tryHostCompaction = () => new Promise(r => { finish = r; });
  plugin._pendingNudge.set('A', { turn: 1 });
  const task = plugin._toolCompress({ ids: ['m1'], summary: 's' }, 'A');
  plugin._pendingNudge.set('A', { turn: 2 });
  finish();
  await task;
  assert.equal(plugin._pendingNudge.get('A').turn, 2);
});

test('单参事件的事件 ID 不应覆盖 sessionId，双参时按实际宿主归属', (t) => {
  const { hooks, plugin: instance } = host(t);
  const msg = { id: 'event-1', type: 'user/message', sessionId: 'A', data: { id: 'u', content: 'abc' } };
  hooks['session/event'](msg);
  hooks['session/event']({ id: 'B' }, { ...msg, data: { id: 'v', content: 'other' } });
  assert.deepEqual([...instance.getOrCreate('A').wj.ledger.messages.keys()], ['u']);
  assert.deepEqual([...instance.getOrCreate('B').wj.ledger.messages.keys()], ['v']);
});

test('校准写入失败后下一样本立即补写，保留前次观测', (t) => {
  const { dir } = host(t);
  const e = new Estimator();
  const missing = join(dir, 'new');
  const path = join(missing, 'models-calib.json');
  e.attachCalibFile(path);
  const sample = { ...source, usageInputTokens: 120, estRaw: 100 };
  e.observeUsage(sample);
  mkdirSync(missing);
  e.observeUsage(sample);
  assert.equal(JSON.parse(readFileSync(path)).records['["p","m"]'].n, 2);
});
