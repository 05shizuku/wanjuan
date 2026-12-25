// src/restore.mjs
import { join, resolve, sep } from 'node:path';
import { existsSync, realpathSync } from 'node:fs';
import { BlockError } from './blocks.mjs';

export class Restorer {
  constructor({ ledger, blocks }) {
    this.ledger = ledger;
    this.blocks = blocks;
  }

  // v0.10.3 复审 W11（第 4 轮，P3-2）：file 路径解析提取（越界 + realpath + 存在性）——
  // file 主分支与双栖块并入共用同一段防线
  _resolvedRawPath(blockId, rawRef) {
    const rawPath = join(this.blocks.dir, rawRef || `block.${blockId}.raw.jsonl`);
    const base = resolve(this.blocks.dir);
    const prefix = base.endsWith(sep) ? base : base + sep;
    const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
    if (!norm(resolve(rawPath)).startsWith(norm(prefix))) {
      throw new BlockError('BAD_RAW_REF', `rawRef 越界（必须位于数据目录内）：${String(rawRef).slice(0, 80)}`);
    }
    // 复审 R24（外部审核 P2-7）：与 readRaw 同款 realpath 双向核对——数据目录内的
    // symlink/junction 指向目录外文件时不再绕过越界检查
    try {
      const realBase = realpathSync(base);
      const realBasePrefix = realBase.endsWith(sep) ? realBase : realBase + sep;
      if (!norm(realpathSync(resolve(rawPath))).startsWith(norm(realBasePrefix))) {
        throw new BlockError('BAD_RAW_REF', `rawRef 越界（符号链接指向数据目录之外）：${String(rawRef).slice(0, 80)}`);
      }
    } catch (e) {
      if (e instanceof BlockError) throw e;
      // realpath 失败——交由下方 existsSync/RAW_MISSING 归一
    }
    if (!existsSync(rawPath)) {
      throw new BlockError('RAW_MISSING', `块 ${blockId} 的原文缺失（rawRef=${rawPath}），请运行 reconcile`);
    }
    return rawPath;
  }

