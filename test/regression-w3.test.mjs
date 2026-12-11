// test/regression-w3.test.mjs
// v0.10.3 第 6 轮回归钉（末批审核覆盖缺口收口）：
//   W26/W12 族：store.writeBlock / compact 失败路径 tmp 清理
//   W13：_sanitize own '__proto__' 键 defineProperty（消毒往返与首试一致）
//   W25/W15：双抛 Proxy models 表 → bad-model-table（不抛穿）
//   W17：diagnose.record append 失败 → null + onWarn
//   W18/W20：NudgeManager 构造钳制 + findCandidates 每调用参数钳制
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Ledger } from '../src/ledger.mjs';
import { Diagnoser } from '../src/diagnose.mjs';
import { NudgeManager } from '../src/nudge.mjs';
import { Estimator } from '../src/estimate.mjs';
import { LockManager } from '../src/lock.mjs';

test('W22：lock.acquire 重入守卫——二次 acquire 返回同一实例且不自我降级只读', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-w3-lk-'));
  try {
    const lock = new LockManager({ dir, bootId: 'w3' });
    lock.acquire();
    assert.ok(lock.acquired, '前置：首次获取成功');
    const again = lock.acquire(); // 旧实现经 EEXIST→读到自己的活锁→自我降级只读
    assert.equal(again, lock, '重入返回同一实例');
    assert.ok(lock.acquired, '仍持锁（readOnly 未翻转）');
    assert.equal(lock.readOnly, false, '未降级只读');
    const onDisk = JSON.parse(readFileSync(join(dir, 'wanjuan.lock'), 'utf8'));
    assert.equal(onDisk.token, lock.ownerToken, '锁文件所有权令牌不变');
    lock.release();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('W12：writeBlock rename 失败（目标被目录占用）不残留 tmp', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-w3-wb-'));
  try {
    const store = new Store({ dir });
    mkdirSync(join(dir, 'block.bw.json')); // 同名目录占用 target → renameSync 必失败
    assert.throws(() => store.writeBlock('bw', { id: 'bw' }));
    const leftovers = readdirSync(dir).filter((f) => f.startsWith('block.bw.json.tmp-'));
    assert.equal(leftovers.length, 0, '失败路径 tmp 已清理（旧实现残留至重启清扫）');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('W26：compact rename 失败（target 被目录占用）不残留 tmp 且 loud 上抛', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-w3-cp-'));
  try {
    const store = new Store({ dir });
    store.append({ k: 'msg', id: 'm1', at: 1, bytes: 1, tok: 1, cls: 'text', gen: 0 });
    mkdirSync(join(dir, 'ledger.0000.jsonl')); // 目录占用 target → renameSync 必失败
    assert.throws(() => store.compact([{ k: 'msg', id: 'm1', at: 1, bytes: 1, tok: 1, cls: 'text', gen: 0 }]));
    const leftovers = readdirSync(dir).filter((f) => f.startsWith('ledger.0000.jsonl.tmp-'));
    assert.equal(leftovers.length, 0, '失败路径 tmp 已清理');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('W13：消毒路径 own __proto__ 键 defineProperty——往返与首试表示一致', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-w3-sp-'));
  try {
    const store = new Store({ dir });
    const ledger = new Ledger({ store });
    // own enumerable '__proto__' 键（JSON.parse 可产出）+ BigInt（触发首试序列化失败走消毒）
    const content = { note: 'n', big: 123n };
    Object.defineProperty(content, '__proto__', { value: { injected: 1 }, enumerable: true, writable: true, configurable: true });
    ledger.recordMsg({ id: 'mp', tok: 1, content });
    const line = readFileSync(join(dir, 'ledger.0001.jsonl'), 'utf8').trim().split('\n').pop();
    const parsed = JSON.parse(line);
    assert.ok('__proto__' in parsed.content, 'own __proto__ 键不被原型 setter 吞掉');
    assert.deepEqual(parsed.content.__proto__, { injected: 1 }, '键值保留');
    assert.equal(parsed.content.big, '123n', 'BigInt 消毒格式不变');
    assert.equal(parsed.content.note, 'n', '普通键不变');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('W25：双抛 Proxy models 表——estimate 不抛穿 + bad-model-table 可见化', () => {
  const hostile = new Proxy({ p: {} }, { get() { throw new Error('get trap'); } });
  const est = new Estimator({ models: hostile });
  const r = est.estimate({ messages: [{ tok: 10, cls: 'text' }] }, { provider: 'p', model: 'm' });
  assert.equal(r.window, 128000, '回退 unknown-model 兜底窗口');
  assert.ok(est.getDegraded().includes('bad-model-table'), '表级敌意与条目级非法（bad-model-entry）键可区分');
});

test('W17：diagnose.record 目录运行期被删——返回 null + onWarn（不抛穿）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-w3-dg-'));
  const warns = [];
  const diagnoser = new Diagnoser({ dir, onWarn: (m) => warns.push(m) });
  rmSync(dir, { recursive: true, force: true }); // 运行期删除（appendFileSync ENOENT）
  try {
    const out = diagnoser.record({ usage: { input_tokens: 100, cached: 0 }, provider: 'p', model: 'm' });
    assert.equal(out, null, '失败丢弃该条返回 null（消费方判空安全）');
    assert.ok(warns.some((w) => w.includes('写入失败')), 'loud 可见化');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('W18/W20：NudgeManager 构造钳制 + findCandidates 每调用参数钳制', () => {
  const nm1 = new NudgeManager({ minSize: -5, tailKeepTok: NaN });
  assert.equal(nm1.minSize, 10000, '非法 minSize 回默认');
  assert.equal(nm1.tailKeepTok, 30000, 'NaN tailKeepTok 回默认');
  const nm2 = new NudgeManager({ tailKeepTok: 0 });
  assert.equal(nm2.tailKeepTok, 0, '0 = 无尾窗全候选（有意语义保留）');
  // W20：每调用 NaN 绕过 ?? ——回退实例钳制值，尾窗不消失。
  // 审核收敛批 F1 修正：对照必须建在实例值>0 的管理器上（nm2 的 tailKeepTok=0 与
  // NaN 直通行为相同，旧钉恒真防不了回退）；默认实例（30000）下旧实现 4-5 候选 ≠ 2 候选会红
  const msgs = Array.from({ length: 10 }, (_, i) => ({ id: `k${i}`, at: i, tok: 5000 }));
  const nm3 = new NudgeManager({});
  const withNaN = nm3.findCandidates(msgs, { tailKeepTok: NaN });
  const withDefault = nm3.findCandidates(msgs);
  assert.deepEqual(withNaN, withDefault, 'NaN 参数回退实例值（尾窗语义不因 NaN 消失）');
  assert.ok(withDefault.length > 0 && withDefault.length < msgs.length, '前置：默认实例确实存在尾部保留窗（候选 1..N-1 个）');
});
