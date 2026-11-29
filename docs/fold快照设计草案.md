# fold 快照（根修⑥）设计草案 v1

> 2026-11-28 起草（第 3 轮后）。目标：fold 事件携带被折叠消息的紧凑快照，让压缩流物化的 stub 拥有 tok/at/seq——一次性根治 B-P2-4/A-P2-4（月报与不变式 NaN）、stub 不参与锚点扫描与指纹驱逐（观察项滞留）、再折叠 raw 行缺 at/tok 等整类问题。
> 对应台账：R-P3-9 根修、B-P3-9、v0.9.0-m5.2 的「已知取舍」升级。

## 现状与痛点

v0.9.0-m5.2 起压缩流不再携带折叠消息元数据，fold 事件只带 `ids` 数组，重放物化 stub `{ ev: { k:'msg', id }, status:'folded' }`（ledger.mjs:75）。已知代价（代码自注 + 复审）：
1. stub 无 tok → 月报/不变式需 `?? 0` 兜底（已打补丁），水位估算少算已折叠历史（靠 baseline/真实 input 掩盖）；
2. stub 无 seq → 不参与锚点扫描与指纹驱逐（`typeof m.ev.seq !== 'number'` 过滤），「中部空洞」形态的 stub 消息永远留在观察列表；
3. stub 无 at → wj_unfold 后消息排序退化为 0（restore 按 seq 排序不受影响，但时间线审计失真）；
4. R-P3-9：宿主直传非数值 tok 已在 recordMsg 入口钳 0，但 stub 侧依然无数据可救。

## 方案

### fold 事件新增可选字段 `stubs`

~~~js
// fold 事件（v0.9.0-m5.8 起，可选——旧事件无此字段走现状）
{ k:'fold', block:'b3', ids:['u1','a2'], range:[...], srcTok, sumTok, tier, rawRef,
  seqSpan:[...], atRange:[...],
  stubs: [{ id:'u1', tok: 120, at: 1732789200000, seq: 41 }, ...] }
~~~

- 写入点：`compress.mjs` compress() 在 recordFold 时附带 `stubs: toFold.map(m => ({ id: m.id, tok: m.tok ?? 0, at: m.at ?? 0, seq: m.seq }))`（仅含有限值字段；seq 缺失省略）。
- 重放点：`ledger._apply` fold ids 分支物化 stub 时，从 `ev.stubs` 回填 `{ tok, at, seq }`（按 id 对齐；快照缺失的 id 保持现状 stub）。
- 兼容：旧账本无 stubs → 行为与现状逐位一致；新账本被旧版万卷读取 → 未知字段被忽略（JSON 事件天然前向兼容），回退现状。

### 尺寸守卫（防 BLOCK_TOO_LARGE 与字节膨胀失控）

- meta 写入不加快照（meta 里已有 ids + atRange + seqSpan，足够检索）；快照只进 fold 事件。
- 字节代价：~60B/条（vs 现状 ids 的 ~10B/条）。压缩流字节本就 O(总消息)（m5.2 设计注记：行数才是重放成本主导），6× 字节增长可接受，但设保险丝：
  - `toFold.length > 20000` 时不带 stubs（degrade 注记 `'stub-snapshot-skipped'`）——2 万条折叠本就极罕见（保尾 20 条语义下单次折叠通常几十~几百条）。
- 不变式守护：`Σ(stub.tok) + Σ(活跃 tok)` 与折叠前活跃 tok 一致（随机事件序列测试扩展断言）。

### 连带简化（快照生效后可做的减法）

1. `blockSeqAnchors` / `_toolReconcile` / `_compactionEvents` 的锚点扫描：stub 有 seq 后直接可扫，「seqSpan 回退」降为纯兜底（保留，防旧账本）。
2. 指纹驱逐：stub 可参与「不在表面且宿主已推进到其后」判据——观察项滞留消除。
3. R-P3-9 的 recordMsg 钳 0 保留（入口卫生与快照互补）。

## 测试计划

1. 压缩→重放：fold 带 stubs → 重放后 stub 含 tok/at/seq（逐字段断言）。
2. 旧事件兼容：无 stubs 的 fold → stub 现状形态（不崩、不补值）。
3. 尺寸保险丝：>20000 条折叠 → 无 stubs + degraded 注记。
4. 不变式：随机序列（含 fold/unfold/fold 再折叠）后 `assertInvariants` 全绿且 totalTok 守恒。
5. 指纹驱逐：stub（带 seq）在「不在表面且宿主推进」时可被驱逐对齐。
6. `node --test` 全绿 + full-audit 真实数据冒烟。

## 明确不做

- evict 事件同样加快照：evicted 消息永不再参与水位/排序，收益为零——不加。
- stubs 存进 block meta：重复存储，字节翻倍无增益——不加。
- 改 raw.jsonl 行格式：raw 是第二事实源，格式变更波及 decompress/审计——不动。

## 红队复审后登记（2026-11-28，v0.9.0-m5.8）

- **实现注记（F6）**：快照构建省略零值/非有限字段（tok:0/at:0 不写入），重放侧 `??` 兜底语义等价——与草案示例 `tok ?? 0` 的差异属实现优化。
- **P2 登记（F1，下版本候选）**：物化 stub→unfold→再折叠的新块 raw 无 content/cls/gen/bytes（m5.2 既有边界，非快照引入；tok/at/seq 三轴已由快照救回）。候选方案：unfold 时从旧块 raw 回灌内存 ev（不落盘事件）；或 wj_decompress 读到空壳行时 loud 提示。
- 其余 5 条 P3（F2 语义校验/F3 保险丝 loud/F4 测试补强/F5 公开 degrade/F7 引用注记）已随轮修清。
