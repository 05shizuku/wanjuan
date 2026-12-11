// test/helpers/crash-child.mjs
// v0.9.0-m5.11（B-P2-3 终章）：fork-kill 崩溃注入子进程——在 compact 归档中途真实 process.exit，
// 父进程断言重放收敛。非 *.test.mjs，不会被 node --test 当用例执行。
// 用法：node crash-child.mjs <数据目录> <mode>；mode=mid-archive（归档 1 卷后退出）| post-0000（写完 0000 即退出）
import { writeFileSync, mkdirSync, readdirSync, renameSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Ledger } from '../src/ledger.mjs';
import { BlocksManager } from '../src/blocks.mjs';
import { Compressor } from '../src/compress.mjs';

const [dir, mode = 'mid-archive'] = process.argv.slice(2);
if (!dir || !existsSync(dir)) {
  console.error('用法: crash-child.mjs <数据目录> [mode]');
  process.exit(2);
}

const store = new Store({ dir });
const ledger = new Ledger({ store });
const blocks = new BlocksManager({ store });
const compressor = new Compressor({ ledger, blocks });

// 构造混合状态：30 条活跃 + 折叠 m1-m10（含快照）+ mut m11
for (let i = 1; i <= 30; i++) {
  ledger.recordMsg({ id: `m${i}`, tok: 10 * i, at: i, seq: i, content: `c${i}` });
}
compressor.compress({ ids: ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9', 'm10'], summary: 'crash-child 批摘要' });
ledger.recordMut({ id: 'm11', at: 100, bytes: 3, content: 'mutated', tok: 111 });

// 落盘压缩前状态快照（父进程比对基准）
const pre = [...ledger.messages.entries()]
  .map(([id, m]) => ({ id, status: m.status, tok: m.ev.tok ?? null, at: m.ev.at ?? null, seq: m.ev.seq ?? null, mutatedAt: m.ev.mutatedAt ?? null }))
  .sort((a, b) => (a.id < b.id ? -1 : 1));
const preBlocks = [...ledger.blocks.entries()]
  .map(([id, b]) => ({ id, tier: b.tier, srcTok: b.srcTok, sumTok: b.sumTok, ids: b.ids ?? null }))
  .sort((a, b) => (a.id < b.id ? -1 : 1));
writeFileSync(join(dir, 'pre-state.json'), JSON.stringify({ messages: pre, blocks: preBlocks }), 'utf8');

// 手工复刻 store.compact 的前两步（与源码同序），在指定点「崩溃」：
// ① 0000 极简流 tmp+fsync+rename（复刻：直接写，fsync 语义对收敛断言无影响）
const events = ledger._compactionEvents();
writeFileSync(join(dir, 'ledger.0000.jsonl'), events.map((e) => JSON.stringify(e) + '\n').join(''), 'utf8');
if (mode === 'post-0000') process.exit(9);
// ② 归档第一个旧卷（中断点：剩余卷留在原位）
const adir = join(dir, 'archive', 'crash-child');
mkdirSync(adir, { recursive: true });
// v0.10.3 复审 W1：镜像 store.mjs SEG_RE（\d{4,}）与数值排序（混合位数下字典序会选错旧卷）
const _ccRe = /^ledger\.(\d{4,})\.jsonl$/;
const oldVol = readdirSync(dir).filter((f) => _ccRe.test(f) && f !== 'ledger.0000.jsonl')
  .sort((a, b) => Number(a.match(_ccRe)[1]) - Number(b.match(_ccRe)[1]))[0];
if (oldVol) renameSync(join(dir, oldVol), join(adir, oldVol));
process.exit(9); // 归档中途真实死亡
