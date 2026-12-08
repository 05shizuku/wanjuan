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
