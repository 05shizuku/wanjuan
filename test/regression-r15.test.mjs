// test/regression-r15.test.mjs
// 第 15 轮复审（2026-11-30）修复回归——Lead 全量复审：P1×1 + P2×8 + P3×4
// 本轮发现与修复台账见 docs/复审台账.md「第 15 轮」节
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, utimesSync, statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../src/dsh.mjs';
import { NudgeManager } from '../src/nudge.mjs';
import { LockManager } from '../src/lock.mjs';
import { BlocksManager } from '../src/blocks.mjs';
import { Store } from '../src/store.mjs';
import { estimateTok } from '../src/tokenizer.mjs';

// 与 dsh.test.mjs 同款宿主假环境（handler 签名：单参 = event 即 a0 形态）
function freshCtx(dir) {
  const registered = [];
  const eventHandlers = {};
  const waterHandlers = {};
  const ctx = {
    dshHome: dir,
    effect: (fn) => fn(),
    on: (evt, fn) => { eventHandlers[evt] = fn; },
    waterfall: (evt, fn) => { waterHandlers[evt] = fn; },
    tools: { register: (def) => registered.push(def) },
    connection: { on: () => {} },
    tokenMeter: { measure: () => ({}), estimateMessage: () => 0 },
    logger: { info: () => {}, warn: () => {} },
  };
  return { ctx, registered, eventHandlers, waterHandlers };
}

// ---------- R15-P2-5：nudge 降频 key 按起点 ----------

test('R15-P2-5：nudge 降频 key 按起点——碎块候选终点滑动不再重置降频状态', () => {
  const nudge = new NudgeManager();
  // 碎块候选：终点每轮滑动（旧 key start-end → 每轮都是新 key，3-strike 永不生效）
  nudge.recordReject(['a1', 'z-old'], 1);
  nudge.recordReject(['a1', 'z-mid'], 2);
  nudge.recordReject(['a1', 'z-new'], 3);
  assert.equal(nudge.shouldNudge(['a1', 'z-any'], 4), false, '同起点跨轮累计 3 次拒绝 → 降频');
  assert.equal(nudge.shouldNudge(['a1', 'z-any'], 7), true, '降频窗口（3 轮）过后放行');
  assert.equal(nudge.rangeStates.size, 1, '旧终点 key 不再无限累积');
});

// ---------- R15-P2-6：nudge 渲染上限 ----------

test('R15-P2-6：nudge 消息渲染上限——多候选只展示前 8 个并披露剩余', () => {
  const nudge = new NudgeManager({ minSize: 1000, tailKeepTok: 0 });
  const msgs = Array.from({ length: 57 }, (_, i) => ({ id: `m${String(i).padStart(2, '0')}`, tok: 1000 }));
  const cands = nudge.findCandidates(msgs); // 每条 1000 ≥ minSize → 57 个候选（真机「57 个区间」形态）
  const msg = nudge.buildNudgeMessage(cands, 1);
  assert.ok(msg, '前置：候选未全被降频');
  assert.equal((msg.content.match(/^- 区间 /gm) || []).length, 8, '只渲染前 8 个候选');
  assert.ok(msg.content.includes('另有 49 个候选区间'), '截断披露（49 = 57 - 8）');
  assert.ok(msg.tok < 4000, `nudge 消息 token 有上限（实际 ${msg.tok}，旧行为约 3000+ 仅区间行）`);
  // 8 个以内不触发截断披露
  const small = nudge.buildNudgeMessage(cands.slice(0, 3), 2);
  assert.ok(!small.content.includes('另有'), '未超上限不披露');
});

// ---------- R15-P2-3：accept 只清命中候选 ----------

