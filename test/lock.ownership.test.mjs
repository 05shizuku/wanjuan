import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LockManager } from '../src/lock.mjs';

test('lock ownership：旧实例释放时不得删除已被替换的新锁', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-lock-owner-'));
  try {
    const first = new LockManager({ dir, bootId: 'first' }).acquire();
    assert.equal(first.acquired, true);
    const firstToken = JSON.parse(readFileSync(join(dir, 'wanjuan.lock'), 'utf8')).token;
    assert.equal(firstToken, first.ownerToken);

    // 模拟锁文件被外部恢复/替换为另一所有者；旧实例退出不应误删它。
    writeFileSync(join(dir, 'wanjuan.lock'), JSON.stringify({
      pid: process.pid, boot: 'second', at: Date.now(), token: 'replacement-owner-token',
    }));
    assert.equal(first.release(), false);
    assert.equal(existsSync(join(dir, 'wanjuan.lock')), true);
    assert.equal(JSON.parse(readFileSync(join(dir, 'wanjuan.lock'), 'utf8')).token, 'replacement-owner-token');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lock ownership：本实例仍拥有令牌时可以正常释放', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-lock-release-'));
  try {
    const lock = new LockManager({ dir, bootId: 'owner' }).acquire();
    assert.equal(lock.acquired, true);
    assert.equal(lock.release(), true);
    assert.equal(existsSync(join(dir, 'wanjuan.lock')), false);
    assert.equal(lock.acquired, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ===== v0.10.2 复审 R5（片3b）：锁竞态 ENOENT 盲区 =====

test('lock：读持有者遇 ENOENT（持有者竞态窗内正常释放）报 missing 而非 unreadable（R5 P2-1）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-lock-enoent-'));
  try {
    const lock = new LockManager({ dir, bootId: 'x' });
    // 锁文件不存在：持有者恰在「EEXIST→读锁」竞态窗内正常 release——
    // 旧实现把 ENOENT 当半截锁空耗 3×200ms 后误判 unreadable → 无谓只读
    assert.equal(lock._readHolder(), 'missing', 'ENOENT 应报 missing（回外层重试 wx 创建）');
    // 半截 JSON（非 ENOENT）仍按「宁可只读」走 unreadable
    writeFileSync(join(dir, 'wanjuan.lock'), '{"pid":', 'utf8');
    const half = new LockManager({ dir, bootId: 'y', readRetryMs: 1, readRetry: 1 });
    assert.equal(half._readHolder(), 'unreadable', '半截锁保持宁可只读语义不变');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
