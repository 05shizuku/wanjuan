import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateTok, registerModelTokenizer, unregisterModelTokenizer, getTokenizerDiagnostics } from '../src/tokenizer.mjs';

test('M6 tokenizer adapter: model-specific exact counter is used', () => {
  const dispose = registerModelTokenizer('demo', 'model-a', (s) => s.length * 3);
  try {
    assert.equal(estimateTok('hello', { provider: 'demo', model: 'model-a' }), 15);
    assert.equal(getTokenizerDiagnostics().exact >= 1, true);
  } finally { dispose(); }
});

test('M6 tokenizer adapter: invalid/throwing counters fall back safely', () => {
  registerModelTokenizer('demo', 'bad', () => { throw new Error('offline'); });
  try {
    assert.equal(estimateTok('abc', { provider: 'demo', model: 'bad' }), 1);
    assert.equal(getTokenizerDiagnostics().errors >= 1, true);
  } finally { unregisterModelTokenizer('demo', 'bad'); }
});

test('M6 tokenizer adapter: image estimate remains explicitly heuristic', () => {
  const dispose = registerModelTokenizer('demo', 'model-image', () => 7);
  try { assert.equal(estimateTok([{ type: 'text', text: 'x' }, { type: 'image' }], { provider: 'demo', model: 'model-image' }), 1107); }
  finally { dispose(); }
});
