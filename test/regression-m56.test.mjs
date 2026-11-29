// test/regression-m56.test.mjs
// v0.9.0-m5.6 第一轮复审修复回归（lock P0-1 / store BOM+unfold+只读守卫 / restore 父块×file）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LockManager } from '../src/lock.mjs';
import { Store } from '../src/store.mjs';
import { Ledger } from '../src/ledger.mjs';
import { BlocksManager } from '../src/blocks.mjs';
import { Compressor } from '../src/compress.mjs';
import { Restorer } from '../src/restore.mjs';

test('lock：数据目录不存在时先建目录再取锁——新装不再误判只读（A-P0-1）', () => {
  const base = mkdtempSync(join(tmpdir(), 'wj-lock-m56-'));
  const dir = join(base, 'not-exist', '.wanjuan'); // 父目录也缺失
  try {
    const lock = new LockManager({ dir, bootId: 't1' });
    lock.acquire();
    assert.equal(lock.readOnly, false, 'ENOENT 不再误判 lock-create-failed');
    assert.equal(lock.acquired, true, '锁获取成功');
    assert.ok(existsSync(join(dir, 'wanjuan.lock')), '目录与锁文件已创建');
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('lock：数据目录路径是文件 → 只读且 reason 指向根因（R-P3-8）', () => {
  const base = mkdtempSync(join(tmpdir(), 'wj-lock-m56-'));
  const filePath = join(base, 'not-a-dir');
  try {
    writeFileSync(filePath, 'x', 'utf8'); // 目录位置放了文件
    const lock = new LockManager({ dir: filePath, bootId: 't2' });
    lock.acquire();
    assert.equal(lock.readOnly, true, '路径非法 → loud 只读');
    assert.ok(lock.reason.includes('父路径'), 'reason 指向 mkdir/父路径根因');
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('store.replay：剥 BOM，首行事件不再静默丢失（B-P2-4）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-store-m56-'));
  try {
    writeFileSync(join(dir, 'ledger.0000.jsonl'), '\uFEFF' + JSON.stringify({ k: 'msg', id: 'm1', at: 1, tok: 5 }) + '\n', 'utf8');
    const store = new Store({ dir });
    const state = store.replay();
    assert.equal(state.events.length, 1, 'BOM 卷首行正常解析');
    assert.equal(state.events[0].id, 'm1');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('store.replay：unfold 后 blocks 不含幽灵块（B-P2-2）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-store-m56-'));
  try {
    const store = new Store({ dir });
    const ledger = new Ledger({ store });
    ledger.recordMsg({ id: 'm1', tok: 10 });
    ledger.recordFold({ block: 'b1', ids: ['m1'], srcTok: 10, sumTok: 2, tier: 1, rawRef: 'r1' });
    ledger.recordUnfold({ block: 'b1', why: 'repair' });
    const state = new Store({ dir }).replay();
    assert.ok(!state.blocks.has('b1'), '已 unfold 的块不在 replay().blocks');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('store：只读实例不建目录、缺失目录 replay 返回空集（C-P0-1 配套）', () => {
  const base = mkdtempSync(join(tmpdir(), 'wj-store-m56-'));
  const dir = join(base, 'audit-target'); // 不存在
  try {
    const store = new Store({ dir, readOnly: true });
    assert.equal(existsSync(dir), false, '只读实例不 mkdir');
    assert.deepEqual(store.replay().events, [], '缺失目录 replay 返回空集不崩');
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('restore：父块 + file 模式返回路径数组而非单字符流（C-P1-4）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-restore-m56-'));
  try {
    const store = new Store({ dir });
    const ledger = new Ledger({ store });
    const blocks = new BlocksManager({ store });
    const compressor = new Compressor({ ledger, blocks });
    const restorer = new Restorer({ ledger, blocks });
    ledger.recordMsg({ id: 'm1', tok: 10, content: 'a' });
    ledger.recordMsg({ id: 'm2', tok: 10, content: 'b' });
    compressor.compress({ range: ['m1', 'm1'], summary: 's1' });
    compressor.compress({ range: ['m2', 'm2'], summary: 's2' });
    ledger.recordPromote({ parent: 'b3', children: ['b1', 'b2'], srcTok: 4, sumTok: 1, tier: 2 });
    const res = restorer.decompress('b3', 'file');
    assert.ok(Array.isArray(res) && res.length === 2, '返回两个路径');
    assert.ok(res.every((p) => typeof p === 'string' && p.endsWith('.raw.jsonl')), '元素是路径字符串而非单字符');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
