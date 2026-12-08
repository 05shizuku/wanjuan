import { test } from 'node:test';
import assert from 'node:assert/strict';
import { estimateTok } from '../src/tokenizer.mjs';

test('tokenizer：thinking 与 content 并存时两轴都计入', () => {
  const combined = [{ type: 'reasoning', text: 'text-axis', thinking: 'thinking-axis', content: 'content-axis' }];
  const expected = estimateTok('text-axisthinking-axiscontent-axis');
  assert.equal(estimateTok(combined), expected);
});

test('tokenizer：thinking 与 tool-call arguments 并存时都计入', () => {
  const combined = [{ type: 'tool-call', thinking: 'thinking-axis', name: 'tool-name', arguments: { payload: 'x'.repeat(100) } }];
  const expected = estimateTok('thinking-axistool-name' + JSON.stringify({ payload: 'x'.repeat(100) }));
  assert.equal(estimateTok(combined), expected);
});
