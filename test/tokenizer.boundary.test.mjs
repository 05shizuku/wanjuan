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

// ===== v0.10.2 复审 R9（片C P3）：CJK 扩展B+ 与兼容表意升权 =====

test('tokenizer：CJK 扩展B 代理对升权 1.2（不再拆双 other 低估）', () => {
  // '𠀀' = U+20000（扩B 首字）：新行为 1.2 → ceil=2；旧行为双 other 0.5 → 1（低估偏晚折叠）
  assert.equal(estimateTok('𠀀'), 2, '扩B 字符按 1.2 升权');
  // '豈' = U+F900（兼容表意）：1.2 → ceil=2；旧行为 0.25 → 1
  assert.equal(estimateTok('豈'), 2, '兼容表意按 1.2 升权');
  // emoji U+1F600（非表意 astral）保持双 other 保守计数（0.5 → 1，偏大方向安全）
  assert.equal(estimateTok('😀'), 1, 'emoji 维持双 other 保守计数');
  // 混排：汉字 + 扩B 混合累计
  assert.equal(estimateTok('中𠀀'), Math.ceil(1.2 + 1.2), '混排两轴独立累计');
});
