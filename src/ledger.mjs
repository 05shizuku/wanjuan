// src/ledger.mjs
const COMPACTION_THRESHOLD = 5000; // 事件数超过此值时自动对数压缩
export class InvariantError extends Error {
  constructor(name, detail) {
    super(`不变式 ${name} 违反：${detail}`);
    this.name = 'InvariantError';
    this.invariant = name;
  }
}

export class Ledger {
  constructor({ store, compactionThreshold = COMPACTION_THRESHOLD }) {
    this._compactionThreshold = compactionThreshold; // M4：阈值可配（不同会话规模自选）
    this.store = store;
    this.messages = new Map();
    this.blocks = new Map();
    this.pendingCompress = null;
    this.degraded = [];
    // M4.3：运行期追加计数——turn/end 跨阈值时摊销式压缩。启动路径只在重放完成后做
    // 一次性压缩（不额外增加一次全量重放）；v0.9.0-m5.6 措辞修正（复审 B-P3-1）。
    this._appendsSinceCompact = 0;
    // 复审 R7（片1 P3③）：防重复包装——同一 Store 误配第二个 Ledger 时不再双层劫持
    //（否则每次 append 计数叠加、_appendsSinceCompact 虚高提前触发压缩；钩子归首次装配）
    if (!this.store._wjAppendHooked) {
      this.store._wjAppendHooked = true;
      const rawAppend = this.store.append.bind(this.store);
      this.store.append = (ev) => {
        this._appendsSinceCompact += 1;
        return rawAppend(ev);
      };
    }
    this._replay();
    // M4.1：账本自压缩——事件超阈值时生成等价极简流并归档旧卷（重放延迟有界）
    // 只读审计/并发降级实例只负责重放，不应尝试触发写路径；Store 虽会拒绝 compact，
    // 但旧逻辑仍会制造无意义的 compact-fail degraded 噪音。
    if (!this.store.readOnly && this._lastReplayEventCount > this._compactionThreshold) {
      try { this.compactNow(); } catch { this._degrade('compact-fail'); }
    }
  }

  _replay() {
    const state = this.store.replay();
    this._lastReplayEventCount = state.events.length;
    for (const ev of state.events) {
      // v0.7.6 P1(C1)：合法 JSON 但形状非法的事件（null / 缺 range 的 fold / 缺 ids 的 evict）
      // 与 store 的 json-parse-error 同等宽容：记 degraded 跳过，构造函数不再崩。
      try { this._apply(ev); } catch (e) { this._degrade(`malformed-event(${(ev && ev.k) ?? String(ev)}): ${e.message}`); }
    }
  }

