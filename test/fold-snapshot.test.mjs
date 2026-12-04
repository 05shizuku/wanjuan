// test/fold-snapshot.test.mjs
// v0.9.0-m5.8（根修⑥）fold 快照回归：stub 获得 tok/at/seq、旧格式兼容、保险丝、token 守恒
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Ledger } from '../src/ledger.mjs';
import { BlocksManager } from '../src/blocks.mjs';
import { Compressor } from '../src/compress.mjs';
import { Restorer } from '../src/restore.mjs';

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'wj-snap-'));
  const store = new Store({ dir });
  const ledger = new Ledger({ store });
  const blocks = new BlocksManager({ store });
  const compressor = new Compressor({ ledger, blocks });
  return { dir, store, ledger, blocks, compressor, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('fold 快照：重放物化的 stub 携带 tok/at/seq（根修⑥）', () => {
  const { store, ledger, blocks, compressor, cleanup } = fresh();
  try {
    ledger.recordMsg({ id: 'u1', tok: 120, at: 1732789200000, seq: 41, content: 'x' });
    ledger.recordMsg({ id: 'a1', tok: 80, at: 1732789201000, seq: 42, content: 'y' });
    compressor.compress({ ids: ['u1', 'a1'], summary: 's' });
    // 新 Ledger 重放（模拟重启后压缩流重放）
    const l2 = new Ledger({ store });
    const stub1 = l2.messages.get('u1');
    assert.equal(stub1.status, 'folded');
    assert.equal(stub1.ev.tok, 120, 'tok 快照回填');
    assert.equal(stub1.ev.at, 1732789200000, 'at 快照回填');
    assert.equal(stub1.ev.seq, 41, 'seq 快照回填');
    const stub2 = l2.messages.get('a1');
    assert.equal(stub2.ev.tok, 80);
    assert.equal(stub2.ev.seq, 42);
    // 块携带 stubs（跨压缩透传）
    assert.equal(l2.blocks.get('b1').stubs.length, 2);
  } finally { cleanup(); }
});

test('fold 快照：旧格式 fold（无 stubs）重放行为不变', () => {
  const { store, cleanup } = fresh();
  try {
    store.append({ k: 'fold', block: 'b1', ids: ['x1'], range: ['x1', 'x1'], srcTok: 1, sumTok: 1, tier: 1, rawRef: 'r' });
    const l = new Ledger({ store });
    const m = l.messages.get('x1');
    assert.equal(m.status, 'folded');
    assert.equal(m.ev.tok, undefined, '旧格式 stub 不补值');
    assert.equal(m.ev.seq, undefined);
    assert.equal(m.ev.at, undefined);
    assert.equal(l.getDegraded().length, 0);
  } finally { cleanup(); }
});

test('fold 快照：unfold 后快照值保留，再折叠不丢', () => {
  const { store, ledger, blocks, compressor, cleanup } = fresh();
  try {
    ledger.recordMsg({ id: 'u1', tok: 120, at: 1732789200000, seq: 41, content: 'x' });
    compressor.compress({ ids: ['u1'], summary: 's1' });
    ledger.recordUnfold({ block: 'b1', why: 'repair' });
    const m = ledger.messages.get('u1');
    assert.equal(m.status, 'active');
    assert.equal(m.ev.tok, 120, 'unfold 后快照值保留在消息上');
    // 再折叠：快照从当前消息重建
    compressor.compress({ ids: ['u1'], summary: 's2' });
    const l2 = new Ledger({ store });
    assert.equal(l2.messages.get('u1').ev.tok, 120, '再折叠后快照不丢');
  } finally { cleanup(); }
});

test('fold 快照：2 万条保险丝——不带 stubs + degraded 记账（字节防膨胀）', () => {
  const { store, ledger, blocks, compressor, cleanup } = fresh();
  try {
    const ids = [];
    for (let i = 0; i < 20_001; i++) {
      const id = `m${String(i).padStart(6, '0')}`;
      ledger.recordMsg({ id, tok: 1, at: i + 1 });
      ids.push(id);
    }
    compressor.compress({ ids, summary: 'huge' });
    assert.ok(ledger.getDegraded().includes('stub-snapshot-skipped'), '保险丝触发记 degrade');
    const l2 = new Ledger({ store });
    assert.equal(l2.messages.get('m000000').ev.tok, undefined, '超限折叠未带快照');
  } finally { cleanup(); }
});

test('fold 快照：压缩前后 token 守恒（不变式）', () => {
  const { ledger, blocks, compressor, cleanup } = fresh();
  try {
    ledger.recordMsg({ id: 'u1', tok: 120, at: 1, seq: 1, content: 'x' });
    ledger.recordMsg({ id: 'u2', tok: 80, at: 2, seq: 2, content: 'y' });
    const before = ledger.getActiveMessages().reduce((s, m) => s + (m.tok ?? 0), 0);
    compressor.compress({ ids: ['u1', 'u2'], summary: 's' });
    const inv = ledger.assertInvariants();
    assert.equal(inv.totalTok, before, '叶子块 srcTok + 活跃 tok 守恒');
  } finally { cleanup(); }
});

// ===== 复审 F4 补强 =====

test('fold 快照：mut 后折叠取突变后值（F4-d）', () => {
  const { store, ledger, blocks, compressor, cleanup } = fresh();
  try {
    ledger.recordMsg({ id: 'u1', tok: 100, at: 1, seq: 1, content: 'v1' });
    ledger.recordMut({ id: 'u1', at: 2, bytes: 3, content: 'v2', tok: 77 });
    compressor.compress({ ids: ['u1'], summary: 's' });
    const l2 = new Ledger({ store });
    assert.equal(l2.messages.get('u1').ev.tok, 77, '快照取突变后 tok');
  } finally { cleanup(); }
});

test('fold 快照：恰好 20000 条边界——携带快照（F4-a）', () => {
  const { store, ledger, blocks, compressor, cleanup } = fresh();
  try {
    const ids = [];
    for (let i = 0; i < 20_000; i++) {
      const id = `m${String(i).padStart(6, '0')}`;
      ledger.recordMsg({ id, tok: 1, at: i + 1 });
      ids.push(id);
    }
    compressor.compress({ ids, summary: 'boundary' });
    assert.ok(!ledger.getDegraded().includes('stub-snapshot-skipped'), '边界内不触发保险丝');
    const l2 = new Ledger({ store });
    assert.equal(l2.messages.get('m000000').ev.at, 1, 'at 快照在边界内正常携带');
    assert.equal(l2.messages.get('m000000').ev.seq, undefined, '消息无 seq 不回填（白名单语义）');
  } finally { cleanup(); }
});

test('fold 快照：块级 stubs 跨两次压缩透传（F4-c）', () => {
  const { store, ledger, blocks, compressor, cleanup } = fresh();
  try {
    ledger.recordMsg({ id: 'u1', tok: 10, at: 1, seq: 1, content: 'x' });
    compressor.compress({ ids: ['u1'], summary: 's' });
    ledger.compactNow();
    ledger.compactNow();
    assert.equal(ledger.blocks.get('b1').stubs.length, 1, '两次压缩后 stubs 仍在');
    assert.equal(ledger.blocks.get('b1').stubs[0].tok, 10);
    const l2 = new Ledger({ store });
    assert.equal(l2.messages.get('u1').ev.tok, 10, '重放仍回填');
  } finally { cleanup(); }
});

test('随机事件序列不变式（设计稿测试计划 4，确定性种子）', () => {
  const { ledger, blocks, compressor, cleanup } = fresh();
  try {
    let seed = 42;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    let msgN = 0, blockN = 0;
    for (let round = 0; round < 200; round++) {
      const r = rnd();
      if (r < 0.5) {
        const id = `m${msgN++}`;
        ledger.recordMsg({ id, tok: Math.ceil(rnd() * 10), at: round + 1, seq: round + 1, content: 'c' + round });
      } else if (r < 0.65) {
        const actives = ledger.getActiveMessages();
        if (actives.length > 0) {
          const m = actives[Math.floor(rnd() * actives.length)];
          try { ledger.recordMut({ id: m.id, at: round + 1, bytes: 1, content: 'mut' + round, tok: Math.ceil(rnd() * 10) }); } catch {}
        }
      } else if (r < 0.85) {
        const actives = ledger.getActiveMessages();
        if (actives.length >= 2) {
          const take = Math.min(actives.length, 2 + Math.floor(rnd() * 3));
          const ids = actives.slice(0, take).map((m) => m.id);
          try {
            blockN += 1;
            compressor.compress({ ids, summary: 'b' + blockN });
          } catch {}
        }
      } else if (r < 0.95) {
        const leaf = ledger.listBlocks().filter((b) => !b.promotedInto);
        if (leaf.length > 0) {
          try { ledger.recordUnfold({ block: leaf[0].id, why: 'repair' }); } catch {}
        }
      } else {
        try { ledger.compactNow(); } catch {}
      }
      const inv = ledger.assertInvariants(); // 每轮不变式全查（违反即抛）
      assert.ok(Number.isFinite(inv.totalTok), `round ${round} totalTok 有限（无 NaN 污染）`);
    }
  } finally { cleanup(); }
});

// ===== v0.9.0-m5.9：F1 content 轴回灌 =====

test('F1：物化 stub unfold 后 content 回灌，再折叠 raw 恢复完整原文（P2 轴修复）', () => {
  const { store, ledger, blocks, compressor, cleanup } = fresh();
  try {
    ledger.recordMsg({ id: 'u1', tok: 120, at: 1, seq: 1, cls: 'text', gen: 0, bytes: 12, content: '原始内容' });
    compressor.compress({ ids: ['u1'], summary: 's' });
    ledger.compactNow(); // stub 物化（快照三有：tok/at/seq，无 content）
    assert.equal(ledger.messages.get('u1').ev.content, undefined, '前置：物化 stub 无 content');
    // wj_unfold 修复路径 → 从 raw 回灌内存 ev
    //（v0.10.1：decompress context 改为档案只读、不再 unfold；F1 回灌管线的需求方
    // 是 wj_unfold——这里按其真实路径触发：recordUnfold + enrichFromRaw）
    const restorer = new Restorer({ ledger, blocks });
    const msgs = restorer.decompress('b1', 'context'); // 只读调阅：取 raw 不扰动账本
    assert.equal(ledger.messages.get('u1').status, 'folded', '前置：调阅不改变折叠状态');
    ledger.recordUnfold({ block: 'b1', why: 'repair' });
    restorer.enrichFromRaw(msgs);
    assert.equal(msgs.length, 1);
    const m = ledger.messages.get('u1');
    assert.equal(m.status, 'active');
    assert.equal(m.ev.content, '原始内容', 'content 已从 raw 回灌');
    assert.equal(m.ev.bytes, 12, 'bytes 回灌');
    assert.equal(m.ev.cls, 'text', 'cls 回灌');
    assert.equal(m.ev.gen, 0, 'gen 回灌（复审 R6-P3-③）');
    // 再折叠 → 新块 raw 含完整原文行（F1 的实际危害消除）
    compressor.compress({ ids: ['u1'], summary: 's2' });
    const rawLines = readFileSync(join(store.dir, 'block.b2.raw.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rawLines[0].content, '原始内容', '新块 raw 恢复 content 轴');
    // 只补缺失不覆盖：真实值不被 raw 旧值冲掉
    assert.equal(m.ev.tok, 120, '快照 tok 不被回灌覆盖');
    // 覆盖反例（复审 R6-P3-③，直接调公开方法）：已有值不被 raw 冲掉
    m.ev.content = '已有值';
    restorer.enrichFromRaw(msgs); // msgs 即本块 rawMsgs（排序后同对象集）
    assert.equal(m.ev.content, '已有值', '回灌只补缺失，不覆盖');
  } finally { cleanup(); }
});

// ===== v0.9.0-m5.12（B-P2-9 裁决落地）：readRaw tolerant 模式 =====

test('readRaw tolerant：坏行跳过计数不中断，strict 默认保持 loud（B-P2-9）', () => {
  const { store, ledger, blocks, compressor, cleanup } = fresh();
  try {
    ledger.recordMsg({ id: 'u1', tok: 10, at: 1, seq: 1, content: 'good-1' });
    ledger.recordMsg({ id: 'u2', tok: 20, at: 2, seq: 2, content: 'good-2' });
    compressor.compress({ ids: ['u1', 'u2'], summary: 's' });
    // 人工污染：往 raw 中间插一行坏行
    const rawPath = join(store.dir, 'block.b1.raw.jsonl');
    const lines = readFileSync(rawPath, 'utf8').split('\n');
    lines.splice(1, 0, '{这行是坏的');
    writeFileSync(rawPath, lines.join('\n'), 'utf8');
    // strict（默认）：loud 抛错
    assert.throws(() => blocks.readRaw('b1'), /第 2 行不可解析/, 'strict 默认 loud');
    // tolerant：跳过坏行返回好行 + 计数/warn 可观测（R12-P3-1/4）
    const warns = [];
    const origWarn = console.warn;
    console.warn = (m) => warns.push(String(m));
    let out;
    try { out = blocks.readRaw('b1', undefined, { tolerant: true }); } finally { console.warn = origWarn; }
    assert.equal(out.length, 2, '好行全部返回');
    assert.equal(out[0].content, 'good-1');
    assert.equal(out[1].content, 'good-2');
    assert.equal(blocks.lastReadBadLines, 1, '坏行计数暴露给调用方（R12-P3-4）');
    assert.equal(warns.filter((w) => w.includes('1 行损坏')).length, 1, 'warn 汇总一次（R12-P3-4）');
    // RAW_MISSING 与 tolerant 无关（R12-P3-4：existsSync 先于容错逻辑）
    assert.throws(() => blocks.readRaw('bX', undefined, { tolerant: true }), /原文缺失/, 'RAW_MISSING 先于 tolerant');
  } finally { cleanup(); }
});

// ===== v0.9.0-m5.14（R13-P3-8 收口）：raw 尺寸上限 =====

test('writeRaw：超 rawMaxBytes 写前拒绝（tmp 都不建），compress 清理链完整（R13-P3-8）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wj-snap-'));
  const store = new Store({ dir });
  const ledger = new Ledger({ store });
  const blocks = new BlocksManager({ store, rawMaxBytes: 600 }); // 注入小上限
  const compressor = new Compressor({ ledger, blocks });
  try {
    ledger.recordMsg({ id: 'u1', tok: 10, at: 1, seq: 1, content: 'x'.repeat(300) });
    ledger.recordMsg({ id: 'u2', tok: 10, at: 2, seq: 2, content: 'y'.repeat(300) });
    ledger.recordMsg({ id: 'u3', tok: 10, at: 3, seq: 3, content: 'z'.repeat(300) });
    assert.throws(
      () => compressor.compress({ ids: ['u1', 'u2', 'u3'], summary: 's' }),
      (e) => e.code === 'RAW_TOO_LARGE' && /分批/.test(e.message),
      '超限 loud 拒绝并指引分批'
    );
    // 压缩失败清理链：raw/tmp/meta 均无残留，账本无 fold 事件
    assert.equal(existsSync(join(dir, 'block.b1.raw.jsonl')), false, 'raw 未落盘');
    assert.equal(existsSync(join(dir, 'block.b1.json')), false, 'meta 未落盘');
    assert.equal(existsSync(join(dir, 'block.b1.raw.jsonl.tmp')), false, '无 tmp 残留');
    assert.equal(ledger.blocks.size, 0, '账本无块');
    assert.equal(ledger.getActiveMessages().length, 3, '消息保持活跃（可分批重试）');
    // 小批量正常路径不受影响（b1 已被失败尝试消费——id 跳号可接受，撞号不可）
    const b2 = compressor.compress({ ids: ['u1'], summary: 'small-ok' });
    assert.equal(b2, 'b2', '小批量正常折叠');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('fold 快照：fold 事件 stubs 不携带 content（设计红线：content 只进 raw，复审 R6-P3-③）', () => {
  const { store, ledger, blocks, compressor, cleanup } = fresh();
  try {
    ledger.recordMsg({ id: 'u1', tok: 120, at: 1, seq: 1, content: '机密原文' });
    compressor.compress({ ids: ['u1'], summary: 's' });
    const foldEv = store.replay().events.find((e) => e.k === 'fold');
    assert.ok(Array.isArray(foldEv.stubs), '前置：快照在事件上');
    assert.equal(foldEv.stubs[0].content, undefined, '红线：content 不进账本事件（只进 raw）');
    assert.equal(foldEv.stubs[0].tok, 120, '白名单三轴在');
  } finally { cleanup(); }
});