  decompress(blockId, mode = 'context', _path = []) {
    // v0.7.7 P2-1(D)：blockId 白名单——模型可传 ../ 构造路径穿越读目录外文件；
    // 块 id 本来就是 b<数字> 生成，不匹配直接拒绝（在 API 边界拦截，工具层免重复校验）。
    if (!/^b\d+$/.test(String(blockId ?? ''))) {
      throw new BlockError('BAD_BLOCK_ID', `blockId 必须是 b<数字> 形式（如 b1），已拒绝：${String(blockId).slice(0, 40)}`);
    }
    // 复审 R11（片E2a P3）：mode 校验前置——未知 mode 曾延迟到递归叶子才抛（或全 gone
    // 父块静默 null），同一非法入参三种结局行为不对称
    if (mode !== 'context' && mode !== 'file') {
      throw new BlockError('BAD_MODE', `未知的 decompress mode: ${mode}（须为 context 或 file）`);
    }
    // 复审 R11（片E2a P3）：promote 环保护——手编/损坏账本含环状 promote（b1↔b2）时
    // 递归曾无限栈溢出抛裸 RangeError。
    // 复审 R19（R4 P3）：改路径数组语义——visited 集合跨兄弟分支共享曾把菱形 promote
    //（同一子块被两个父引用，库 API 允许落盘的合法状态）误判为环并永久失败；
    // 路径数组天然按当前递归链判环（菱形放行、真环仍捕获）
    if (_path.includes(blockId)) {
      throw new BlockError('PROMOTE_CYCLE', `promote 层级含环（${[..._path, blockId].join('→')}）——账本损坏，请检查 promote 事件`);
    }
    const path = [..._path, blockId];
    const block = this.ledger.getBlock(blockId);
    if (!block) {
      throw new BlockError('BLOCK_NOT_FOUND', `块 ${blockId} 不存在于账本中`);
    }

    // 父块递归展开
    // 复审 R12（片C P3）：children 非数组脏值守卫（手编/损坏账本——字符串 'b2' 长度为 2
    // 曾通过 truthy+length 守卫后 .filter 抛裸 TypeError；search 对 meta 同款已清洗）
    if (Array.isArray(block.children) && block.children.length > 0) {
      // v0.10.3 复审 W11（第 4 轮，P3-2）：双栖块判定——children 与自身 ids/rawRef 并存
      //（库 API 允许落盘的混合形态：直调 recordPromote / 手写账本，测试实证合法）。
      // 此前 children 非空即早退，该块自身折叠的原文经 context 模式永远不可达——
      // 两个模式都并入自身原文（file 模式路径 / context 模式消息），语义补全。
      const hasOwnRaw = Array.isArray(block.ids) || !!block.rawRef;
      // v0.7.6 P2(C1)：子块已全部展开过时返回幂等提示，而非递归抛 BLOCK_NOT_FOUND。
      // 复审 R11（片D P3）：全 gone 改返回 null——递归内调用方 skip（字符串提示与
      // file 模式真路径混流曾污染路径数组），顶层由 dsh 工具转提示文案
      const gone = block.children.filter((c) => !this.ledger.getBlock(c));
      if (gone.length === block.children.length && !hasOwnRaw) {
        return null;
      }
      // v0.9.0-m5.6（复审 C-P1-4，P1）：file 模式子块返回的是路径字符串——旧代码
      // push(...string) 把路径拆成单字符数组（实证 150 个单字符）。file 模式收集路径数组。
      if (mode === 'file') {
        const paths = [];
        for (const childId of block.children) {
          if (!this.ledger.getBlock(childId)) continue;
          const r = this.decompress(childId, 'file', path);
          if (Array.isArray(r)) paths.push(...r);
          else if (typeof r === 'string') paths.push(r);
          // null（子父块全 gone）静默 skip
        }
        if (hasOwnRaw) paths.push(this._resolvedRawPath(blockId, block.rawRef));
        return paths;
      }
      const allMsgs = [];
      for (const childId of block.children) {
        if (!this.ledger.getBlock(childId)) continue; // 已展开的子块跳过
        const r = this.decompress(childId, mode, path);
        // 复审 R11（片D P1-1）：context 模式同款字符串守卫（file 模式 C-P1-4 已修，此处
        // 漏修）——子块为父块且其 children 全部已 unfold 时 decompress 返回幂等提示
        // 字符串，spread 拆成单字符混入消息流直达模型；null（子父块全 gone）静默 skip
        if (typeof r === 'string' || r === null) continue;
        allMsgs.push(...r);
      }
      // W11：双栖块自身原文并入（context 模式原文可达语义补全；file 分支已提前 return）
      if (hasOwnRaw) {
        allMsgs.push(...this.blocks.readRaw(blockId, block.rawRef || undefined));
      }
      // v0.6.25：聚合后按 seq 升序——子块各自有序不代表拼接有序
      return allMsgs.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
    }

    // 复审 R12（片C P3）：readRaw 移入 context 分支——file 模式语义只需路径存在性
    //（下方自带越界+existsSync 检查），曾被 readRaw 的严格内容解析阻断（坏行抛
    // RAW_CORRUPT_LINE 拿不到路径，行为不一致且多 16MiB 解析开销）
    if (mode === 'context') {
      const rawMsgs = this.blocks.readRaw(blockId, block.rawRef || undefined);
      // v0.10.4 复审 W42a（第 12 批，真机审计发现）：块 ids 非空但 raw 0 行 = 原文丢失
      //（真机实证 root b1：raw 0 字节 + ids=[1 条]）——静默返回空数组会让「数据已丢」
      // 伪装成「无原文可调」，loud 指引 reconcile 才符合「交付内容必须完整」裁决
      if (rawMsgs.length === 0 && (Array.isArray(block.ids) ? block.ids.length > 0 : true)) {
        throw new BlockError('RAW_MISSING', `块 ${blockId} 的 raw 归档为空但账本记录 ${Array.isArray(block.ids) ? block.ids.length : '?'} 条折叠消息——原文已丢失（历史版本写入缺陷或外部清空），请检查 ${block.rawRef || `block.${blockId}.raw.jsonl`}`);
      }
      // v0.10.1（第 15 轮设计裁决，用户决策「改为不消费」）：档案调阅是只读操作——
      // 不再 recordUnfold。旧语义下调阅一次即消费掉整个块：unfold 删块记录 → 指纹探针
      // 10 分钟内把「不在表面」的消息全部驱逐 → raw 沦为孤儿被 reconcile 归档——此后
      // 摘要搜不到、原文取不回，与 DESIGN 目标 4「任何被折叠的内容都不丢弃，按块可
      // search、可 decompress」及 ADR-6（decompress = 尾部追加 tool result）冲突。
      // 需要把原文恢复为活跃消息（误折叠纠正）请走 wj_unfold（显式、带 content 回灌）。
      // 工具结果本身作为新消息入账，水位不少算，账本无需「跟上」。
      // 按 seq 升序返回——readRaw 按写入顺序读出，模型必须看到时间线连贯的历史
      return rawMsgs.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
    } else if (mode === 'file') {
      // v0.10.3 复审 W11：路径解析提取到 _resolvedRawPath（越界 + realpath + 存在性防线不变）
      return this._resolvedRawPath(blockId, block.rawRef);
    }
  }

