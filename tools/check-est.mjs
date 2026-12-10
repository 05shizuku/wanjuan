import { readFileSync, existsSync } from 'node:fs';

// v0.9.0-m5.6（复审 C-P1-3）：路径参数化（原先硬编码作者机器绝对路径，任何其他环境不可用）；
// 逐行跳坏行（对齐 diagnose.readAll 语义）；t/khat 缺失不再崩。
const f = process.argv[2];
if (!f || !existsSync(f)) {
  console.error('用法: node tools/check-est.mjs <requests.jsonl 路径>');
  process.exit(1);
}
const lines = readFileSync(f, 'utf8').split('\n').filter(Boolean);
const rows = [];
for (const line of lines) {
  // 复审 R11（片D P3）：对象类型守卫对齐 diagnose.readAll R10 硬化——标量/数组行不再计入记录
  try {
    const o = JSON.parse(line);
    if (o && typeof o === 'object' && !Array.isArray(o)) rows.push(o);
  } catch {}
}
console.log('总记录数:', rows.length, `(跳过坏行 ${lines.length - rows.length})`);
if (rows.length === 0) process.exit(0);

// 复审 R10（片D2 ⑤）：khat null/'' 不再经 Number() 折算为 0 显示——缺失显 '?'（C-P3-15 口径）
// 复审 R11（片D wf ⑤）：t 巨大有限值（|t|>8.64e15）同款范围守卫（toISOString 抛 RangeError）
const okT = (t) => Number.isFinite(t) && Math.abs(t) <= 8.64e15;
const fmt = (i, r) => `[${i}] t=${okT(r.t) ? new Date(r.t).toISOString() : '?'} input=${r.input} estBy=${r.estBy} khat=${(r.khat == null || r.khat === '' || !Number.isFinite(Number(r.khat))) ? '?' : Number(r.khat)}`;

console.log('--- 前 5 条 ---');
rows.slice(0, 5).forEach((r, i) => console.log(fmt(i, r)));

console.log('--- 后 5 条 ---');
const n = rows.length;
const start = Math.max(0, n - 5); // 复审 R10（片D ④）：记录<5 时负索引标签错位
rows.slice(-5).forEach((r, i) => console.log(fmt(start + i, r)));

// 中间抽样：每 10% 一条
console.log('--- 中间抽样（每 ~10%）---');
const step = Math.max(1, Math.floor(rows.length / 10));
for (let i = 0; i < rows.length; i += step) {
  console.log(fmt(i, rows[i]));
}
