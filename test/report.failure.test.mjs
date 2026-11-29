// test/report.failure.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reportFromDisk } from '../src/report.mjs';

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'wj-rep-f-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('reportFromDisk：requests.jsonl 不存在 → 提示无记录，不崩', () => {
  const { dir, cleanup } = fresh();
  try {
    const text = reportFromDisk({ dir });
    assert.ok(text.includes('无请求记录'));
  } finally { cleanup(); }
});

test('reportFromDisk：坏行跳过 + 计数（对齐 diagnose.readAll 语义，v0.9.0-m5.6 C-P2-2）', () => {
  const { dir, cleanup } = fresh();
  try {
    writeFileSync(join(dir, 'requests.jsonl'), 'not-json\n{"t":1}\n', 'utf8');
    const text = reportFromDisk({ dir });
    assert.ok(text.includes('请求总数：1'), '好行正常计数');
    assert.ok(text.includes('跳过坏行 1 条'), '坏行跳过且留痕');
  } finally { cleanup(); }
});