  _apply(ev) {
    // 复审 R11（片A ①/P2）：append 骨架降级事件（序列化+消毒双失败，仅 k/id/degraded/note）
    // 守卫上提对全 k 生效——k='fold'/'promote' 骨架重放曾留幽灵块 + assertInvariants 永久抛错
    if (ev && ev.degraded === 'unserializable-event') {
      // R11（片A wf）：k='msg' 骨架物化为 evicted 占位——同 id 重投幂等去重生效
      //（不再每轮重复落盘骨架+warn）、不计水位、不污染 getActiveMessages
      if (ev.k === 'msg' && !this.messages.has(ev.id)) {
        this.messages.set(ev.id, { ev: { k: 'msg', id: ev.id, degraded: ev.degraded }, status: 'evicted' });
      }
      this._degrade('unserializable-event');
      return;
    }
    if (ev.k === 'msg') {
      if (!this.messages.has(ev.id)) this.messages.set(ev.id, { ev, status: 'active' });
    } else if (ev.k === 'mut') {
      const m = this.messages.get(ev.id);
      if (m && m.status === 'active') {
        m.ev = { ...m.ev, ...(ev.bytes !== undefined ? { bytes: ev.bytes } : {}) }; // v0.7.6 P2(C1)+v0.7.7 P2-8(D)：content/bytes 缺失都不得抹掉原值
        if (ev.content !== undefined) m.ev.content = ev.content;
        if (ev.tok !== undefined) m.ev.tok = ev.tok; // M4：突变后 token 估算同步更新，水位不漂移
        m.ev.mutatedAt = ev.at;
      } else if (m) {
        // 复审 R7（片1 P3⑥）：与 recordMut 运行期校验对称——重放乱序 mut（fold/evict 之后的
        // 手写/损坏账本）不得改写 folded/evicted stub 的 ev（三态语义一致，可见化）
        this._degrade('mut-on-nonactive');
      } else {
        this._degrade('orphan-mut'); // v0.9.0-m5.9：孤儿突变（目标不存在/未物化）可见化（模型自适应待办兑现）
      }
    } else if (ev.k === 'fold') {
      // v0.9.0-m5.9（B-P2-3 混合态实测发现）：同块多 fold 事件（崩溃混合态：0000 极简流
      // 携带快照/重算 span，旧卷 fold 缺这些轴）此前是整体覆盖——last-write-wins 会把
      // 快照与 seqSpan 退化丢失。改为字段级合并：事件自有值优先，缺失回退已存值。
      const prev = this.blocks.get(ev.block);
      const block = {
        id: ev.block, tier: ev.tier, range: ev.range,
        srcTok: ev.srcTok, sumTok: ev.sumTok,
        rawRef: ev.rawRef, note: ev.note,
        seqSpan: ev.seqSpan || prev?.seqSpan || null,   // v0.6.12：宿主侧 seq 跨度（审计可追溯）
        atRange: ev.atRange || prev?.atRange || null,   // 时间锚
        ids: Array.isArray(prev?.ids) ? [...prev.ids] : null, // M3：初值=prev 基线；本 fold 成员在下方分支后并入（复审 R11）
        stubs: Array.isArray(ev.stubs) ? ev.stubs : (prev?.stubs ?? null), // v0.9.0-m5.8（根修⑥）：消息快照随块透传（引用复用事件数组——只读约定勿原地变异，防写穿 _compactionEvents 序列化副本，复审 F7）
        children: prev?.children, promotedInto: prev?.promotedInto, // R13-P3-3：混合态旧卷 fold 重放不抹 promote 层级（字段级合并补全两轴）
      };
      const foldedNow = []; // 复审 R11（片A P2）：本 fold 实际折叠的成员（ids 物化或区间扫描标记）
      if (Array.isArray(ev.ids)) {
        // 精确集合折叠：不依赖 id 排序
        // v0.9.0-m5.2（复审①）：ids 物化消息 stub——直接 id 查找（整表扫描 270ms 违
        // 验收 7，实测直接查找 24ms 且语义等价）。
        // v0.9.0-m5.8（根修⑥）：fold 事件携带 stubs 快照（tok/at/seq）——物化 stub 不再
        // 「三无」，月报/不变式 NaN、锚点扫描与指纹驱逐对 stub 失明、再折叠 raw 缺 at/tok
        // 整类问题根治；旧格式 fold（无 stubs）行为与 m5.7 逐位一致。
        const snapById = Array.isArray(ev.stubs) && ev.stubs.length > 0
          ? new Map(ev.stubs.filter((s) => s && typeof s.id === 'string').map((s) => [s.id, s]))
          : null;
        for (const id of ev.ids) {
          // 复审 R27（W1 F1）：R26 声称的逐元素字符串校验实际未落地（commit 虚报）——
          // 数字/空元素曾物化幽灵 folded stub 并入 block.ids 且零 degrade（与 evict 侧对称）
          if (typeof id !== 'string' || !id) { this._degrade('malformed-event'); continue; }
          const m = this.messages.get(id);
          if (!m) {
            const stub = { k: 'msg', id };
            const snap = snapById?.get(id);
            if (snap) {
              if (Number.isFinite(snap.tok)) stub.tok = snap.tok;
              if (Number.isFinite(snap.at)) stub.at = snap.at;
              if (Number.isFinite(snap.seq)) stub.seq = snap.seq;
            }
            this.messages.set(id, { ev: stub, status: 'folded', blockId: ev.block });
            foldedNow.push(id);
          } else if (m.status === 'active') {
            m.status = 'folded';
            m.blockId = ev.block;
            foldedNow.push(id);
          } else if (m.status === 'folded' && m.blockId === ev.block) {
            // 复审 R11 修正：同块重放幂等（B-P2-3 混合态 0000+旧卷的固有意义）——
            // 不 degrade，成员照常入并集
            foldedNow.push(id);
          } else {
            // 复审 R11（微审片1 ②）：已 evicted/已属他块 folded 的 id 不入并集——
            // 与消息 blockId/status 保持一致，且可见化（mut-on-nonactive 同族）
            this._degrade('fold-id-nonactive');
          }
        }
      } else {
        // 旧语义：id 字典序区间（仅当 id 排序与时间序一致时才安全）
        // 复审 R11（微审片1 ①）：range 解构在 blocks.set 之前——缺 range 的损坏事件
        // 抛错降级时不再残留无成员幽灵 block。
        // 复审 R25（T2 P3）：可迭代但形状非法的 range 脏值（字符串 'm1' 解构为 ['m','1']、
        // 数字端点、单元素）曾静默空转后仍注册幽灵块——先校验形状再解构
        if (!Array.isArray(ev.range) || ev.range.length !== 2
          || typeof ev.range[0] !== 'string' || typeof ev.range[1] !== 'string') {
          this._degrade('malformed-event');
          return;
        }
        const [start, end] = ev.range;
        for (const [id, m] of this.messages) {
          if (id >= start && id <= end && m.status === 'active') {
            m.status = 'folded';
            m.blockId = ev.block;
            foldedNow.push(id);
          }
        }
      }
      // 复审 R11（片A P2）：ids = 本 fold 成员 ∪ prev.ids 并集——与 _compactionEvents 的
      // idsByBlock 并集同语义（R7 只修了压缩输出、未修本视图）。混合态下事件覆盖丢首折
      // 独有成员（旧格式 fold 的成员在 range 里），unfold 只复活子集、其余永久卡 folded。
      // ids 是精确集合，并集顺序无关；单 fold 新格式为 no-op（prev 无 ids）。
      if (foldedNow.length > 0 || Array.isArray(prev?.ids)) {
        const merged = [...new Set([...(Array.isArray(prev?.ids) ? prev.ids : []), ...foldedNow])];
        if (merged.length > 0) block.ids = merged;
      }
      this.blocks.set(ev.block, block); // R11（微审片1 ①）：注册移到分支后——坏事件降级不残留幽灵 block
    } else if (ev.k === 'evict') {
      // v0.9.0-m5.2：同 fold——未知 id 物化 evicted stub（压缩流 evict 事件重放自足）
      // 复审 R25（T2 P3）：ids 形状校验——字符串 'm1' 曾被字符迭代成 'm'/'1' 两个幽灵
      // evicted stub（账本恰有单字符 id 真实消息时被不可逆驱逐）
      if (!Array.isArray(ev.ids)) { this._degrade('malformed-event'); return; }
      for (const id of ev.ids) {
        if (typeof id !== 'string' || !id) { this._degrade('malformed-event'); continue; }
        const m = this.messages.get(id);
        if (!m) this.messages.set(id, { ev: { k: 'msg', id }, status: 'evicted' });
        else m.status = 'evicted';
      }
    } else if (ev.k === 'unfold') {
      const b = this.blocks.get(ev.block);
      if (b) {
        // v0.9.0-m5.6（复审 B-P1-2，P1）：虚拟父块（promote 物化，range=null 无 ids）不可展开——
        // 旧语义走 range 解构 null 抛错，历史坏事件每轮重放都 degraded。重放路径在此幂等吞掉。
        if (b.range == null && !Array.isArray(b.ids)) { this._degrade('unfold-virtual-parent'); return; }
        if (Array.isArray(b.ids)) {
          // v0.6.15 P0-7：ids 精确展开——ids 路径 fold 的 range 端点未按字典序排序，
          // 旧区间扫描会静默空转（start > end 匹配为零），与 fold 的 ids 语义对称
          for (const id of b.ids) {
            const m = this.messages.get(id);
            if (m && m.status === 'folded' && m.blockId === ev.block) {
              m.status = 'active';
              m.blockId = undefined;
            }
          }
        } else {
          const [start, end] = b.range;
          for (const [id, m] of this.messages) {
            if (id >= start && id <= end && m.status === 'folded' && m.blockId === ev.block) {
              m.status = 'active';
              m.blockId = undefined;
            }
          }
        }
        this.blocks.delete(ev.block);
        // 复审 R11（片A ③）：清理子块悬挂的 promotedInto——父块被同块 fold 覆盖后 unfold
        // 删除，子块 promotedInto 悬挂指向已删块会让 getLeafBlocks 永久漏子块
        for (const b of this.blocks.values()) {
          if (b.promotedInto === ev.block) b.promotedInto = undefined;
        }
      }
    } else if (ev.k === 'promote') {
      // 复审 R12（收敛轮 V2 P3）：与 fold 同款「先校验后注册」——children 不可迭代
      //（手写/损坏账本的合法 JSON 脏值）时不再先 set 幽灵父块再在迭代处抛错
      //（full-audit 的 assertInvariants 曾永久抛错直到 compact 自愈）
      if (!Array.isArray(ev.children)) { this._degrade('promote-children-not-array'); return; }
      let parent = this.blocks.get(ev.parent);
      if (!parent) {
        parent = {
          id: ev.parent, tier: ev.tier, range: null,
          srcTok: ev.srcTok, sumTok: ev.sumTok,
          rawRef: null, note: undefined,
          atRange: ev.atRange || null,     // 时间锚
          children: undefined, promotedInto: undefined,
        };
        this.blocks.set(ev.parent, parent);
      }
      parent.children = ev.children;
      parent.srcTok = ev.srcTok;
      parent.sumTok = ev.sumTok;
      parent.tier = ev.tier;
      parent.atRange = ev.atRange || parent.atRange;
      for (const c of ev.children) {
        const child = this.blocks.get(c);
        if (child) child.promotedInto = ev.parent;
      }
    } else {
      // v0.10.3 复审 W19（第 4 轮）：未知事件类型可见化——重放/归并静默忽略曾是
      // 可观测性盲区（事件词汇表固定：msg/mut/fold/unfold/evict/promote）
      this._degrade('unknown-event-kind');
    }
  }

