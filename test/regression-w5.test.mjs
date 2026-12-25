// test/regression-w5.test.mjs
// v0.10.4 第 10 批回归钉（深审采纳项）：
//   W33：窗口上界钳 2^21（三处同族：estimate okWin / model-windows validWindow / dsh hostWindow）
//   W34：损坏 JSON 备份重建（校准 .corrupt-<ts> / 学习表重建）
//   W35：校准落盘失败退避 5 分钟
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Estimator } from '../src/estimate.mjs';
import { ModelWindows } from '../src/model-windows.mjs';
import { Store } from '../src/store.mjs';
import { Ledger } from '../src/ledger.mjs';

test('W40：句柄复用——compact 后 append 落 0000 卷（EPERM/写错卷回归）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-w5-fd-'));
  try {
    const store = new Store({ dir });
    const ledger = new Ledger({ store });
    ledger.recordMsg({ id: 'm1', at: 1, tok: 1, content: 'a' });
    ledger.compactNow(); // 关句柄 + 写 0000 + 归档
    ledger.recordMsg({ id: 'm2', at: 2, tok: 1, content: 'b' }); // compact 后 append → 句柄重开
    ledger.compactNow(); // 二次 compact（W40 前 EPERM：0000 被句柄占用）
    ledger.recordMsg({ id: 'm3', at: 3, tok: 1, content: 'c' });
    const events = store.replay().events.filter((e) => e.k === 'msg');
    assert.deepEqual(events.map((e) => e.id), ['m1', 'm2', 'm3'], '两次 compact 后追加不丢不串卷');
    // 归档卷未被污染（句柄若写错卷，0000 重建后旧归档里会混入 post-compact 事件）
    const archive = join(dir, 'archive');
    const archived = existsSync(archive) ? readdirSync(archive, { recursive: true }).filter((f) => String(f).endsWith('.jsonl')) : [];
    for (const f of archived) {
      const txt = readFileSync(join(archive, String(f)), 'utf8');
      assert.ok(!txt.includes('"id":"m2"') && !txt.includes('"id":"m3"'), `归档卷 ${f} 无 post-compact 污染`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const warns = (log) => { const a = []; return { a, log: (lv, m) => a.push(`${lv}:${m}`) }; };

test('W33：窗口上界钳——1e15 级窗口按垃圾走 128K 兜底，不再 fail-open', () => {
  const est = new Estimator({ models: { p: { m: { window: 1e15, output: 8192 } } } });
  const r = est.estimate({ messages: [{ tok: 1000, cls: 'text' }] }, { provider: 'p', model: 'm' });
  assert.equal(r.window, 128000, '天文窗口 → 128K 兜底（usable 有界，水位可触发）');
  assert.equal(r.output, 8192, 'output 兜底保持');
  assert.ok(est.getDegraded().includes('bad-model-entry'), 'degrade 可见化');
  // model-windows 侧：merge 拒绝超上界窗口
  const dir = mkdtempSync(join(tmpdir(), 'wj-w5-'));
  try {
    const h = warns(() => {});
    const mw = new ModelWindows(dir, {}, 1_800_000, h.log);
    mw.warmup({}, 'p', 'm'); // ctx.llm 缺失 → resolve 不产结果，不污染
    // 直接验证 save 的 merge 上界：写一个超上界 entry
    mw.save('p2', 'm2', { window: 1e15, output: 100 });
    const disk = JSON.parse(readFileSync(join(dir, 'models.learned.json'), 'utf8'));
    assert.ok(!disk.p2?.m2?.window, '超上界窗口不入表');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('W34：校准文件损坏——备份 .corrupt-<ts> 后重建（不再被空表静默洗白）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-w5-cal-'));
  try {
    writeFileSync(join(dir, 'models-calib.json'), '{"p":{"m":{"kh', 'utf8'); // 截断 JSON（启动即损坏）
    const est = new Estimator({});
    est.attachCalibFile(join(dir, 'models-calib.json')); // 空 Map + loud
    est.observeUsage({ provider: 'p', model: 'm', usageInputTokens: 1000, estRaw: 900, baseline: 0 });
    const corrupts = readdirSync(dir).filter((f) => f.startsWith('models-calib.json.corrupt-'));
    assert.equal(corrupts.length, 1, '损坏原文已备份（旧实现被空表静默覆盖）');
    const rebuilt = JSON.parse(readFileSync(join(dir, 'models-calib.json'), 'utf8'));
    assert.ok(rebuilt.records && Object.keys(rebuilt.records).length >= 1, '重建后内存校准已落盘');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('W34b：学习表损坏——save 时备份重建（不再永久卡死）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-w5-mw-'));
  try {
    writeFileSync(join(dir, 'models.learned.json'), '{"p": {"m": {"win', 'utf8'); // 截断 JSON
    const mw = new ModelWindows(dir, { built: { bm: { window: 128000 } } }, 1_800_000, (lv, m) => {});
    mw.save('p', 'm', { window: 200000, output: 8000 });
    const corrupts = readdirSync(dir).filter((f) => f.startsWith('models.learned.json.corrupt-'));
    assert.equal(corrupts.length, 1, '损坏原文已备份');
    const rebuilt = JSON.parse(readFileSync(join(dir, 'models.learned.json'), 'utf8'));
    assert.equal(rebuilt.p?.m?.window, 200000, '内存视图重建（本次学习不丢）');
    assert.equal(rebuilt.built?.bm?.window, 128000, '内置表保留');
    // 重建后再 save 正常（不再永久卡死）
    mw.save('p2', 'm2', { window: 300000, output: 8000 });
    const again = JSON.parse(readFileSync(join(dir, 'models.learned.json'), 'utf8'));
    assert.equal(again.p2?.m2?.window, 300000, '重建后写路径恢复正常');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('W35：校准落盘连续失败 ≥2 次后退避——瞬时失败仍下一条补写（两语义调和）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-w5-bk-'));
  try {
    const h = warns(() => {});
    const est = new Estimator({ onWarn: (m) => h.a.push('warn:' + m) });
    // calibFile 指向不存在子目录 → 读盘 ENOENT 正常通过 → tmp 写失败（ENOENT）→ 连续失败
    est.attachCalibFile(join(dir, 'no-such-dir', 'models-calib.json'));
    for (let i = 1; i <= 5; i++) {
      est.observeUsage({ provider: 'p', model: 'm', usageInputTokens: 1000 + i, estRaw: 900, baseline: 0 });
    }
    const failWarns = h.a.filter((w) => w.includes('k̂ 校准落盘失败'));
    // 第 1 条失败（重试窗口）+ 第 2 条失败（触发退避）→ 第 3-5 条退避静默；
    // 瞬时失败（context-consistency「下一样本立即补写」钉）不受影响——仅连续 ≥2 次才退避
    assert.equal(failWarns.length, 2, '5 条连续失败仅前 2 条重试+warn，后 3 条退避（防持续故障刷盘刷屏）');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('W39：学习表形状错（合法 JSON 非对象）——同策略备份重建（旧实现永久停更）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-w5-ty-'));
  try {
    writeFileSync(join(dir, 'models.learned.json'), '["not","an","object"]', 'utf8'); // 合法 JSON 但形状错
    const mw = new ModelWindows(dir, { built: { bm: { window: 128000 } } }, 1_800_000, (lv, m) => {});
    mw.save('p', 'm', { window: 200000, output: 8000 });
    const corrupts = readdirSync(dir).filter((f) => f.startsWith('models.learned.json.corrupt-'));
    assert.equal(corrupts.length, 1, '形状错原文已备份（旧实现 TypeError 永久停更无备份）');
    const rebuilt = JSON.parse(readFileSync(join(dir, 'models.learned.json'), 'utf8'));
    assert.equal(rebuilt.p?.m?.window, 200000, '内存视图重建');
    assert.equal(rebuilt.built?.bm?.window, 128000, '内置表保留');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