test('R15-P2-3：wj_compress 只清命中的候选——未命中候选的 reject 状态保留', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-r15-accept-'));
  try {
    const { ctx, eventHandlers } = freshCtx(dir);
    ctx.compaction = { compactRegion: async () => ({ ok: true }) };
    apply(ctx, { dir, shadowMode: false });
    for (let i = 1; i <= 30; i++) {
      eventHandlers['session/event']({ type: 'user/message', sessionId: 's1', seq: i, time: 1000 + i,
        data: { id: `u${String(i).padStart(2, '0')}`, role: 'user', content: `m${i}`, tok: i <= 6 ? 20_000 : 10 } });
    }
    ctx._wj._lastRealInput.set('s1', { input: 110_000, t: Date.now() }); // 110K/119808 ≈ 91.8% → nudge 档
    eventHandlers['session/event']({ type: 'turn/end', sessionId: 's1', seq: 999, time: 9999, data: { turn: 5 } });
    const pending = ctx._wj._pendingNudge.get('s1');
    assert.ok(pending && pending.candidates.length >= 2, '前置：多候选 pending 已产出');
    const nudge = ctx._wj.getOrCreate('s1').wj.nudge;
    for (const c of pending.candidates) nudge.recordReject(c.range, 4);
    await ctx._wj._preStepHandler({ agent: { id: 's1' }, turn: 5 }, async () => ({ messages: [{ id: 'm' }] }));
    const first = pending.candidates[0];
    const out = await ctx._wj._toolCompress({ ids: [...new Set([first.range[0], first.range[1]])], summary: '只接受第一个候选' });
    assert.ok(out.includes('✅'), '折叠成功');
    assert.equal(nudge.rangeStates.has(String(first.range[0])), false, '命中候选已清账');
    assert.equal(nudge.rangeStates.size, pending.candidates.length - 1, '未命中候选 reject 状态全部保留');
    assert.ok(ctx._wj.logs.some((l) => l.msg.includes('1/') && l.msg.includes('个候选')), 'accept 日志披露命中比例');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------- R15-P2-1 + P2-4：calib 节流 + 降级标记同记录 ----------

test('R15-P2-1/P2-4：calib 60s 节流生效 + observeUsage 降级标记落进同一条记录', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-r15-calib-'));
  try {
    // 预置会话 calib.json：baseline=10 —— 首观测 input 10000 → rawGap 上行 EMA 至 ~1008 →
    // residual/estRaw ≈ 1798 > 5 → clipped（标记产生点）；第二次观测回归正常不 clip
    writeFileSync(join(dir, 'calib.json'), JSON.stringify({ baseline: { baseline: 10, t: 1 }, lastRealInput: null }), 'utf8');
    const { ctx, eventHandlers } = freshCtx(dir);
    apply(ctx, { dir, shadowMode: false });
    const usageEvent = (i, input) => ({ type: 'assistant/message', sessionId: 's1', seq: i, time: i,
      data: { message: { id: `a${i}`, role: 'assistant', content: `回复${i}`, tok: 5, source: { provider: 'p', model: 'm' } },
        usage: { inputTokens: input, cacheReadTokens: 0 } } });
    // 本次输出不再算入 prompt，显式提供 5 tok 的输入以触发同一裁剪分支。
    eventHandlers['session/event']({ type: 'user/message', sessionId: 's1', seq: 0, time: 0,
      data: { id: 'u', role: 'user', content: '输入', tok: 5 } });
    eventHandlers['session/event'](usageEvent(1, 10_000));
    const calibPath = join(ctx._wj.getOrCreate('s1').sid, 'calib.json');
    assert.ok(ctx._wj._calibSavedAt.has('s1'), '节流状态挂在实例上（R15-P2-1：旧写法写入即弃）');
    const mt1 = statSync(calibPath).mtimeMs;
    eventHandlers['session/event'](usageEvent(2, 100)); // 60s 内
    const mt2 = statSync(calibPath).mtimeMs;
    assert.equal(mt1, mt2, '60s 节流生效——第二次请求不落盘（旧 bug：每次请求都写）');
    const past = new Date(Date.now() - 120_000);
    utimesSync(calibPath, past, past);
    ctx._wj._calibSavedAt.set('s1', Date.now() - 61_000);
    eventHandlers['session/event'](usageEvent(3, 100));
    assert.ok(statSync(calibPath).mtimeMs > past.getTime(), '节流过期后恢复落盘');
    // 同记录降级（R15-P2-4：observeUsage 前移到 record 之前 + 消费即清）
    const recs = readFileSync(join(ctx._wj.getOrCreate('s1').sid, 'requests.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(recs[0].degraded.includes('khat-observed-clipped'), 'clipped 标记落进产生它的那条记录');
    assert.equal(recs[1].degraded.includes('khat-observed-clipped'), false, '标记消费即清，不粘进后续记录');
    assert.equal(recs[2].degraded.includes('khat-observed-clipped'), false, '正常样本不再误带历史标记');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------- R15-P1-1：wj_decompress 预算闸门 ----------

test('R15-P1-1：wj_decompress 预算闸门——超预算显式截断并指路 file 模式', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-r15-dec-'));
  try {
    const { ctx, registered } = freshCtx(dir);
    ctx.compaction = { compactRegion: async () => ({ ok: true }) };
    apply(ctx, { dir, shadowMode: false });
    ctx._wj._currentSessionId = 's1';
    const wj = ctx._wj.getOrCreate('s1').wj;
    for (let i = 1; i <= 40; i++) wj.ledger.recordMsg({ id: `m${i}`, at: i, tok: 1000, content: 'x'.repeat(4000), seq: i });
    const blockId = wj.compressor.compress({ ids: Array.from({ length: 40 }, (_, i) => `m${i + 1}`), summary: 's', sumTok: 3 });
    const t = registered.find((x) => x.name === 'wj_decompress');
    const res = await t.handler({ blockId });
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.截断, true, '应显式标记截断');
    assert.equal(parsed.恢复条数, 23, '24 条纯正文正好 24K，加入 JSON 包装后只能容纳 23 条');
    assert.ok(estimateTok(res.content[0].text) <= 24_000, '完整交付文本不超预算');
    assert.equal(parsed.未返回条数, 17);
    assert.ok(String(parsed.说明).includes('预算截断') && String(parsed.说明).includes('file'), '截断披露 + file 模式逃生口');
    assert.deepEqual(parsed.原文.map(m => m.id), Array.from({ length: 23 }, (_, i) => 'm' + (i + 1)));
    assert.ok(String(parsed.说明).includes('档案'), '档案免责声明保留（v0.8.2）');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('R15-P1-1：预算内不截断——小块返回全量且无截断标记', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-r15-dec2-'));
  try {
    const { ctx, registered } = freshCtx(dir);
    ctx.compaction = { compactRegion: async () => ({ ok: true }) };
    apply(ctx, { dir, shadowMode: false });
    ctx._wj._currentSessionId = 's1';
    const wj = ctx._wj.getOrCreate('s1').wj;
    for (let i = 1; i <= 3; i++) wj.ledger.recordMsg({ id: `m${i}`, at: i, tok: 5, content: `内容${i}`, seq: i });
    const blockId = wj.compressor.compress({ ids: ['m1', 'm2', 'm3'], summary: 's', sumTok: 3 });
    const t = registered.find((x) => x.name === 'wj_decompress');
    const parsed = JSON.parse((await t.handler({ blockId })).content[0].text);
    assert.equal(parsed.截断, undefined, '预算内无截断标记');
    assert.equal(parsed.恢复条数, 3);
    assert.equal(parsed.未返回条数, undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------- R15-P2-2 + P2-4b：紧急折叠批间隔离与最小收益门 ----------

test('R15-P2-2：紧急折叠批间隔离——单批毒丸（循环引用抛错）不卡死后续批次', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-r15-poison-'));
  try {
    const { ctx, eventHandlers } = freshCtx(dir);
    apply(ctx, { dir, shadowMode: false });
    // 毒丸 = 单条消息原文超 raw 上限（16MiB）——真实可触发形态（巨量工具输出），
    // writeRaw 抛 RAW_TOO_LARGE。循环引用不可用：账本入账阶段的 stringify 就会拒绝，到不了 writeRaw。
    const poisonContent = 'x'.repeat(17 * 1024 * 1024);
    for (let i = 1; i <= 45; i++) {
      const poison = i === 1;
      eventHandlers['session/event']({ type: 'user/message', sessionId: 's1', seq: i, time: i,
        data: { id: `u${String(i).padStart(2, '0')}`, role: 'user',
          content: poison ? poisonContent : `m${i}`, tok: poison ? 99_000 : (i <= 25 ? 20_000 : 10) } });
    }
    ctx._wj._lastRealInput.set('s1', { input: 190_000, t: Date.now() }); // 190K/119808 ≈ 158.6% → emergency
    eventHandlers['session/event']({ type: 'turn/end', sessionId: 's1', seq: 999, time: 9999, data: { turn: 1 } });
    const wj = ctx._wj.getOrCreate('s1').wj;
    const active = wj.ledger.getActiveMessages().map((m) => m.id);
    assert.ok(active.includes('u01'), '毒丸消息保持活跃（批 1 失败不丢数据）');
    assert.ok(!active.includes('u02') && !active.includes('u25'), '后续批次正常折叠（旧 bug：批 1 抛错即中断全循环）');
    assert.equal(wj.ledger.listBlocks().length, 5, '批 2-6 折叠为 5 块');
    assert.ok(ctx._wj.logs.some((l) => l.msg.includes('批 1/6 失败')), '单批失败 loud');
    assert.ok(ctx._wj.logs.some((l) => l.msg.includes('部分失败（1/6 批）')), '聚合报告（1/6 批）');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('R15-P2-4b：紧急折叠最小收益门——可折区间太小时跳过并兜底提示', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-r15-gain-'));
  try {
    const { ctx, eventHandlers } = freshCtx(dir);
    apply(ctx, { dir, shadowMode: false });
    for (let i = 1; i <= 30; i++) {
      eventHandlers['session/event']({ type: 'user/message', sessionId: 's1', seq: i, time: i,
        data: { id: `u${String(i).padStart(2, '0')}`, role: 'user', content: `m${i}`, tok: 10 } });
    }
    ctx._wj._lastRealInput.set('s1', { input: 190_000, t: Date.now() }); // emergency
    eventHandlers['session/event']({ type: 'turn/end', sessionId: 's1', seq: 999, time: 9999, data: { turn: 1 } });
    const wj = ctx._wj.getOrCreate('s1').wj;
    assert.equal(wj.ledger.listBlocks().length, 0, 'toFold 仅 100 tok < 8K 门限——不折（折了净收益为负）');
    assert.ok(ctx._wj.logs.some((l) => l.msg.includes('收益不足')), '收益门 loud');
    assert.ok(ctx._wj.logs.some((l) => l.msg.includes('强折跳过')), '全部批次跳过时兜底提示');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------- R15-P2-7：根锁空锁自愈 ----------

test('R15-P2-7：陈旧空锁自愈——0 字节超 10s 判崩溃遗留删除重试；新鲜空锁保持宁可只读', () => {
  const base = mkdtempSync(join(tmpdir(), 'wj-r15-lock-'));
  try {
    const lockPath = join(base, 'wanjuan.lock');
    // 场景 1：陈旧空锁（create 后崩溃/写失败遗留）→ 自愈并取得锁
    writeFileSync(lockPath, '', 'utf8');
    const past = new Date(Date.now() - 60_000);
    utimesSync(lockPath, past, past);
    const l1 = new LockManager({ dir: base, bootId: 't1', readRetryMs: 1 });
    l1.acquire();
    assert.equal(l1.acquired, true, '陈旧空锁应自愈并取得锁');
    assert.equal(l1.readOnly, false);
    // 场景 2：新鲜空锁（疑似 create→write 之间的半截态）→ 保守只读（冻结语义不变）
    unlinkSync(lockPath);
    writeFileSync(lockPath, '', 'utf8'); // mtime = now
    const l2 = new LockManager({ dir: base, bootId: 't2', readRetryMs: 1 });
    l2.acquire();
    assert.equal(l2.acquired, false, '新鲜空锁不可判定 → 宁可只读');
    assert.equal(l2.readOnly, true);
    assert.equal(l2.reason, 'lock-unreadable');
  } finally { rmSync(base, { recursive: true, force: true }); }
});

// ---------- R15-P3-3：readRaw rawRef 越界防护 ----------

test('R15-P3-3：readRaw rawRef 越界防护——目录外引用一律拒绝，目录内自定义 rawRef 允许', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-r15-raw-'));
  try {
    const bm = new BlocksManager({ store: new Store({ dir }) });
    bm.writeRaw('b1', [{ id: 'm1', content: 'x' }]);
    assert.deepEqual(bm.readRaw('b1'), [{ id: 'm1', content: 'x' }], '默认路径不受影响');
    assert.deepEqual(bm.readRaw('b9', 'block.b1.raw.jsonl'), [{ id: 'm1', content: 'x' }], '目录内自定义 rawRef 允许（R13-P2-2 语义）');
    assert.throws(() => bm.readRaw('b1', '../outside.jsonl'), /rawRef 越界/, '.. 越界拒绝（正斜杠两平台都是分隔符）');
    if (process.platform === 'win32') {
      assert.throws(() => bm.readRaw('b1', '..\\..\\evil.jsonl'), /rawRef 越界/, 'Windows 形态越界拒绝');
    } else {
      // POSIX：反斜杠是合法文件名字符，路径解析不越界——守卫正确放行，文件不存在则 RAW_MISSING（语义正确而非漏洞）
      assert.throws(() => bm.readRaw('b1', '..\\..\\evil.jsonl'), /原文缺失/, 'POSIX：反斜杠按普通文件名处理');
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------- R15-P3-4：tokenizer text/thinking 并存 ----------

test('R15-P3-4：tokenizer——text 与 thinking 并存的块两轴都计', () => {
  const both = [{ type: 'reasoning', thinking: '思'.repeat(100), text: '答'.repeat(100) }];
  const textOnly = [{ type: 'reasoning', text: '答'.repeat(100) }];
  const thinkOnly = [{ type: 'reasoning', thinking: '思'.repeat(100) }];
  // 本质断言：合并块的估算必须大于任何单轴（旧 else-if 链下 both ≡ textOnly，thinking 被漏）
  assert.ok(estimateTok(both) > estimateTok(textOnly), 'thinking 轴计入（旧实现两值相等）');
  assert.ok(estimateTok(both) > estimateTok(thinkOnly), 'text 轴计入');
  // 数值合理性：两轴并存 ≈ 分段之和（ceil 不叠加性允许 ±2 浮点差）
  const segSum = estimateTok('思'.repeat(100)) + estimateTok('答'.repeat(100));
  assert.ok(Math.abs(estimateTok(both) - segSum) <= 2, `合并估算应接近分段和（${estimateTok(both)} vs ${segSum}）`);
  // 单字段行为不变
  assert.equal(estimateTok([{ type: 'text', text: '答'.repeat(100) }]), estimateTok('答'.repeat(100)), 'text 单字段不变');
  assert.equal(estimateTok(thinkOnly), estimateTok('思'.repeat(100)), '纯 thinking 行为不变（v0.7.5 修复保持）');
});

// ---------- R15-P2-3b：pre-step 跨会话泄漏 ----------

test('R15-P2-3b：pre-step 不跨会话捡 pending——payload 有身份时只查显式 key', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-r15-leak-'));
  try {
    const { ctx } = freshCtx(dir);
    apply(ctx, { dir, shadowMode: false });
    ctx._wj._currentSessionId = 'B';
    ctx._wj._pendingNudge.set('B', {
      message: { id: 'n', cls: 'sys', tok: 1, content: 'B 的压缩建议' },
      turn: 5, candidateIds: [], candidates: [],
    });
    // A 的 pre-step（A 无 pending）：不注入、B 的 pending 原样保留
    const r1 = await ctx._wj._preStepHandler({ agent: { id: 'A' }, turn: 6 }, async () => ({ messages: [{ id: 'm' }] }));
    assert.equal(r1.messages.length, 1, 'A 的 pre-step 不捡 B 的 pending（跨会话泄漏根绝）');
    assert.equal(ctx._wj._pendingNudge.has('B'), true, 'B 的 pending 保留，等 B 自己的 pre-step');
    // payload 无身份（测试直调形态）：_currentSessionId 兜底语义保留（v0.7.7 原行为）
    const r2 = await ctx._wj._preStepHandler({ turn: 6 }, async () => ({ messages: [{ id: 'm' }] }));
    assert.equal(r2.messages.length, 2, '无身份 payload 仍走 _currentSessionId 兜底');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
