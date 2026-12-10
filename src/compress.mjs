// src/compress.mjs
import { InvariantError } from './ledger.mjs';

export class Compressor {
  constructor({ ledger, blocks }) {
    this.ledger = ledger;
    this.blocks = blocks;
    this._counter = null;
  }

  _nextBlockId() {
    if (this._counter === null) this._counter = this.blocks.getMaxBlockId();
    this._counter += 1;
    return `b${this._counter}`;
  }

  compress({ range, ids, summary, topics = [], tier = 1, sumTok = 0, seqSpan }) {
    const activeMsgs = this.ledger.getActiveMessages();

    // v0.7.7 P2-2(D)：显式参数校验——此前 ids/range 皆缺时裸 TypeError
    // （"range is not iterable"），模型完全无从下手。
    if (!Array.isArray(ids) && !Array.isArray(range)) {
      throw new InvariantError('参数完备', 'ids 与 range 至少提供一个（二选一）');
    }
    let toFold;
    let foldIds;
    if (Array.isArray(ids)) {
      // M3 精确集合折叠：不依赖 id 字典序（宿主 UUID id 的时间序与字典序无关）
      // v0.9.0-m5.6（复审 B-P2-10）：重复 id 显式报错——旧语义 Set 去重后计数不齐，误报「不在活跃消息中」
      if (new Set(ids).size !== ids.length) {
        throw new InvariantError('参数完备', 'ids 含重复元素，请去重后重试');
      }
      const want = new Set(ids);
      toFold = activeMsgs.filter((m) => want.has(m.id));
      if (toFold.length !== ids.length || toFold.length === 0) {
        throw new InvariantError('归属唯一', `ids 无一命中或有 ${ids.length - toFold.length} 个不在活跃消息中`);
      }
      foldIds = toFold.map((m) => m.id);
      range = [toFold[0].id, toFold[toFold.length - 1].id]; // 仅作展示用范围
    } else {
      const [startId, endId] = range;
      const startIndex = activeMsgs.findIndex((m) => m.id === startId);
      const endIndex = activeMsgs.findIndex((m) => m.id === endId);

      if (startIndex === -1 || endIndex === -1 || startIndex > endIndex) {
        // v0.9.0-m5.15（真机 nudge 边界，2026-11-29 实测）：端点非活跃时给可行动提示——
        // 已折叠（指块号）/已驱逐（无需操作）/来源不明（可能跨会话或已过期）
        const st = (id) => this.ledger.messages.get(id)?.status;
        const s0 = st(startId), e0 = st(endId);
        if (s0 === 'folded' || e0 === 'folded') {
          const foldedMsg = [...this.ledger.messages.values()].find((m) => m.status === 'folded' && (m.ev.id === startId || m.ev.id === endId));
          throw new InvariantError('参数完备', `候选已被折叠（块 ${foldedMsg?.blockId ?? '?'}）——无需重复折叠；原文可用 wj_decompress 查看`);
        }
        if (s0 === 'evicted' || e0 === 'evicted') {
          throw new InvariantError('参数完备', '候选已被驱逐对齐（宿主已压缩该段）——无需操作');
        }
        throw new InvariantError('归属唯一', `区间 ${range} 无效或不存在于活跃消息中（若来自 nudge 建议：候选可能属于其他会话或已过期——请忽略该建议）`);
      }

      toFold = activeMsgs.slice(startIndex, endIndex + 1);
      foldIds = toFold.map((m) => m.id); // v0.6.34：range 也走 ids 精确折叠——此前只传 range，
    }                                  // ledger 按字典序解析，折叠集合与 raw 归档不一致（外部用户报告）

    const blockId = this._nextBlockId();
    // 复审 R10（片A P2-2）：块号复用预检——崩溃/外部删 raw+meta 后 getMaxBlockId 回落，
    // 新折叠复用旧块号会覆写其 raw（recordFold 因「消息已属块」抛错后 compress-fold-kept
    // 残留指向新内容，原 RAW_MISSING loud 变静默错内容）。账本仍有该块时 loud 拒绝。
    if (this.ledger.blocks.has(blockId)) {
      throw new InvariantError('归属唯一', `块号 ${blockId} 已被既有块占用（疑似外部删除 raw/meta 后块号回落）——请先处理旧块（wj_unfold 或手工归档）再折叠`);
    }
    const srcTok = toFold.reduce((s, m) => s + (m.tok || 0), 0);
    const rawRef = `block.${blockId}.raw.jsonl`;

    // 时间锚：取真实有 at 的消息的最早/最晚
    const ats = toFold.map((m) => m.at).filter((t) => typeof t === 'number' && t > 0);
    const atRange = ats.length > 0 ? [ats.reduce((a, b) => (a < b ? a : b)), ats.reduce((a, b) => (a > b ? a : b))] : null; // v0.7.7 P1-3(D)：reduce 防栈溢出

    // v0.8.0 根锁批（复审④）：writeRaw 纳入 try——此前在 try 外，写失败走不进
    // catch 的 deleteRaw 清理（其内部 tmp+rename 决定了只残留 .tmp 被清扫兜住，
    // 但调用方应得到统一的有清理错误路径 + loud 上抛）。
    // v0.9.0-m5.6（复审 B-P1-4）：「并发唯一」接线——已有未决 compress 时前置拦截（错误在
    // 写文件前暴露，raw/meta 无需清理，外部 pending 不被触碰）；否则 set→fold 全程持
    // pending，finally 必清，流程中断不再永久卡死后续折叠。
    // v0.9.0-m5.17（外部复审①）：只比「有没有 pending」，不比「是不是同一个块」——
    // blockId 由 getMaxBlockId()（扫盘）推导，catch 删块文件/崩溃回滚后 max 会回落，
    // 新生成的块号可能与遗留 pending 撞号，!== 比较会绕过守卫形成双写窗口。
    // pending 非空一律 loud（本函数 finally 保证自身清账，非空必是真实未完成态）。
    // 注：ledger.recordFold 的同款 !== 是所有者协议（放行 compress 自己的 fold），保持不动。
    if (this.ledger.pendingCompress != null) {
      throw new InvariantError('并发唯一', `已有未决 compress ${this.ledger.pendingCompress}——上一次压缩未完成`);
    }
    this.ledger.setPendingCompress(blockId);
    try {
      this.blocks.writeRaw(blockId, toFold);
      this.blocks.writeBlockMeta(blockId, {
        id: blockId, tier, range, srcTok, sumTok,
        summary, topics, rawRef, createdAt: Date.now(),
        atRange,
        ...(seqSpan ? { seqSpan } : {}),
        ...(foldIds ? { ids: foldIds } : {}),
      });
      // v0.9.0-m5.8（根修⑥，docs/fold快照设计草案.md）：fold 事件携带消息快照——
      // 压缩流物化的 stub 获得 tok/at/seq，根治月报/不变式 NaN、锚点扫描与指纹驱逐
      // 对 stub 失明、再折叠 raw 缺 at/tok 整类问题。旧版万卷读新流：未知字段忽略，
      // 回退现状；保险丝：>2 万条折叠不带快照（字节防膨胀，行数才是重放成本主导）。
      let stubs = null;
      if (toFold.length <= 20_000) {
        stubs = toFold.map((m) => ({
          id: m.id,
          ...(Number.isFinite(m.tok) && m.tok > 0 ? { tok: m.tok } : {}),
          ...(Number.isFinite(m.at) && m.at > 0 ? { at: m.at } : {}),
          ...(Number.isFinite(m.seq) ? { seq: m.seq } : {}),
        }));
      } else {
        this.ledger.degrade('stub-snapshot-skipped'); // 复审 F5：公开入口（原私有 _degrade 可选链对 mock 静默）
      }
      this.ledger.recordFold({
        block: blockId, range, srcTok, sumTok, tier, rawRef, atRange,
        ...(seqSpan ? { seqSpan } : {}),
        ...(foldIds ? { ids: foldIds } : {}),
        ...(stubs ? { stubs } : {}),
      });
      return blockId;
    } catch (err) {
      // v0.9.0-m5.17（外部复审②）：仅当 fold 未入账时才删文件——recordFold 半途失败
      //（校验抛错发生在 append 前）删文件是正确清理；fold 已入账（blocks.has）则保留
      // 文件（fold 指向的块必须可达——断电保护不因清理而自伤），半途态降级登记，
      // 残留由孤儿对账兜底。
      if (!this.ledger.blocks.has(blockId)) {
        try {
          this.blocks.deleteRaw(blockId);
          this.blocks.deleteBlockMeta(blockId);
        } catch {
          // 复审 R7（片1 P3⑤）：清理失败（Windows 文件占用等）不得吞原始错误——
          // throw err 必达调用方；残留 raw/meta 由 wj_reconcile 孤儿对账兜底
          this.ledger.degrade('compress-cleanup-fail');
        }
      } else {
        this.ledger.degrade('compress-fold-kept');
      }
      throw err;
    } finally {
      this.ledger.clearPendingCompress();
    }
  }
}