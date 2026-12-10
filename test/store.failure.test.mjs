// test/store.failure.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';

test('replay：坏行（如断电断半行）跳过，不影响其他事件', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-store-bad-'));
  try {
    const warns = [];
    const s = new Store({ dir, onWarn: (m) => warns.push(m) });
    s.append({ k: 'msg', id: 'm1', tok: 10 });
    s.append({ k: 'msg', id: 'm2', tok: 10 });
    appendFileSync(join(dir, 'ledger.0001.jsonl'), '{"k":"msg","id":"m3",', 'utf8');

    const state = s.replay();
    assert.equal(state.messages.length, 2);
    assert.equal(s.degraded.length, 1);
    assert.equal(s.degraded[0].reason, 'json-parse-error');

    // 守护：坏行必须喊一嗓子
    assert.ok(warns.length > 0, '坏行未触发 warn');
    assert.ok(warns[0].includes('损坏'), `warn 内容不符: ${warns[0]}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('replay：连续 replay 不重复 warn', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-store-bad2-'));
  try {
    const warns = [];
    const s = new Store({ dir, onWarn: (m) => warns.push(m) });
    s.append({ k: 'msg', id: 'm1', tok: 10 });
    appendFileSync(join(dir, 'ledger.0001.jsonl'), 'bad-line\n', 'utf8');

    s.replay();
    s.replay();
    s.replay();

    assert.equal(warns.length, 1, '只应 warn 一次');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ===== v0.10.2 复审 P2-2：宿主边界序列化消毒（content 含 BigInt/循环引用不再永久丢消息） =====

test('append：BigInt/循环引用消毒降级入账，不抛错不丢事件（P2-2）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-store-san-'));
  try {
    const warns = [];
    const s = new Store({ dir, onWarn: (m) => warns.push(m) });
    // BigInt content：原 JSON.stringify 抛「Do not know how to serialize a BigInt」
    const ev1 = s.append({ k: 'msg', id: 'm1', tok: 10, content: { v: 1n } });
    assert.equal(ev1.content.v, '1n', 'BigInt 消毒为字符串表示');
    // 循环引用：原 JSON.stringify 抛「Converting circular structure to JSON」
    const circ = { self: null, x: 1 };
    circ.self = circ;
    const ev2 = s.append({ k: 'msg', id: 'm2', tok: 10, content: circ });
    assert.equal(ev2.content.self, '[circular]', '循环引用断链');
    assert.equal(ev2.content.x, 1, '可序列化字段保留');
    assert.ok(warns.length >= 2, '消毒路径应 loud warn');
    // 可序列化事件原样返回（同引用，热路径零开销）
    const plain = { k: 'msg', id: 'm3', tok: 1 };
    assert.equal(s.append(plain), plain, '可序列化事件保持原引用');
    // replay 读回：消毒事件可解析、三条全在（旧实现 m1/m2 永久不入账）
    const state = s.replay();
    assert.equal(state.messages.length, 3);
    assert.equal(s.degraded.length, 0, '消毒入账不产生坏行');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('append：DAG 共享对象正确展开（DFS 染色回溯，不误标 circular）（复审 R3）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-store-dag-'));
  try {
    const warns = [];
    const s = new Store({ dir, onWarn: (m) => warns.push(m) });
    const shared = { x: 1 };
    const ev = s.append({ k: 'msg', id: 'm1', tok: 10, content: { a: shared, b: shared } });
    assert.deepEqual(ev.content.a, { x: 1 }, '第一引用完整展开');
    assert.deepEqual(ev.content.b, { x: 1 }, '第二引用不再误标 [circular]');
    // 真循环仍截断
    const loop = { self: null };
    loop.self = loop;
    const ev2 = s.append({ k: 'msg', id: 'm2', tok: 10, content: loop });
    assert.equal(ev2.content.self, '[circular]', '真循环仍被截断');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('append：get+ownKeys 双抛 Proxy 事件——骨架与日志全链路不冒泡（收口 A 实测复现闭环）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-store-gettrap-'));
  try {
    const warns = [];
    const s = new Store({ dir, onWarn: (m) => warns.push(m) });
    // 属性读取即抛 + Object.keys 即抛：首试 stringify 抛、_sanitize 的 Object.keys 抛、
    // 骨架/日志的属性求值也抛——旧实现在骨架属性求值与 onWarn 模板两处冒泡
    const hostile = new Proxy({}, {
      get() { throw new Error('get!'); },
      ownKeys() { throw new Error('keys!'); },
    });
    let stored;
    assert.doesNotThrow(() => { stored = s.append(hostile); }, '全链路兜底不得冒泡');
    assert.equal(stored.k, '[unstringifiable]', '骨架 k 占位');
    assert.equal(stored.degraded, 'unserializable-event', '骨架降级标记');
    assert.equal(stored.id, '[unstringifiable]', '骨架 id 占位');
    assert.ok(warns.some((m) => m.includes('[unstringifiable]')), '消毒 warn 应正常发出（占位符化）');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('append：终极兜底骨架自身免疫 BigInt k/id（复审 R3，二次抛不得冒泡）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-store-skel-'));
  try {
    const warns = [];
    const s = new Store({ dir, onWarn: (m) => warns.push(m) });
    // 击穿消毒重试：Proxy ownKeys trap 抛错 → Object.keys 也抛 → 走骨架路径；
    // 旧实现骨架 {k: 1n} 的 stringify 会二次抛 TypeError 冒泡出 append
    const hostile = new Proxy({}, { ownKeys() { throw new Error('boom'); } });
    const ev = { k: 1n, id: 'm9', content: hostile };
    let stored;
    assert.doesNotThrow(() => { stored = s.append(ev); }, '兜底不得抛错冒泡');
    assert.equal(stored.k, '1n', '骨架 k 字符串化（R11：BigInt 与 _sanitize 同格式 123n）');
    assert.equal(stored.id, 'm9');
    assert.equal(stored.degraded, 'unserializable-event', '骨架降级标记');
    const state = s.replay();
    // 骨架 k 是字符串化后的原 k（'1'），非 'msg'——不计入 messages，落盘可解析即达标
    assert.ok(state.events.some((e) => e.degraded === 'unserializable-event'), '骨架事件落盘可解析');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});