// src/nudge.mjs
// ═══════════════════════════════════════════════════════════════════
// M5.2 探针实证（v0.6.28 真机，2026-11-16）：nudge 合法送达路径
//
// ctx.on('agent/pre-step', async (payload, next) => {
//   const decision = await next();                  // 官方 waterfall：先放行下游
//   if (decision?.kind !== 'enter' || !decision.messages?.length) return decision;
//   const lastClaimedIndex = decision.messages.findLastIndex((m) => (payload?.messages ?? []).includes(m));
//   const nudgeMsg = {
//     id: crypto.randomUUID(),                      // 建议自带（宿主 createMessage 会赋，但注入对象需自足）
//     role: 'user',
//     content: [{ type: 'text', text: nudgeText }],
//     source: { kind: 'wanjuan-nudge', form: 'nudge' }  // ★ 必填！无 source = 宿主 'reading kind' 崩溃
//   };
//   return { ...decision, messages: decision.messages.toSpliced(lastClaimedIndex + 1, 0, nudgeMsg) };
// });
//
// 实证记录：裸消息（无 source）→ 'Cannot read properties of undefined (reading kind)'；
// 带 source 后：无报错 + 模型原样引用探针文本（一字不动）。注入位置在 claimed 之后 = 缓存友好。
// 兜底语义：payload.messages 是宿主 claimed 消息；若为空（如测试直调或首个 turn），
// findLastIndex = -1 → 注入到 messages 末尾，与「claimed 之后」等价（宿主自身兜底 decision 也是 [...claimed, context] 形态）。
// ═══════════════════════════════════════════════════════════════════
import { Philosophy } from './philosophy.mjs';
import { estimateTok } from './tokenizer.mjs'; // M5.4：统一口径（旧本地实现 1.0 低估 17%，已删除）

export class NudgeManager {
  constructor({ philosophy = new Philosophy(), minSize = 10_000, tailKeepTok = 30_000 } = {}) {
    this.philosophy = philosophy;
    // v0.10.3 复审 W18（第 4 轮，P3-9）：构造参数钳制——NaN tailKeepTok 让 keep>0 恒
    // false（尾部保留窗整个消失，最新消息也列为候选，偏晚保留危险方向）；minSize 非正
    // 数每消息一候选。tailKeepTok 的 0/负值是有意语义（≤0 = 无尾窗全候选），保留。
    this.minSize = Number.isFinite(minSize) && minSize > 0 ? minSize : 10_000;
    this.tailKeepTok = Number.isFinite(tailKeepTok) ? tailKeepTok : 30_000;
    this.rangeStates = new Map();
  }

  findCandidates(activeMessages, { tailKeepTok } = {}) {
    // v0.10.3 复审 W20（第 5 轮，三审 P3-2）：每调用参数同款钳制——NaN 非 nullish 绕过
    // ??，直通会让 keep>0 恒 false（尾部保留窗整个消失，最新消息进候选，偏晚保留危险
    // 方向）；回退实例钳制值。0/负值 = 无尾窗全候选的有意语义保留。
    const raw = tailKeepTok ?? this.tailKeepTok;
    const keep = Number.isFinite(raw) ? raw : this.tailKeepTok;

    // 修：tailKeepTok ≤ 0 时整段都当候选，不设尾部保留窗
    let tailStart = activeMessages.length;
    if (keep > 0) {
      const totalTok = activeMessages.reduce((s, m) => s + (m.tok || 0), 0);
      const actualKeep = Math.min(keep, totalTok);
      let tailAcc = 0;
      for (let i = activeMessages.length - 1; i >= 0; i--) {
        tailAcc += activeMessages[i].tok || 0;
        if (tailAcc >= actualKeep) { tailStart = i; break; }
      }
    }

    const candidates = [];
    let currentMsgs = [];
    let currentTok = 0;
    for (let i = 0; i < tailStart; i++) {
      const m = activeMessages[i];
      currentMsgs.push(m);
      currentTok += (m.tok || 0);
      if (currentTok >= this.minSize) {
        candidates.push({
          range: [currentMsgs[0].id, currentMsgs[currentMsgs.length - 1].id],
          msgCount: currentMsgs.length, srcTok: currentTok, topics: '',
        });
        currentMsgs = []; currentTok = 0;
      }
    }
    if (currentMsgs.length > 0 && currentTok > 0) {
      candidates.push({
        range: [currentMsgs[0].id, currentMsgs[currentMsgs.length - 1].id],
        msgCount: currentMsgs.length, srcTok: currentTok, topics: '',
      });
    }
    return candidates;
  }