  _degrade(kind) { if (!this.degraded.includes(kind)) this.degraded.push(kind); }
  // v0.9.0-m5.8（复审 F5）：公开降级入口——外部模块（compress 保险丝）不再触碰私有方法
  degrade(kind) { this._degrade(kind); }
  getDegraded() { return [...this.degraded]; }

  recordMsg({ id, at = 0, bytes = 0, tok = 0, cls = 'text', gen = 0, content, seq }) {
    const existing = this.messages.get(id);
    // v0.6.15 P0-5：已存在（含已折叠/已驱逐）一律不再落事件——宿主重投递不污染日志
    if (existing) return existing.ev;
    // v0.9.0-m5.6 复审 R-P3-9：非数值/负 tok 钳 0——NaN、字符串不再入账（月报「共 NaN tok」残面）
    // 复审 R11（片A2 P3）：at 同款钳制——字符串/NaN at 直通会让 getActiveMessages 排序
    // (at??0) 相减得 NaN 时间序退化（v0.6.34 同类风险）
    // v0.10.3 复审 W2（第 1 轮）：bytes 同款钳制补齐（tok/at 已钳，bytes 是漏网变体）——
    // msg 事件按 DESIGN schema 恒带 bytes（签名默认 bytes=0，省略即 0），NaN/负值钳 0
    const ev = {
      k: 'msg', id, at: Number.isFinite(at) ? at : 0,
      bytes: Number.isFinite(bytes) && bytes >= 0 ? bytes : 0,
      tok: Number.isFinite(tok) && tok >= 0 ? tok : 0, cls, gen,
    };
    if (content !== undefined) ev.content = content;
    // v0.10.3 复审 W16（第 4 轮，P3-7）：seq 同款钳制（at/tok/bytes 已钳的漏网轴）——
    // 非有限 seq 落盘会让排序比较器得 NaN（时间序退化）；seq=0 合法
    if (Number.isFinite(seq)) ev.seq = seq;  // M3.5：宿主会话日志序号，用于 compactRegion 区间映射
    // v0.10.2 复审 P2-2：_apply 消费 append 返回值——消毒路径下是可序列化副本（内存/盘一致）
    const stored = this.store.append(ev);
    this._apply(stored);
    return stored;
  }

