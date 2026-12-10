// src/index.mjs
// 万卷 M3 聚合出口。所有对外能力从这里 import。
// createWanjuan({ dir }) 把所有模块串成一个可直接用的实例。

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { Estimator } from './estimate.mjs';
import { Store } from './store.mjs';
import { Ledger } from './ledger.mjs';
import { Diagnoser } from './diagnose.mjs';
import { BlocksManager } from './blocks.mjs';
import { Compressor } from './compress.mjs';
import { Restorer } from './restore.mjs';
import { classifyWaterMark } from './gate.mjs';
import { NudgeManager } from './nudge.mjs';

export { Estimator } from './estimate.mjs';
export { Store } from './store.mjs'; // v0.8.5 P2-13：快照接口随死代码一并移除
export { Ledger, InvariantError } from './ledger.mjs';
export { Diagnoser, classifyMiss } from './diagnose.mjs';
export { buildReport, reportFromDisk } from './report.mjs';
export { BlocksManager, BlockError } from './blocks.mjs';
export { Compressor } from './compress.mjs';
export { Restorer } from './restore.mjs';
export { classifyWaterMark } from './gate.mjs'; // v0.9.0-m5.3：水位→动作分类（Gate 增速门语义退役）
export { NudgeManager } from './nudge.mjs';
export { estimateTok, registerModelTokenizer, unregisterModelTokenizer, getTokenizerDiagnostics } from './tokenizer.mjs';
export { Philosophy, PHILOSOPHY_KEEP_DROP } from './philosophy.mjs';

// v0.9.0-m5.6（复审 A-P3）：models.json 缺失/损坏时不再 import 即崩——空表降级
// （unknown-model 走 128K 保守预算）+ loud warn
export const DEFAULT_MODELS = (() => {
  try {
    const parsed = JSON.parse(readFileSync(fileURLToPath(new URL('./models.json', import.meta.url)), 'utf8'));
    // 复审 R11（片C ⑨）：字面 null/标量/数组可 parse 成功绕过降级 catch——
    // 非对象表会让 estimate.mjs:31 this.models[provider] TypeError 全崩
    return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
  } catch (e) {
    console.warn(`[wanjuan] models.json 不可读（${e?.message ?? e}），按空模型表降级`);
    return {};
  }
})();

export function createWanjuan({
  dir,
  models = DEFAULT_MODELS,
  segBytes,
  readOnly, // v0.8.0 根锁：只读降级实例
  nudgeOptions,
  compactionThreshold,
  onWarn, // 复审 R11（片C2 ③）：estimator loud warn 透传——缺省 noop 使生产路径 warn 不可见
} = {}) {
  if (!dir) throw new Error('createWanjuan: dir 必填');

  // 复审 R11（片C ⑥）：Store 支持却未传 onWarn——透传补全（store 落盘失败 warn 不再仅 console）
  // 复审 R11（片E1a P3）：segBytes/compactionThreshold null 穿透同修（null → undefined 走默认参数）
  const store = new Store({ dir, segBytes: segBytes ?? undefined, readOnly, onWarn });
  const ledger = new Ledger({ store, compactionThreshold: compactionThreshold ?? undefined });
  // 复审 R11（片C P2-1）：显式 models:null 穿透两层默认参数（?? 恰好兜住 null）
  const estimator = new Estimator({ models: models ?? DEFAULT_MODELS, onWarn });
  // 复审 R7（片3a P3）：只读契约在装配层闭合——此前 k̂ 校准不落盘依赖 dsh.mjs:252
  // 调用方补设，绕过 dsh 直接装配时只读落盘契约会被破坏
  if (readOnly) estimator.readOnly = true;
  const diagnoser = new Diagnoser({ dir, readOnly });
  const blocks = new BlocksManager({ store });
  const compressor = new Compressor({ ledger, blocks });
  const restorer = new Restorer({ ledger, blocks });
  // 复审 R11（片E1a P3）：可空参数 null 穿透族与 models 同修——
  // nudgeOptions:null 解构崩、segBytes:null 每事件滚新卷、compactionThreshold:null 每构造过度归并
  const nudge = new NudgeManager(nudgeOptions ?? {});
  
  return { 
    dir, store, ledger, estimator,
    diagnoser, blocks, compressor, restorer,
    nudge
  };
}