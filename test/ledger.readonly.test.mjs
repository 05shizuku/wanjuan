import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Ledger } from '../src/ledger.mjs';

test('ledger：只读重放不尝试自动 compact，也不制造 compact-fail 降级', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-readonly-ledger-'));
  try {
    const writer = new Store({ dir });
    writer.append({ k: 'msg', id: 'm1', at: 1, tok: 1 });
    const before = readFileSync(join(dir, 'ledger.0001.jsonl'), 'utf8');

    const readerStore = new Store({ dir, readOnly: true });
    const ledger = new Ledger({ store: readerStore, compactionThreshold: 0 });
    assert.equal(ledger.messages.get('m1').status, 'active');
    assert.equal(ledger.degraded.includes('compact-fail'), false);
    assert.equal(readFileSync(join(dir, 'ledger.0001.jsonl'), 'utf8'), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