  recordMut({ id, at = Date.now(), bytes, content, tok }) {
    const m = this.messages.get(id);
    if (!m) throw new InvariantError('归属唯一', `mut 目标消息 ${id} 不存在`);
    // v0.9.0-m5.6（复审 B-P2-7）：突变只对活跃消息有意义——对 folded stub / evicted 的 mut
    // 会把内容写进不可见记录上（宿主以为改了生效消息），语义三态不一。
    if (m.status !== 'active') throw new InvariantError('归属唯一', `mut 目标消息 ${id} 状态为 ${m.status}（非 active），拒绝突变`);
    // v0.9.0-m5.8 复审 R2-P3-4：与 recordMsg 对称钳制——mut 的 tok 非数值/负值不再直通落盘
    // v0.10.3 复审 W2：at/bytes 同款钳制补齐（recordMsg 侧已钳，mut 侧漏网）——
    // at 非法回退当前时刻（与默认参数语义一致）；bytes 非法钳 0，undefined 保持丢键
    const ev = {
      k: 'mut', id,
      at: Number.isFinite(at) ? at : Date.now(),
      ...(bytes !== undefined ? { bytes: Number.isFinite(bytes) && bytes >= 0 ? bytes : 0 } : {}),
      content,
      ...(tok !== undefined ? { tok: Number.isFinite(tok) && tok >= 0 ? tok : 0 } : {}),
    };
    const stored = this.store.append(ev); // v0.10.2 复审 P2-2：消毒副本
    this._apply(stored);
    return stored;
  }

  recordFold({ block, ids, range, srcTok, sumTok, tier, rawRef, note, atRange, seqSpan, stubs }) {
    // 复审 R9（片A P3-2）：block 参数类型校验——undefined/非字符串直通会让盘上 fold
    // 事件丢 block 键（JSON.stringify 丢 undefined）→ 重放 blocks.set(undefined)，
    // 与 recordUnfold/recordEvict/recordPromote 的 B-P2-1 前置校验族对齐
    if (typeof block !== 'string' || !block) throw new InvariantError('归属唯一', `fold 的 block 非法（须为非空字符串）：${String(block)}`);
    if (!rawRef) throw new InvariantError('原文可达', `fold ${block} 缺少 rawRef`);
    if (this.pendingCompress !== null && this.pendingCompress !== block) {
      throw new InvariantError('并发唯一', `已有未决 compress ${this.pendingCompress}`);
    }

    if (Array.isArray(ids)) {
      // M3 精确集合折叠：不依赖 id 字典序（宿主 UUID id 的时间序与字典序无关）
      if (ids.length === 0) throw new InvariantError('归属唯一', `fold ${block} 的 ids 为空`);
      // 复审 R7（片1 P3④）：重复 id 校验——compress 入口已有，直接调用路径补齐
      //（Set 去重后计数不齐会误报「不在活跃消息中」）
      if (new Set(ids).size !== ids.length) throw new InvariantError('归属唯一', `fold ${block} 的 ids 含重复元素`);
      // v0.9.0-m5.8（根修⑥）：stubs 前置校验（append 先于校验的坏事件落盘问题族，B-P2-1 范式）
      // 形状 + 语义双查（复审 F2）：孤儿 id（不在 ids 中）/重复 id 一律拒绝
      if (stubs !== undefined) {
        if (!Array.isArray(stubs) || stubs.some((s) => !s || typeof s.id !== 'string')) {
          throw new InvariantError('归属唯一', `fold ${block} 的 stubs 非法（须为 {id,...} 数组）`);
        }
        const idSet = new Set(ids);
        const seenStubs = new Set();
        for (const s of stubs) {
          if (!idSet.has(s.id)) throw new InvariantError('归属唯一', `fold ${block} 的 stubs 含孤儿 id（不在 ids 中）：${s.id}`);
          if (seenStubs.has(s.id)) throw new InvariantError('归属唯一', `fold ${block} 的 stubs 含重复 id：${s.id}`);
          seenStubs.add(s.id);
        }
      }
      for (const id of ids) {
        const m = this.messages.get(id);
        if (!m) throw new InvariantError('归属唯一', `消息 ${id} 不存在`);
        if (m.status === 'folded') throw new InvariantError('归属唯一', `消息 ${id} 已属于块 ${m.blockId}`);
        if (m.status === 'evicted') throw new InvariantError('归属唯一', `消息 ${id} 已 evict`);
      }
      const ev = { k: 'fold', block, ids: [...ids], range: [ids[0], ids[ids.length - 1]],
        srcTok, sumTok, tier, rawRef,
        ...(seqSpan ? { seqSpan } : {}),
        ...(Array.isArray(stubs) && stubs.length > 0 ? { stubs } : {}),
        ...(note ? { note } : {}), ...(atRange ? { atRange } : {}) };
      const stored = this.store.append(ev); // v0.10.2 复审 P2-2：消毒副本
      this._apply(stored);
      this.pendingCompress = null;
      return stored;
    }

    // 旧语义：id 字典序区间
    // v0.10.2 复审：range 形状前置校验——ids/range 皆缺或 range 非 [string,string] 时，
    // 裸解构抛 TypeError（"range is not iterable"/undefined 解构），模型无从下手；
    // 与 compress.mjs 入口校验、ids 路径校验同契约（InvariantError 语义自洽）。
    if (!Array.isArray(range) || range.length !== 2
      || typeof range[0] !== 'string' || typeof range[1] !== 'string') {
      throw new InvariantError('参数完备', `fold ${block} 的 range 非法（须为 [startId, endId] 字符串二元组）`);
    }
    const [start, end] = range;
    let found = 0;
    for (const [id, m] of this.messages) {
      if (id >= start && id <= end) {
        found++;
        if (m.status === 'folded') throw new InvariantError('归属唯一', `消息 ${id} 已属于块 ${m.blockId}`);
        if (m.status === 'evicted') throw new InvariantError('归属唯一', `消息 ${id} 已 evict`);
      }
    }
    if (found === 0) throw new InvariantError('归属唯一', `区间 ${range} 内无消息`);
    const ev = { k: 'fold', block, range, srcTok, sumTok, tier, rawRef,
      ...(note ? { note } : {}), ...(atRange ? { atRange } : {}) };
    const stored = this.store.append(ev); // v0.10.2 复审 P2-2：消毒副本
    this._apply(stored);
    this.pendingCompress = null;
    return stored;
  }

