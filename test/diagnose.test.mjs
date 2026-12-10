// test/diagnose.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Diagnoser, classifyMiss } from '../src/diagnose.mjs';

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'wj-diag-'));
  return { dir, d: new Diagnoser({ dir }), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('classifyMiss：无 usage → unattributed', () => {
  assert.equal(classifyMiss({ usage: null, est: {} }), 'unattributed');
});

test('classifyMiss：有 usage 但无 cached → unattributed', () => {
  assert.equal(classifyMiss({ usage: { input_tokens: 100 }, est: {} }), 'unattributed');
});

test('classifyMiss：missTok=0 → new', () => {
  assert.equal(classifyMiss({ usage: { input_tokens: 100, cached: 100 }, est: {} }), 'new');
});

test('readAll：可解析非对象行按坏行计，summarize 无 NaN 污染（R10 片D ①）', () => {
  const { dir, d, cleanup } = fresh();
  try {
    appendFileSync(join(dir, 'requests.jsonl'),
      '{"input":1000,"cached":800,"missTok":200,"missKind":"new"}\n42\n"str"\n[1,2]\n', 'utf8');
    const rs = d.readAll();
    assert.equal(rs.length, 1, '标量/数组行不入集（对象类型守卫）');
    const s = d.summarize();
    assert.ok(Number.isFinite(s.hitRate), `命中率有限（无 NaN 污染）：${s.hitRate}`);
    assert.equal(s.total, 1);
  } finally { cleanup(); }
});

test('classifyMiss：时钟回拨（nowT < recentFoldAt）不误标 compress-repay（R5 P3-4）', () => {
  const usage = { input_tokens: 5000, cached: 100 };
  // recentFoldAt 在「未来」（时钟回拨后折叠打点晚于当前时刻）：负差值不得恒过 <120s 检查
  assert.equal(
    classifyMiss({ usage, est: {}, context: { recentFoldAt: Date.now() + 60_000 } }),
    'unattributed',
    '回拨场景（负差值）不应误标 compress-repay'
  );
  // 正常窗口内（折叠后 60s）仍正确归类
  assert.equal(
    classifyMiss({ usage, est: {}, context: { recentFoldAt: Date.now() - 60_000 } }),
    'compress-repay',
    '正常折叠后窗口仍归类 compress-repay'
  );
});

test('record：写入文件，可读回', () => {
  const { d, cleanup } = fresh();
  try {
    d.record({ n: 1, provider: 'p', model: 'm', usage: { input_tokens: 1000, cached: 800 }, est: { estFinal: 900 } });
    const rs = d.readAll();
    assert.equal(rs.length, 1);
    assert.equal(rs[0].input, 1000);
    assert.equal(rs[0].cached, 800);
  } finally { cleanup(); }
});

test('summarize：命中率正确', () => {
  const { d, cleanup } = fresh();
  try {
    d.record({ n: 1, provider: 'p', model: 'm', usage: { input_tokens: 1000, cached: 800 } });
    d.record({ n: 2, provider: 'p', model: 'm', usage: { input_tokens: 1000, cached: 900 } });
    const s = d.summarize();
    assert.equal(s.total, 2);
    assert.equal(s.hitRate, 0.85);
  } finally { cleanup(); }
});

test('summarize：正确剥离宿主违约（核心命中率高于总命中率）', () => {
  const { d, cleanup } = fresh();
  try {
    d.record({ n: 1, usage: { input_tokens: 1000, cached: 800 }, overrideMissKind: 'host-rewrite' });
    const s = d.summarize();
    assert.equal(s.hitRate, 0.8); 
    assert.equal(s.coreHitRate, 1); // v0.9.0-m5.6（复审 C-P3-17）：该样本 coreInput=800、cached=800，恒为 1.0——收紧松断言
    assert.equal(s.byOwner.host, 200); 
  } finally { cleanup(); }
});

test('summarize：空记录返回零值不崩', () => {
  const { d, cleanup } = fresh();
  try {
    const s = d.summarize();
    assert.equal(s.total, 0);
    assert.equal(s.hitRate, 0);
  } finally { cleanup(); }
});

// ===== v0.9.0-m5.7 归因扩展（DESIGN §3.6 六类兑现）=====

test('classifyMiss：六类归因判定（确定性优先，启发式居中，无 context 行为不变）', () => {
  const usage = { input_tokens: 5000, cached: 100 };
  const now = Date.now();
  // 确定性信号
  assert.equal(classifyMiss({ usage, est: {}, context: { bootChanged: true } }), 'restart');
  assert.equal(classifyMiss({ usage, est: {}, context: { modelChanged: true } }), 'switch-model');
  assert.equal(classifyMiss({ usage, est: {}, context: { rewriteObserved: true } }), 'rewrite');
  assert.equal(classifyMiss({ usage, est: {}, context: { recentFoldAt: now - 1000, nowT: now } }), 'compress-repay');
  assert.notEqual(classifyMiss({ usage, est: {}, context: { recentFoldAt: now - 180_000, nowT: now } }), 'compress-repay', '折叠窗口（2 分钟）外不误标');
  // ttl-suspect：长间隔 + 缓存占比腰斩
  assert.equal(classifyMiss({ usage: { input_tokens: 1000, cached: 100 }, est: {}, context: { prevT: now - 660_000, prevInput: 1000, prevCached: 800, nowT: now } }), 'ttl-suspect');
  // 长间隔但缓存稳定 → 不标 ttl（上游保住了）
  assert.equal(classifyMiss({ usage: { input_tokens: 1000, cached: 500 }, est: {}, context: { prevT: now - 660_000, prevInput: 1000, prevCached: 550, nowT: now } }), 'unattributed');
  // abort：短间隔 + 输入相似（重发语义）+ miss 巨大（> 上次 estFinal 一半）
  assert.equal(classifyMiss({ usage: { input_tokens: 5000, cached: 100 }, est: {}, context: { prevT: now - 10_000, prevEstFinal: 4000, prevInput: 5000, nowT: now } }), 'abort');
  // abort 需要 prevEstFinal > 0（无基线不猜）
  assert.equal(classifyMiss({ usage, est: {}, context: { prevT: now - 10_000, prevEstFinal: 0, prevInput: 5000, nowT: now } }), 'unattributed');
  // abort 需要输入相似：hello→贴 5 万 tok 大文件属正常增长，不标（R2-P3-3 相似性守卫）
  assert.equal(classifyMiss({ usage: { input_tokens: 50_000, cached: 100 }, est: {}, context: { prevT: now - 10_000, prevEstFinal: 4000, prevInput: 5000, nowT: now } }), 'unattributed');
  // abort 需要时钟前进：prevT 在未来（回拨/NTP 校正）→ gap=0 不进（R2-P3-3）
  assert.equal(classifyMiss({ usage, est: {}, context: { prevT: now + 60_000, prevEstFinal: 4000, prevInput: 5000, nowT: now } }), 'unattributed');
  // 兼容：无 context 行为与 v0.9.0-m5.6 逐位一致
  assert.equal(classifyMiss({ usage: { input_tokens: 100, cached: 100 }, est: {} }), 'new');
  assert.equal(classifyMiss({ usage: { input_tokens: 100 }, est: {} }), 'unattributed');
});

test('summarize：environment 桶承接 restart/abort（ttl-suspect 归 upstream）', () => {
  const { d, cleanup } = fresh();
  try {
    d.record({ n: 1, usage: { input_tokens: 1000, cached: 800 }, overrideMissKind: 'restart' });
    d.record({ n: 2, usage: { input_tokens: 1000, cached: 800 }, overrideMissKind: 'abort' });
    d.record({ n: 3, usage: { input_tokens: 1000, cached: 800 }, overrideMissKind: 'ttl-suspect' });
    const s = d.summarize();
    assert.equal(s.byOwner.environment, 400, 'restart+abort 归环境桶');
    assert.equal(s.byOwner.upstream, 200, 'ttl-suspect 归上游桶');
  } finally { cleanup(); }
});

test('lastRecord：尾读最近一条遥测，坏行跳过，空文件返回 null', () => {
  const { d, cleanup } = fresh();
  try {
    assert.equal(d.lastRecord(), null, '无文件 → null');
    d.record({ n: 1, usage: { input_tokens: 100, cached: 100 }, provider: 'p1', model: 'm1', boot: 'boot-a' });
    const last = d.lastRecord();
    assert.equal(last.provider, 'p1');
    assert.equal(last.boot, 'boot-a', 'boot 戳入档');
  } finally { cleanup(); }
});