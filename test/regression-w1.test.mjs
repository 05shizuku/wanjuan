// test/regression-w1.test.mjs
// v0.10.3 第 1 轮修复回归钉（子智能体审核建议：修复须带专属钉，防巧合覆盖退化）：
//   W1：SEG_RE \d{4,} —— ≥10000 卷（5 位段号）的 segIndex 识别 / replay 数值序 / compact 归档
//   W2：recordMsg bytes 钳制 + recordMut at/bytes 钳制
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readdirSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Ledger } from '../src/ledger.mjs';

const MSG = (id, at) => JSON.stringify({ k: 'msg', id, at, bytes: 1, tok: 1, cls: 'text', gen: 0 }) + '\n';

function tmpDir() { return mkdtempSync(join(tmpdir(), 'wj-w1-')); }

test('W1：5 位段号（ledger.10000.jsonl）被识别——segIndex 不回落旧段', () => {
  const dir = tmpDir();
  try {
    writeFileSync(join(dir, 'ledger.9999.jsonl'), MSG('a', 1), 'utf8');
    writeFileSync(join(dir, 'ledger.10000.jsonl'), MSG('b', 2), 'utf8');
    const store = new Store({ dir });
    assert.equal(store.segIndex, 10000, 'segIndex 应取 5 位段号（旧 \d{4} 正则会回落 9999）');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('W1：replay 按数值序重放（5 位卷不静默丢失）', () => {
  const dir = tmpDir();
  try {
    writeFileSync(join(dir, 'ledger.9999.jsonl'), MSG('a', 1), 'utf8');
    writeFileSync(join(dir, 'ledger.10000.jsonl'), MSG('b', 2), 'utf8');
    const store = new Store({ dir });
    const st = store.replay();
    assert.deepEqual(st.messages.map((m) => m.id), ['a', 'b'], '两卷都入重放且顺序 9999→10000');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('W1：compact 把 5 位段卷一并归档', () => {
  const dir = tmpDir();
  try {
    writeFileSync(join(dir, 'ledger.9999.jsonl'), MSG('a', 1), 'utf8');
    writeFileSync(join(dir, 'ledger.10000.jsonl'), MSG('b', 2), 'utf8');
    const store = new Store({ dir });
    store.compact([JSON.parse(MSG('c', 3))]);
    const adir = join(dir, 'archive');
    assert.ok(existsSync(adir), 'archive 目录已建');
    const archived = readdirSync(adir, { recursive: true });
    assert.ok(archived.some((f) => /ledger\.9999\.jsonl$/.test(f)), '9999 卷已归档');
    assert.ok(archived.some((f) => /ledger\.10000\.jsonl$/.test(f)), '10000 卷已归档（旧正则会遗漏）');
    assert.ok(existsSync(join(dir, 'ledger.0000.jsonl')), '0000 极简流在位');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('W2：recordMsg bytes NaN/负值落盘钳 0（DESIGN schema 恒带 bytes）', () => {
  const dir = tmpDir();
  try {
    const store = new Store({ dir });
    const ledger = new Ledger({ store });
    const s1 = ledger.recordMsg({ id: 'm1', tok: 1, bytes: NaN });
    const s2 = ledger.recordMsg({ id: 'm2', tok: 1, bytes: -5 });
    assert.equal(s1.bytes, 0, 'NaN bytes → 0');
    assert.equal(s2.bytes, 0, '负 bytes → 0');
    // 新账本首卷为 0001（0000 为 compact 专用卷）
    const lastLine = readFileSync(join(dir, 'ledger.0001.jsonl'), 'utf8').trim().split('\n').pop();
    assert.equal(JSON.parse(lastLine).bytes, 0, '落盘行 bytes === 0');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('W2：recordMut bytes undefined 丢键、at NaN 回退有限值', () => {
  const dir = tmpDir();
  try {
    const store = new Store({ dir });
    const ledger = new Ledger({ store });
    ledger.recordMsg({ id: 'm1', tok: 1 });
    const ev = ledger.recordMut({ id: 'm1', content: 'c', at: NaN });
    assert.ok(!('bytes' in ev), 'bytes undefined 保持丢键（无默认参数语义）');
    assert.ok(Number.isFinite(ev.at), 'NaN at 回退为有限值（Date.now()）');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