  recordUnfold({ block, why }) {
    // v0.6.33：'repair' = 纯记账修复（误折叠纠正），不投递原文——原文可达仍由 raw 归档保证
    if (!['context', 'file', 'repair'].includes(why)) {
      throw new InvariantError('原文可达', `unfold why 非法：${why}`);
    }
    // v0.9.0-m5.6（复审 B-P1-2）：append 前校验——虚拟父块不可展开（否则坏事件落盘、
    // 重放永久 degraded）。要恢复层级内容请 unfold 其叶子块（wj_decompress 已支持父块递归）。
    const target = this.blocks.get(block);
    // 复审 R7（片1 P3②）：目标块不存在 append 前拦截——旧语义 no-op 坏事件落盘，
    // 违反 B-P2-1「append 前校验」范式（重放永久 no-op 事件积累）
    if (!target) throw new InvariantError('归属唯一', `unfold 目标块 ${block} 不存在（已展开过或从未折叠）`);
    if (target.range == null && !Array.isArray(target.ids)) {
      throw new InvariantError('原文可达', `块 ${block} 是晋升虚拟父块（无独立原文区间），不可 unfold；请 unfold 其叶子块`);
    }
    const ev = { k: 'unfold', block, why };
    const stored = this.store.append(ev); // v0.10.2 复审 P2-2：消毒副本
    this._apply(stored);
    return stored;
  }

