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

// ===== v0.10.2 复审 R11（片C ⑦）：content 数组循环引用环检测 =====

test('tokenizer：content 数组循环引用不栈溢出（R11 片C ⑦）', () => {
  const loop = [{ type: 'text', text: 'x' }];
  loop[0].content = loop; // 自引用
  let tok = 0;
  assert.doesNotThrow(() => { tok = estimateTok(loop); }, '环检测封顶，不栈溢出');
  assert.ok(tok > 0, '深度封顶内仍计数');
});