  // v0.9.0-m5.9（复审 F1，P2）：content 轴回灌——物化 stub 的 ev 缺 content/cls/gen/bytes
  // （快照只带 tok/at/seq 三轴），从本块 raw（原文第二事实源）回灌内存 ev，不落盘事件。
  // 收益：unfold→再折叠的新块 raw 恢复完整原文行；mut 比较/估算拿到真实 content。
  // 只补缺失字段（不覆盖真实值，幂等）；raw 未删，原文可达不变式不受影响。
  // 性能注记（复审 R6-P3-②）：全表扫描 O(全部消息)，unfold 低频路径可接受；父块递归为 O(子块数×全量)。
  // 返回 { needed, filled }（R12-P3-2）：needed=缺 content 的活跃消息数，filled=成功回灌数——
  // 部分成功（raw 坏行/缺行）由调用方披露给模型/操作者。
  // 复审 R11（片E2a P3）：注——生产披露走 dsh.mjs wj_unfold 的独立算法（按 blockRec.ids
  // 全量重算 missingContent），本返回值仅供诊断/测试消费，勿误以为改此处即可改披露。
  enrichFromRaw(rawMsgs) {
    const rawById = new Map((rawMsgs ?? []).filter((r) => r && typeof r === 'object').map((r) => [r.id, r]));
    let needed = 0, filled = 0;
    for (const [id, m] of this.ledger.messages) {
      if (m.status !== 'active') continue;
      const r = rawById.get(id);
      if (!r) continue;
      if (m.ev.content === undefined) {
        needed += 1;
        // v0.10.3 复审 W31（第 7 批端到端冒烟 P2）：结构化 content 放行——原字符串硬守卫
        // 与入账路径矛盾（recordOne 直存宿主 content，宿主主形态恰为 ContentBlock[]），
        // 数组型消息 unfold 后 content 永不回灌、重启即三无 stub。非 null/undefined 原样
        // 回灌（数组/对象/字符串与入账形态一致；下游 extractText/mut 比较均已支持）。
        // null（显式）/undefined 不回灌（避免与「缺失」语义混淆）。
        if (r.content !== null && r.content !== undefined) { m.ev.content = r.content; filled += 1; }
      }
      if (m.ev.cls === undefined && typeof r.cls === 'string') m.ev.cls = r.cls;
      if (m.ev.gen === undefined && Number.isFinite(r.gen)) m.ev.gen = r.gen;
      if (m.ev.bytes === undefined && Number.isFinite(r.bytes)) m.ev.bytes = r.bytes;
    }
    return { needed, filled };
  }

  search(query) {
    // v0.9.0-m5.6（复审 C-P2-7）：非字符串 query 抛 BlockError（原 toLowerCase TypeError 无类型信息）
    if (typeof query !== 'string') throw new BlockError('BAD_QUERY', `query 必须是字符串，收到：${typeof query}`);
    const q = query.toLowerCase();
    // 复审 R11（片E2a P3）：空 query 全量匹配无意义（''.includes('') 恒真，长账本
    // 一次调用返回全部块 JSON）——空串返回空结果
    if (q.trim() === '') return { matches: [], metaErrors: [] };
    const blocks = this.ledger.listBlocks();
    const matches = [];
    const metaErrors = []; // v0.8.3 R1b：meta 读失败不再静默吞块——调用方必须看到排除名单
    for (const b of blocks) {
      if (b.promotedInto) continue;
      let meta;
      try { meta = this.blocks.readBlockMeta(b.id); } catch { metaErrors.push(b.id); continue; }
      // 复审 R12（片C P3）：meta 字面 null/undefined 防御（readBlockMeta 纯 parse 无校验，
      // 与 index.mjs models.json null 防御同族）——null.meta 曾崩整个 wj_search
      if (!meta || typeof meta !== 'object') { metaErrors.push(b.id); continue; }
      // 复审 R11（片D P3-2）：meta 字段类型防御——meta 文件损坏但解析合法（summary 为
      // 数字/topics 为字符串）时 .toLowerCase 抛 TypeError 崩整个 wj_search
      const summaryStr = typeof meta.summary === 'string' ? meta.summary : '';
      const inSummary = summaryStr.toLowerCase().includes(q);
      const topicsArr = Array.isArray(meta.topics) ? meta.topics : [];
      const inTopics = topicsArr.some((t) => typeof t === 'string' && t.toLowerCase().includes(q));
      if (inSummary || inTopics) {
        matches.push({
          id: b.id, tier: b.tier,
          // 复审 R11（片E2a P3）：matches 侧同款清洗——损坏 meta 的脏值不再以原始形态
          // 直达模型（匹配侧已清洗，输出侧漏了另一半）
          summary: typeof meta.summary === 'string' ? meta.summary : '',
          topics: Array.isArray(meta.topics) ? meta.topics.filter((t) => typeof t === 'string') : [],
          srcTok: b.srcTok, sumTok: b.sumTok,
        });
      }
    }
    return { matches, metaErrors };
  }
}