  recordEvict({ ids, why }) {
    if (!['reconcile', 'host-compact'].includes(why)) {
      throw new InvariantError('归属唯一', `evict why 非法：${why}`);
    }
    // v0.9.0-m5.6（复审 B-P2-1）：append 前校验 ids 形状——坏事件落盘会在重放时抛错且无自愈
    if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id) => typeof id === 'string' && id)) {
      throw new InvariantError('归属唯一', `evict ids 非法（须为非空字符串数组）`);
    }
    const ev = { k: 'evict', ids, why };
    const stored = this.store.append(ev); // v0.10.2 复审 P2-2：消毒副本
    this._apply(stored);
    return stored;
  }

  recordPromote({ parent, children, srcTok, sumTok, tier }) {
    // v0.10.3 复审 W10（第 4 轮，P3-1）：parent 类型校验——undefined parent 直通会让
    // JSON.stringify 丢键 → 重放 blocks.set(undefined) 幽灵父块（与 recordFold block 校验
    // 的 B-P2-1 范式对齐）
    if (typeof parent !== 'string' || !parent) {
      throw new InvariantError('归属唯一', `promote 的 parent 非法（须为非空字符串）：${String(parent)}`);
    }
    if (!Array.isArray(children) || children.length === 0) {
      throw new InvariantError('归属唯一', `promote ${parent} 缺少子块`);
    }
    // v0.9.0-m5.6（复审 B-P2-1）：children 元素类型校验——非法元素会静默落成幽灵引用
    if (!children.every((c) => typeof c === 'string' && c)) {
      throw new InvariantError('归属唯一', `promote ${parent} 的 children 含非法元素（须为非空字符串）`);
    }
    // 复审 R11（片A2 P3）：children 块存在校验——悬空引用静默落盘（_apply 跳过无 degrade）
    for (const cId of children) {
      if (!this.blocks.has(cId)) throw new InvariantError('归属唯一', `promote ${parent} 的子块 ${cId} 不存在（须先折叠）`);
    }
    // W10：环防护——自环（children 含 parent）与双向祖先链环（parent 在 child 的祖先链上，
    // 或 child 在 parent 的祖先链上——后者经 B2 报告 P3-1 复现场景实测补齐：promote 环
    // 两个方向都可能）；环状 promote 会让 getLeafBlocks 永久隐藏整棵子树且 search 跳过
    for (const cId of children) {
      if (cId === parent) throw new InvariantError('归属唯一', `promote ${parent} 的 children 含自身`);
      // 正向：child 的 promotedInto 祖先链遇 parent
      let cur = this.blocks.get(cId);
      const seen = new Set();
      while (cur?.promotedInto) {
        if (cur.promotedInto === parent) throw new InvariantError('归属唯一', `promote ${parent} 会形成环：子块 ${cId} 的祖先链已含 ${parent}`);
        if (seen.has(cur.promotedInto)) break; // 既有环不再深入（assertInvariants 会捕获）
        seen.add(cur.promotedInto);
        cur = this.blocks.get(cur.promotedInto);
      }
      // 反向：parent 的 promotedInto 祖先链遇该 child
      cur = this.blocks.get(parent);
      const seenRev = new Set();
      while (cur?.promotedInto) {
        if (cur.promotedInto === cId) throw new InvariantError('归属唯一', `promote ${parent} 会形成环：父块 ${parent} 的祖先链已含 ${cId}`);
        if (seenRev.has(cur.promotedInto)) break;
        seenRev.add(cur.promotedInto);
        cur = this.blocks.get(cur.promotedInto);
      }
    }
    // 时间锚：所有 children 的 atRange 并集
    let atMin = Infinity, atMax = -Infinity;
    for (const cId of children) {
      const c = this.blocks.get(cId);
      if (c && c.atRange && c.atRange.length === 2) {
        if (c.atRange[0] < atMin) atMin = c.atRange[0];
        if (c.atRange[1] > atMax) atMax = c.atRange[1];
      }
    }
    const atRange = isFinite(atMin) && isFinite(atMax) ? [atMin, atMax] : null;

    const ev = { k: 'promote', parent, children, srcTok, sumTok, tier,
      ...(atRange ? { atRange } : {}) };
    const stored = this.store.append(ev); // v0.10.2 复审 P2-2：消毒副本
    this._apply(stored);
    return stored;
  }

  // M4.1：等价极简事件流 = 活跃 msg（原序）+ 全部 fold（重建块）+ 全部 promote（重建层级）。
  // 已折叠/已驱逐消息的 msg 事件可安全丢弃：原文在块 raw 文件里永远可达（原文可达不变式）。
  _compactionEvents() {
    const out = [];
    const evictedIds = [];
    for (const m of this.getActiveMessages()) out.push({ ...m });
    // v0.9.0-m5.2：撤销 v0.7.9 N-1 的元数据 msg 事件保留——压缩流回到 O(活跃+块数)
    // （复审实测：10 万消息 100220 → 340 事件，重放 529ms → 24ms）。消费方由 fold/evict
    // 物化的 stub 承载（wj_unfold 计数/再折叠保护），锚点回退 seqSpan，报告走块级。
    // 已知边界：字节仍 O(总消息)（fold/evict 的 ids 数组，~10B/id——行数才是重放成本主导）。
    for (const m of this.messages.values()) {
      if (m.status === 'evicted') evictedIds.push(m.ev.id);
    }
    // v0.7.7 P1-7(D)：单趟扫描建 blockId→[min,max] 映射——原 O(消息×块) 嵌套在
    // 10 万消息 × 1 千块 = 1 亿次迭代，长会话 turn/end 撞阈值那轮会卡停宿主事件循环。
    const spanByBlock = new Map();
    // 复审 R7（片1 P2-2 实测复现）：旧 range-only fold（m5.8 前账本，无 ids 无 stubs）的
    // folded 消息在极简流中必须有 ids 载体——否则重放区间扫描只标记已存在消息，被丢弃的
    // folded 消息永久蒸发（unfold 计 0 不可恢复）。从内存 folded 状态重建 id 集合。
    const idsByBlock = new Map();
    // v0.10.3 复审 W9（第 4 轮，P2）：stubs/atRange 同款内存重建——ids 有重建而 stubs 只
    // 透传 b.stubs（旧格式 fold / 同块多 fold 混合态下只是子集），压缩重放后缺失成员物化
    // 三无 stub（m5.8 根修⑥宣称根治的「月报/锚点/指纹对 stub 失明」整类问题回退）。
    // folded 消息 m.ev 即折叠时刻事实（mut 只达 active，fold 后不可变），可作权威重建源。
    const stubsByBlock = new Map();
    for (const m of this.messages.values()) {
      if (m.status !== 'folded' || !m.blockId) continue;
      let bucket = idsByBlock.get(m.blockId);
      if (!bucket) { bucket = []; idsByBlock.set(m.blockId, bucket); }
      bucket.push(m.ev.id);
      let sb = stubsByBlock.get(m.blockId);
      if (!sb) { sb = new Map(); stubsByBlock.set(m.blockId, sb); }
      const stub = { id: m.ev.id };
      if (Number.isFinite(m.ev.tok) && m.ev.tok > 0) stub.tok = m.ev.tok;
      if (Number.isFinite(m.ev.at) && m.ev.at > 0) stub.at = m.ev.at;
      if (Number.isFinite(m.ev.seq)) stub.seq = m.ev.seq;
      sb.set(m.ev.id, stub);
      if (typeof m.ev.seq !== 'number') continue;
      const cur = spanByBlock.get(m.blockId);
      if (!cur) spanByBlock.set(m.blockId, [m.ev.seq, m.ev.seq]);
      else { if (m.ev.seq < cur[0]) cur[0] = m.ev.seq; if (m.ev.seq > cur[1]) cur[1] = m.ev.seq; }
    }
    for (const b of this.blocks.values()) {
      // v0.7.6 P0(C1)：promote 虚拟父块 range=null 且无 ids——fold 事件不可重放
      // （replay 旧语义解构 null 崩溃 → 0000 卷砖化 → 重启全会话离线）。层级由 promote 事件重建。
      if (b.range == null && !b.ids) continue;
      const span = spanByBlock.get(b.id) ?? (b.seqSpan ?? null); // v0.6.12 审计增强
      // R7：新格式用事件携带的 ids（权威）；旧 range fold 回退内存重建的折叠消息集合。
      // R10（片A P2-1）：同块多 fold 崩溃混合态（_apply latest-wins 合并）下 b.ids 可能
      // 缺首折独有消息——与内存 folded 重建集取并集，极简流等价性恢复（ids 是精确
      // 集合，重放逐 id 物化，顺序无关）
      const rebuilt = idsByBlock.get(b.id);
      const ids = b.ids
        ? (rebuilt && rebuilt.length > 0 ? [...new Set([...b.ids, ...rebuilt])] : b.ids)
        : (rebuilt && rebuilt.length > 0 ? rebuilt : undefined);
      // W9：b.stubs 与内存重建按 id 合并（内存值优先——后 set 覆盖）；与 compress 侧
      // 2 万条保险丝同域：超大块跳过重建（字节防膨胀，行数才是重放成本主导）
      const memStubs = stubsByBlock.get(b.id);
      let stubsOut = null;
      if (memStubs && memStubs.size > 0 && memStubs.size <= 20_000) {
        const merged = new Map();
        if (Array.isArray(b.stubs)) for (const s of b.stubs) { if (s && typeof s.id === 'string') merged.set(s.id, s); }
        for (const s of memStubs.values()) merged.set(s.id, s);
        stubsOut = [...merged.values()];
      } else if (Array.isArray(b.stubs) && b.stubs.length > 0) {
        stubsOut = b.stubs;
        // W21（第 5 轮，三审 P3-3）：超大块回退陈旧子集时与 compress 侧保险丝同口径
        // 可见化——重放后部分成员将物化三无 stub，零信号会让该形态无法归因
        this._degrade('stub-snapshot-skipped');
      }
      // W9：atRange 永久 null 的旧格式块从内存 at 并集回填（时间锚恢复）
      let atRangeOut = b.atRange ?? null;
      if (!atRangeOut && memStubs && memStubs.size > 0 && memStubs.size <= 20_000) {
        let lo = Infinity, hi = -Infinity;
        for (const s of memStubs.values()) { if (Number.isFinite(s.at) && s.at > 0) { if (s.at < lo) lo = s.at; if (s.at > hi) hi = s.at; } }
        if (lo !== Infinity) atRangeOut = [lo, hi];
      }
      out.push({ k: 'fold', block: b.id, tier: b.tier, range: b.range, srcTok: b.srcTok, sumTok: b.sumTok, rawRef: b.rawRef,
        ...(ids && ids.length > 0 ? { ids } : {}), ...(stubsOut && stubsOut.length > 0 ? { stubs: stubsOut } : {}), ...(span ? { seqSpan: span } : {}), ...(atRangeOut ? { atRange: atRangeOut } : {}), ...(b.note ? { note: b.note } : {}) });
    }
    if (evictedIds.length > 0) out.push({ k: 'evict', ids: evictedIds }); // v0.7.9 N-1：驱逐状态随流恢复
    // v0.10.3 复审 W29（第 7 轮，红队推翻「重提升无消费方偏差」裁决）：换父/ unfold
    // 后旧父 children 残留死引用（_apply promote 只写 child.promotedInto 不清旧父），
    // 原样发射会让重放把子块重新挂回旧父——实测 getLeafBlocks/search/leafTok 五消费
    // 方两侧漂移 + 水位守恒破坏。按内存终态过滤：只保留 promotedInto 仍指向本块的
    // 子块（事件=终态快照语义）；过滤后为空则该 promote 事件不输出。
    const promoCandidates = [];
    for (const b of this.blocks.values()) {
      if (b.children && b.children.length > 0) {
        const liveChildren = b.children.filter((c) => this.blocks.get(c)?.promotedInto === b.id);
        if (liveChildren.length === 0) continue;
        promoCandidates.push({ parent: b.id, children: liveChildren, srcTok: b.srcTok, sumTok: b.sumTok, tier: b.tier, atRange: b.atRange ?? null });
      }
    }
    // v0.10.3 复审 W32（第 9 批，第 8 批复审登记的 P3 边缘项收口）：promote 事件拓扑排序——
    // 虚拟父块（promote 物化、无 fold 载体）又挂到插入序更早的 fold 块下时，按 blocks Map
    // 序发射会让重放处理引用方时子块尚未物化（L _apply promote 的 if (child) 跳过
    // promotedInto 写入）→ 终态死引用。排序保证「被引用为子块的块先物化」：children 中
    // 自身也有 promote 事件的块先发射；emitted 防护兼作环断路（历史环由 assertInvariants loud）。
    const byParent = new Map(promoCandidates.map((p) => [p.parent, p]));
    const emitted = new Set();
    const ordered = [];
    const visit = (p) => {
      if (emitted.has(p.parent)) return;
      emitted.add(p.parent);
      for (const c of p.children) {
        const cp = byParent.get(c);
        if (cp) visit(cp);
      }
      ordered.push(p);
    };
    for (const p of promoCandidates) visit(p);
    for (const p of ordered) {
      out.push({ k: 'promote', parent: p.parent, children: p.children, srcTok: p.srcTok, sumTok: p.sumTok, tier: p.tier,
        ...(p.atRange ? { atRange: p.atRange } : {}) });
    }
    return out;
  }

  compactNow() {
    // v0.7.7 P1-7(D)：内存计数，砍掉一次全量重放（store.replay 全量读盘只为数个数）
    const before = this._lastReplayEventCount + this._appendsSinceCompact;
    const events = this._compactionEvents();
    this.store.compact(events);
    try {
      this.messages.clear();
      this.blocks.clear();
      this.degraded.length = 0;
      try {
        this._replay();
      } catch (e) {
        // 复审 R19（R1 P3）：清空后重放失败（IO 瞬时锁/AV 占用）内存态掏空——
        // 重试一次（盘面完好、重启自愈），仍失败向上传播且 degrade 可见化
        this._degrade('compact-replay-retried');
        this._replay();
      }
    } finally {
      // 复审 R11（片A2 P3）：_replay 抛错（store IO 异常）时复位不可达会卡死
      // pendingCompress 与自压缩计数——finally 必达
      this._appendsSinceCompact = 0;
      this.pendingCompress = null; // v0.9.0-m5.6（复审 B-P1-4）：压缩重放后 pending 一律复位
    }
    return { before, after: events.length };
  }

  setPendingCompress(blockId) { this.pendingCompress = blockId; }
  // v0.9.0-m5.6（复审 B-P1-4，P1）：pending 必须有清除路径——只 set 不 clear 时，一旦折叠流程
  // 中途抛错，此后所有不同 block 的 recordFold 永久卡死（直到重启）。生产接线见 compress.mjs。
  clearPendingCompress() { this.pendingCompress = null; }

  getActiveMessages() {
    const out = [];
    for (const m of this.messages.values()) if (m.status === 'active') out.push(m.ev);
    // v0.6.34（外部用户报告）：按 (at, id) 时间序返回——此前按 id 字典序，UUID 下时间相邻
    // 的消息在字典序里随机散布，compress 的 range 解析（在 activeMsgs 里 findIndex 端点）
    // 约 50% 概率「起点在终点之后」报区间无效，另 50% 切出散乱错集（静默错折）。
    // nudge 候选区间、手动 range、指纹 first/last 全部回归时间语义。
    return out.sort((a, b) => (a.at ?? 0) - (b.at ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  getBlock(id) { return this.blocks.get(id); }
  listBlocks() { return [...this.blocks.values()]; }
  getLeafBlocks() { return [...this.blocks.values()].filter((b) => !b.promotedInto); }

  assertInvariants() {
    const activeTok = this.getActiveMessages().reduce((s, m) => s + (Number.isFinite(m.tok) ? m.tok : 0), 0); // v0.9.0-m5.6（复审 A-P2-4）：stub 无 tok 记 0；复审 R9（片A P3-3）：与 leafTok 同款 Number.isFinite 硬化（手写账本字符串/NaN tok 不再污染 totalTok）
    // v0.10.2 复审：块级 srcTok 同款防御——旧卷/手写账本的 fold 事件缺 srcTok（undefined）时，
    // reduce 一旦混入即 NaN，activeTok+leafTok=NaN 把整个不变式报告污染成 NaN；
    // 复审 R2 硬化：Number.isFinite 连 NaN/字符串一并拦截（?? 0 只防 undefined/null）
    const leafTok = this.getLeafBlocks().reduce((s, b) => s + (Number.isFinite(b.srcTok) ? b.srcTok : 0), 0);
    const totalTok = activeTok + leafTok;

    for (const [id, m] of this.messages) {
      if (m.status === 'folded') {
        if (!m.blockId) throw new InvariantError('归属唯一', `消息 ${id} folded 但无 blockId`);
        if (!this.blocks.has(m.blockId)) throw new InvariantError('归属唯一', `消息 ${id} 属于不存在的块 ${m.blockId}`);
      }
    }

    if (this.pendingCompress !== null && !this.blocks.has(this.pendingCompress)) {
      this._degrade('pending-without-block');
    }

    for (const b of this.blocks.values()) {
      if (b.children && b.children.length > 0) continue;
      if (!b.rawRef) throw new InvariantError('原文可达', `块 ${b.id} 缺 rawRef`);
    }

    // v0.10.3 复审 W10（第 4 轮，P3-1）：promote 环检测——promotedInto 链上重复访问即
    // 层级损坏（手编/损坏账本重放可零 degrade 收敛到环）；环会让 getLeafBlocks 永久
    // 隐藏整棵子树（leafTok 少计）且 search 跳过，直到 wj_decompress 才 PROMOTE_CYCLE
    for (const b of this.blocks.values()) {
      const seen = new Set([b.id]);
      let cur = b;
      while (cur?.promotedInto) {
        if (seen.has(cur.promotedInto)) {
          throw new InvariantError('归属唯一', `promote 层级含环：${[...seen, cur.promotedInto].join('→')}——账本损坏，请检查 promote 事件`);
        }
        seen.add(cur.promotedInto);
        cur = this.blocks.get(cur.promotedInto);
      }
    }

    // v0.10.3 复审 W29（第 7 轮，红队裁决 1 推翻后附带）：children 死引用检测——
    // 换父（recordPromote 重入）后旧父 children 残留已改挂他块的子块引用，内存态
    // getLeafBlocks/search/leafTok 即已漂移（不待压缩）；生产 dsh 不调 recordPromote，
    // 触发面为库用户直调 + 手写账本，loud 让 full-audit 可见
    for (const b of this.blocks.values()) {
      if (Array.isArray(b.children) && b.children.some((c) => this.blocks.get(c)?.promotedInto !== b.id)) {
        throw new InvariantError('归属唯一', `块 ${b.id} 的 children 含死引用（子块已改挂他块或无 promotedInto）——层级元数据与子块终态不一致，请检查 promote 事件`);
      }
    }

    return { activeTok, leafTok, totalTok, blocks: this.blocks.size, messages: this.messages.size };
  }
}