  // R15-P2-5（第 15 轮复审）：key 只按起点——碎块候选（尾部保留窗滑动切出来的最后一段）
  // 的终点每轮都在变，旧 key `start-end` 让降频状态永远查不到新 key，3-strike 降频对碎块
  // 永不生效（真机「一轮 57 个候选」的病灶之一），旧 key 还在 rangeStates 里无限累积。
  // 起点只在前方内容被折叠时才前移——那正是该重置降频状态的时机，语义自洽。
  _key(range) { return String(range[0]); }

  recordReject(range, turn) {
    const k = this._key(range);
    const state = this.rangeStates.get(k) || { rejects: 0, lastTurn: 0 };
    state.rejects += 1;
    state.lastTurn = turn;
    this.rangeStates.set(k, state);
  }

  recordAccept(range) { this.rangeStates.delete(this._key(range)); }

  // v0.7.7 P0-1(D)：候选级记账——key 契约收编进 NudgeManager。此前 dsh 用「并集跨度」
  // 做 key（id0-id9），shouldNudge 按单候选区间查（id0-id0）——多候选场景 reject 永远
  // 查不到、accept 永远清不掉，降频生命周期整体死逻辑（Day5-6 压缩率连续下滑的病灶）。
  recordRejectCandidates(candidates, turn) {
    for (const c of candidates) this.recordReject(c.range, turn);
  }

  recordAcceptCandidates(candidates) {
    for (const c of candidates) this.rangeStates.delete(this._key(c.range));
  }

  // 复审 R9（片C P3）：折叠成功后清理降频状态中「起点已被折叠」的旧键——_key 只按
  // 起点，fold 后旧 key 永不可达且无清理（:76 注释所称「重置」从未落地）；宿主 id
  // 复用时旧状态会误伤新候选的降频生命周期
  pruneFolded(foldedIdSet) {
    for (const k of [...this.rangeStates.keys()]) {
      // 复审 R10（片C P3-3）：key 为 String(range[0])，id 非字符串形态（防御性）时
      // Number 化补比对，避免 Set.has 形态错配清理失效
      if (foldedIdSet.has(k) || foldedIdSet.has(Number(k))) this.rangeStates.delete(k);
    }
  }

  shouldNudge(range, currentTurn) {
    const k = this._key(range);
    const state = this.rangeStates.get(k);
    if (!state) return true;
    if (state.rejects >= 3) {
      return (currentTurn - state.lastTurn) >= 3;
    }
    return true;
  }

  buildNudgeMessage(candidates, currentTurn, tokenizerCtx) {
    const validCandidates = candidates.filter(c => this.shouldNudge(c.range, currentTurn));
    if (validCandidates.length === 0) return null;
    // R15-P2-6：渲染上限——真机一轮 57 个候选全量渲染出 ~9KB 提醒消息（UUID 行 + 全量
    // KEEP/DROP 指南），恰好注入在水位 ≥80% 上下文最紧张的时刻。只展示前 8 个（足够
    // 指引模型折最老消息），其余汇总一行；pending.candidates 仍存全量（accept 清账用）。
    const MAX_SHOWN = 8;
    const shown = validCandidates.slice(0, MAX_SHOWN);
    const restCount = validCandidates.length - shown.length;
    const restTok = restCount > 0
      ? validCandidates.slice(MAX_SHOWN).reduce((s, c) => s + (c.srcTok || 0), 0)
      : 0;
    const text = this.philosophy.buildNudge({
      candidates: shown,
      truncated: restCount > 0 ? { count: restCount, srcTok: restTok } : null,
    });
    return {
      id: `wj-nudge-${currentTurn}`,
      cls: 'sys',
      tok: estimateTok(text, tokenizerCtx),
      content: text,
    };
  }
}