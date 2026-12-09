import { test } from 'node:test';
import assert from 'node:assert/strict';
import { estimateTok } from '../src/tokenizer.mjs';

test('tokenizer：tool-call arguments 为循环引用时不向宿主事件链抛错', () => {
  const args = { value: 'payload' };
  args.self = args;
  assert.doesNotThrow(() => estimateTok([{ type: 'tool-call', name: 'tool', arguments: args }]));
  assert.ok(estimateTok([{ type: 'tool-call', name: 'tool', arguments: args }]) >= 1);
});

test('tokenizer：tool-call arguments 含 BigInt 时不向宿主事件链抛错', () => {
  assert.doesNotThrow(() => estimateTok([{ type: 'tool-call', name: 'tool', arguments: { n: 1n } }]));
  assert.ok(estimateTok([{ type: 'tool-call', name: 'tool', arguments: { n: 1n } }]) >= 1);
});
