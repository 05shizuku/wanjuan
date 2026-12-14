# Changelog

> 完整提交级历史见 `git log`；本文件按里程碑归纳用户可感知的变化。
> 版本号规则：v0.x.y——x=里程碑族，y=批号；m5.N = M5 收尾的第 N 刀。

## 未发布 · 上下文计量与会话隔离

- 本次请求的输入校准排除当前回复。计算下一次请求的水位时，补回回复和后续工具结果。修正无序号消息、直挂工具结果、空白 token 值以及切换模型时未上报 usage 的情况。
- 同一插件内已打开的会话同步更新模型窗口和输出预算。忽略过期查询，保留内置先验，校准只读实例不再影响写入者，落盘失败允许立即重试。
- 预处理与手动桥接按入口会话执行。折叠成功后清理失效提醒，等待宿主期间产生的新提醒保留。Windows 会话目录避免重名。
- 手动和自动摘要、提醒和档案调阅可调用注册的模型 tokenizer。调阅按最终 JSON 文本检查 24K 预算，避免图片数据或转义开销绕过上限。
- 新增 20 项回归测试。原有断言与样例同步更新了回复边界、调阅预算和跨会话宿主绑定。

## v0.10.4（2026-12-13，水位分母对齐官方 resolve_max_tokens 输出预算语义）

- **水位分母全额扣输出预算（P1-B）**：deepseek-recipe 官方 `ConversationRequest::resolve_max_tokens` 在客户端就拒绝 `prompt + max_tokens > context_limit`（`max_tokens` 未指定默认：非思考 8192 / 思考 65536 / 思考+max 档 131072；宿主配 `defaultMaxTokens` 时按配置）——prompt 安全线 = 窗口 − 输出预算。旧 `min(output, window×10%)` 无条件钳对大输出预算模型把扣减砍掉大半：deepseek-flash（output=256000、window=1048576）被钳到 104857，95% 强折线 896533 越过官方安全线 792576 达 103957 tok——真实越线后才折。现合法域（output < window）全额扣；v0.10.3 W23 跨源组合防御保留、收紧到病态域（仅 output ≥ window 钳 window×10%，防 usable=1 每 turn 恒 emergency 死循环）。
- **缺 output 字段条目回退旧口径**：models 表条目无 output 字段 → output=0（可用=窗口，行为同旧版），不再猜 8192、不再 degrade 告警；有值但非法（非有限/≤0/output ≥ window）仍兜底 8192 + loud（保守方向不变）。完全未知模型（不在表内）双兜底 {128000, 8192} 不变。
- **emergency 日志窗口展示同步**：`窗口 ${window}` → `窗口 ${window}−输出${effOutput}=${usable}`（「窗口−输出预算=可用」口径）。
- 新增 5 钉：estimate 缺字段=0 回退旧口径 / deepseek 256K fits 边界钉在 792576 / 病态组合兜底 8192 / dsh 层 850K 真实 input 全额扣口径 emergency（旧钳口径 90% 不折）/ 640K nudge 线绝对值（792576×0.8≈634061，旧钳口径 67.8% silent）。测试 350 → 355 全绿。

## v0.10.3（2026-12-11，独立子代理全量复审循环第 1 批）

- **SEG_RE 段号 4 位下限**：`\d{4}` → `\d{4,}`——第 10000 卷起 5 位段文件名不被构造/replay/compact 识别（三处同源静默丢卷）；三处排序同步数值化；crash-child 与测试镜像同步。推翻 v0.10.2「SEG_RE 卷号理论极端」登记不修。
- **账本数值钳制收尾**：recordMsg `bytes`、recordMut `at`/`bytes` 补钳制（tok/at 已钳的漏网变体；msg 恒带 bytes 按 DESIGN schema，mut bytes undefined 保持丢键）。
- **tmp 唯一化全库收口**：diagnose.record + dsh.mjs 8 处统一 `Date.now-pid-rand` 范式。推翻 v0.10.2「calib tmp 固定名」登记不修。
- **nudge 水位回落清账**：水位回落 <80% 时已注入未消费的 pending 记 reject 并清除——封堵跨 turn 重复注入过时菜单 + 3-strike 降频被绕过。
- **压缩流 stubs/atRange 内存重建（P2）**：`_compactionEvents` 从内存 folded 消息重建快照轴（与 ids 重建对称）——旧格式 fold / 同块多 fold 混合态压缩后 stub 不再退化为三无（m5.8 根修⑥的等价性回退封口）；atRange 永久 null 的旧格式块从内存 at 并集回填；>2 万成员跳过（与 compress 保险丝同域）。
- **promote 环防护 + assertInvariants 环检测**：recordPromote 拒绝 parent 非法/自环/双向祖先链环；不变式断言新增 promotedInto 链环检测（手编账本环不再零信号收敛）。
- **双栖块原文可达语义补全**：children 与自身 ids/rawRef 并存的混合形态（库允许落盘），decompress context/file 模式并入自身原文——自身折叠内容不再永久不可达。次级行为变化：双栖块自身 raw 缺失/损坏时 decompress 由「返回子块内容」变「整体 RAW_MISSING/RAW_CORRUPT_LINE loud」（符合「交付内容必须完整」既有裁决）。
- **指纹/回溯 data.id 直挂兜底 + session/event 双源 id 校验 + realFresh 时钟回拨防线**：M5.1 永久停摆零信号封口；跨会话错配误驱逐防线。
- **第 5 轮收口（三审采纳）**：findCandidates 每调用 tailKeepTok 钳制（NaN 绕过 ?? 尾窗消失）；超大块 stubs 回退补 stub-snapshot-skipped 可见化；lock.acquire 重入守卫；usable 跨源组合钳 output ≤ window×10%（恒 emergency 防线）；daily-snapshot Windows 路径显示。
- **第 6 轮收口（末批审核采纳）**：estimate 表级敌意独立 degrade 键（bad-model-table）；compact 失败路径 tmp 清理；foldAt 归因打点只在遥测落盘成功时消费；W5 reject 记账 turn 口径与 nudge 分支同源。新增 6 钉（tmp 清理 ×2 / __proto__ 往返 / 双抛 Proxy 表 / record 失败 loud / NudgeManager 钳制）+ W14 钉字段集防漂移。
- **第 7 批（红队对抗，两项登记不修裁决推翻后升级修复）**：**压缩流 promote 死引用过滤**（换父+unfold+compact 实测曾致 5 项消费方漂移与水位守恒破坏——promote 事件按内存终态过滤 children，空则不输出；assertInvariants 新增死引用 loud）+ **工具 exec 身份通道**（宿主真实契约为两参 `tool.execute(args, exec)`——6 个 wj_* 工具经 `exec.agent.session.id` 解析显式会话归属，消除多会话事件交错的单槽错绑竞态；exec 缺失自动回退单槽向后兼容）。文档/配置盲区扫描：DESIGN §4/§7 过强断言与旧工具名修正、CI 统一 npm test 口径、files 补 docs/。新增 2 钉（重提升自愈链 / 两参身份通道）。
- **端到端集成冒烟（第 7 批第三维度，11/11 步全过）**：发现并修复 **W31 数组型 content 回灌缺口（P2）**——宿主 ContentBlock 主形态经「折叠→自压缩→unfold」后 content 永不回灌、mut 零落盘、重启即三无 stub（enrichFromRaw 与 unfold mut 路径的字符串硬守卫改结构化放行）。+1 钉（数组 content 跨重放）；e2e 取证断言翻转为修复后行为验证，11/11 复跑全 PASS；测试 348 → 349 全绿。
- **第 8 批复审（第 7 轮改动复审批）**：W29/W30 核心改动复审通过（6 项验证全过，兼容面 23 处调用点核实）；W31 判定收敛——mut bytes 统一 JSON 口径（消除跨路径审计漂移）；1 项 P3 边缘既有缺陷登记（虚拟父块重提升的重放顺序问题，生产不可达，W29 loud 化已使其可见，后续可在发射排序修复）；src 行数预算 → 5300。**第 7+ 批循环收敛判定：✅（红队/盲区/端到端三维度发现全部处置，两份复审均判通过/收敛）**。
- **收敛批（收敛判定审核采纳）**：修正 W20 回归钉恒真（对照移至默认实例，恢复防回退鉴别力）；补 W22 重入守卫专属钉；calib 观测失效 tmp 补 pid。测试 339 → 346 全绿。审核循环收敛判定：✅（src 层零缺陷，登记不修 14 项全部经复核维持）。
- **估算/账本/遥测 API 硬化**：estimate 请求形状防御（非数组 messages 零 degrade 可见化，不再裸 TypeError/静默 fail-open）+ opts null 防御 + _lookupModel 陷阱表 try；recordMsg seq 钳制；diagnose.record append 失败丢弃该条并 loud（不再抛穿事件链）；store.writeBlock 失败路径 tmp 清理；_sanitize own '__proto__' 键 defineProperty（消毒路径与首试表示一致）；NudgeManager 构造参数钳制；未知事件类型重放可见化。
- 新增 13 个回归钉（5 位段号 ×3 / bytes 与 mut 钳制 ×2 / stubs 重建 ×2 / promote 环 ×3 / 双栖块 / 形状防御 / seq 钳制）；测试 326 → 339 全绿；src 行数预算 5000 → 5200（修复增量以复审溯源注释为主，DESIGN §3.7 同步）。
- 完整台账见 `docs/复审台账.md` 第 21 轮。

## v0.10.2（稳定性补丁候选，2026-12-09；12-10 复审轮加固）

- **Tokenizer 宿主边界防崩溃**：tool-call arguments 遇到循环引用、BigInt 或其他不可 JSON 序列化值时，安全降级为字符串，不再让 token 估算异常向 turn/end 事件链传播。
- **账本写入序列化消毒（复审 P2-2）**：消息 content 含 BigInt/循环引用时 `store.append` 首试原样序列化、抛错才递归消毒重试（BigInt→字符串/循环引用断链/深度封顶），消息不再永久不入账；消毒副本同步 `_apply`，内存态与盘上逐字节一致，compact 重序列化不再二次炸。
- **桥接成功回调防翻转（复审 P2-1）**：宿主 compactRegion 返回不可序列化对象时，成功日志的 stringify 异常不再落入失败分支——状态不再由 ok 翻转为 failed+30min 冷却（运行时实证钉）。
- **桥接状态收敛（复审 P3-4）**：compaction 服务缺失时 emergency 折叠已标的 pending 收敛为 failed（30min 冷却后可重试），不再永恒 pending 产僵尸噪音。
- **recordFold 畸形 range 前置拦截（复审 #3）**：非 [string,string] 二元组抛 `InvariantError('参数完备')`，坏事件不落盘；assertInvariants/月报块级 srcTok/sumTok 用 Number.isFinite 硬化防 NaN（复审 #1/#2/#7）。
- **突变吸收失败 loud（复审 #4）**：store 只读等场景下 mut 写入失败记 warn，不再静默丢突变；4 处 `(map ?? new Map()).set()` 写入即弃陷阱写法清除（复审 #5）。
- **打磨项**：删除 `plugin._bridgeStatus` 死槽（复审 P3-1）；wj_reconcile 对 promote 虚拟父块静默跳过（P3-5）；rawRef 越界防护 Windows 大小写不敏感（P3-6）；full-audit 水位段逐行跳坏行（P3-2）；decompress-audit 改 readOnly Store + unfold 口径措辞更新（P3-3）。
- 新增 9 个回归钉（序列化消毒/DAG 展开/骨架免疫/畸形 range/NaN 防御/mut loud/桥接防翻转/服务缺失收敛）；测试 301 → 323 全绿。
- **第九/十轮全量复审（分片 fresh-eyes）**：restore context 递归补字符串守卫（P1：幂等提示被 spread 成单字符直达模型，file 模式 C-P1-4 同款漏修）；restore file 模式补 rawRef 越界校验（同防线家族漏网）；normalizeUsage 四分支数值归一（num() 排布尔/数组/空白串，字符串拼接虚高约 10 倍/null 形态 degraded）；diagnose classifyMiss 补 isFinite + record 落盘数值钳制 + summarize 字段级 isFinite + hitRate min(1,·) 钳制；classifyBridgeError 全类小写化 + 措辞表扩充（prompt too long/exceeds the context window/input is too long/maximum number of tokens，deadline 排除）；limbo 宽限窗改状态标志（英文 abort reason 传播防双 end）；workP live 区间回退即提交（解锁重试复用回退后区间）；wj_decompress 预算首条豁免移除；锚点重解析 tool 锚回退；compact 消毒兜底补骨架层（三层对称）；append 骨架降级事件守卫上提 _apply 顶部（全 k 不物化，fold/promote 骨架不再留幽灵块）；fold 分支 blocks.set 移分支后（坏事件不残留幽灵块）+ fold-id-nonactive 可见化（同块幂等静默）；_apply unfold 清理子块悬挂 promotedInto；主写入失败重置 _tailChecked；_safeStr BigInt 与 _sanitize 同格式；estimate unknown-model/unknown-cls/estRaw 拒绝/nudgeReserve warn 节流族 + models 条目 output<window 关系式与兜底交叉复检 + calib.json ENOENT 正常态静默；calib 落盘移至 _lastRealInput 更新后；收益门与逐批日志 30 分钟节流；_toolReconcile skip 判定小写化；full-audit/decompress-audit/daily-snapshot withFileTypes 守卫族；index models null 防御 + Store/Estimator onWarn 透传；tokenizer extractText/countImages 环检测（DFS 染色）。新增 8 钉（ids 并集全链/too long 收紧/双抛 Proxy/BigInt 格式/readAll 守卫/重试分类/context 递归/content 环检测；其中双抛 Proxy 与 readAll 守卫钉与第六轮同族共址、此处为第九/十轮扩形态版本）。登记不修：coreHitRate 口径（R2-P3-2 设计）、SEG_RE 卷号理论极端、lock 回读 μs 窗、nudge turn 双源、warn Set 慢泄漏、gate 纵深、calib tmp 固定名、限流戳先置、工具无入口快照。
- **第六轮全量复审（5 分片 fresh-eyes）**：estimate 节流落盘 tmp 唯一化（对齐 writeBlock 范式）；append 兜底 onWarn 包 try/catch（第三冒泡点）；recordFold block 参数校验 / activeTok Number.isFinite 硬化 / store.writeBlock 与 blocks.writeRaw 只读守卫（写透窗口闭合）；lock 竞争预算耗尽后终审 wx（missing 连击不再无谓永久只读）+ acquire 后回读 token 复核（双写者窗口闭合一侧）+ unreadable 分支 statSync ENOENT 按 missing 重试；nudge pruneFolded（折叠后清理不可达旧降频键）；tokenizer CJK 扩展B+（U+20000-3FFFF）与兼容表意升权 1.2；解锁重试失败按 classifyBridgeError 终态分类（不再僵尸 pending 绕过 30min 冷却，重试再撞锁仍挂起）；冷启动踢脚 busyLockRepair 补 sid；diagnose readAll 对象类型守卫（NaN 月报污染）；decompress-audit approxAt isFinite；full-audit 水位账面 isFinite 硬化；check-est 负索引修正。新增 6 钉（盘根 rawRef/unfold 影子闸门/autoReconcile 快照/双抛 Proxy/readAll 守卫/重试分类）。登记不修：锁 stale unlink μs 窗另一半、限流开始时刻打点（长程并发纯浪费可自愈）。
- **第七轮全量复审（5 分片 fresh-eyes）**：_compactionEvents 同块多 fold 混合态 ids 取并集（崩溃混合态首折独有消息不再蒸发，_apply 与压缩输出同语义）；compress 块号复用预检（外部删 raw/meta 后块号回落 loud 拒绝，不再静默覆写旧 raw）；lock 终审路径对齐主路径语义（写失败自清理 R15-P2-7 范式 + 回读 token 复核）；classifyBridgeError 单点收编 + 'too long' 收紧（要求含 token/context 字样，防 "took too long" 类误判终态）；解锁重试超时补 _bridgeLimbo 宽限窗；emergency 强折接线 pruneFolded；小会话早退不再跳过自动补桥排队；calib 节流戳移到写盘成功后（失败 60s 内可重试）；lastRecord/reportFromDisk 对象守卫对称；daily-snapshot 0→正 告警盲区修复 + khat 缺失显 '?'；full-audit 收编形态水位段补扫 + 坏字段判 '?'；decompress-audit readFileSync 包 try；check-est 负索引修正。登记不修：coreHitRate 口径（R2-P3-2 设计如此——剔违约 miss、保真实命中）。
- **第八轮全量复审（分片 fresh-eyes，R11）**：_apply fold 的 ids 与 _compactionEvents 同语义（foldedNow 成员 ∪ prev.ids 并集——混合态 unfold 视图完整，不再卡 folded 蒸发，新钉全链验证）；消毒失败原因提升 catch(e) 作用域（sanitizeNote，不再恒 '[unstringifiable]'）；compact 补 _sanitize 兜底（宿主原地突变 content 不再炸重序列化）；blocks EISDIR 归一 RAW_MISSING（rawRef 解析为目录不再裸抛）；diagnose record 落盘数值钳制 + summarize 字段级 isFinite（一条坏行不再污染月报 hitRate/byOwner）；normalizeUsage 四分支数值归一加固（字符串拼接虚高约 10 倍/null 形态 degraded，与 recordOne tok 同型）；createWanjuan onWarn 透传 + dsh 接线 pushLog（estimator 生产路径 warn 可见）；estimate unknown-model warn 节流 + calib 合并域校验（坏条目不抄回）+ fits NaN 防护 + tmp 即时清理；calib 落盘移至 _lastRealInput 更新后（不再滞后一条）；收益门日志 30 分钟节流；classifyBridgeError 超窗措辞表小写化扩充（z.ai 'Prompt too long'/Bedrock 'input is too long'/OpenAI 'exceeds the context window' 回归终态 skip）+ 'too long' 收紧（要求含 token/context）；readdirSync withFileTypes+try 守卫族（杂散文件/文件型 sessions 不崩）；check-est 对象守卫。登记不修：pruneFolded NaN 理论边界、nudge turn 双源口径（真机现宿主一致）。
- **第三轮复审收口（分片审核）**：_sanitize 补 DFS 染色回溯（DAG 共享对象不再误标 [circular]）；终极兜底骨架 k/id 显式字符串化 + try/catch 免疫（BigInt/病态 k/id 不再二次抛错冒泡，String(Symbol) 特例经探针证实安全）；清 _bridgeStatus 陈旧注释与测试别名死写。
- **第四轮全量复审（5 分片 fresh-eyes）**：lock 竞态 ENOENT 盲区修复（持有者竞态窗内释放不再误判 lock-unreadable 只读，回外层重试 wx）；盘根部署 rawRef 防护规整（resolve 尾分隔符双写致恒误拒）；classifyMiss 时钟回拨守卫（负差值不再误标 compress-repay）；decompress-audit 非法 t 防护；daily-snapshot 锁状态区分 ENOENT/半截；README 手动 patch 指导补 auto:false（双压缩竞态根因，12-08 事故）；已知边界新登记：POSIX 下 0 字节陈旧锁自愈的理论竞态（触发极难，Windows EBUSY 天然免疫）。
- **第四轮续（片1/2/3a）**：桥接锁重试补超时 race（宿主挂起不再泄漏 _bridgeInFlight）；autoReconcile 补 sidOverride 会话快照（foldBridge 链 settle 后仍归发起会话）；wj_unfold 补影子模式闸门；_compactionEvents 为旧 range-only fold 补 ids 载体（m5.8 前账本折叠消息不再蒸发）；骨架兜底求值 thunk 化（_safeStr 模块级，get-trap Proxy 全链路不冒泡）；models 表条目形状/域校验（khatPrior 非法不再 fail-open 永不折叠）；recordUnfold 块存在校验 / recordFold ids 重复校验 / append 劫持防重复包装 / _apply mut 状态防护 / compress 清理失败不吞错 / _sanitize Date 对齐 ISO / estimate history 首条槽位零值不空烧 / createWanjuan readOnly 传播。
- **收口轮（2 片独立验证）**：onWarn 模板求值并入 _safeStr（兜底路径第二冒泡点，探针实证）；冷启动踢脚补 sessionId 快照（踢脚体内多 await 期间会话可被改写）。
- **第 11-23 轮复审（workflow 分片模式 + 收敛判定，2026-12-10/11）**：迁移到 workflow 编排（结构化 JSON 返回 + 单片失败隔离，nvidia4/5/6 变体模型轮换交叉验证）。重点修复：restore file 模式 rawRef 越界校验（同防线家族漏网）+ 全 gone 幂等改 null + mode 前置校验（BAD_MODE）+ promote 环保护改路径数组语义（菱形合法 DAG 不再误判损坏）+ 空 query 与 search 输出侧脏值清洗；normalizeUsage num() 负值拒绝 + recordOne tok 布尔/数组排除；lock 终审 catch 捕获错误对象 + EEXIST 分流（竞争与磁盘故障口径分离）；limbo 宽限窗改状态标志（英文 abort reason 传播防双 end）；live 区间回退即提交；estimateTok 提取回退保值 + thenable 全形态防崩 + 精确路径 1e9 钳制 + _tokenizerKey JSON 编码消碰撞 + 注册双非空校验 + 透传链打通（8 个调用点接入 {provider,model}，适配器从死开关变可用）；khatPrior [0.5,5.0] 域校验（冷启动 fail-open 封口）；gate NaN+负值 fail-closed；createWanjuan 数值参数正数校验（0/''/NaN 穿透封口）；summarize/classifyMiss ≥0 双拦；_windowCache JSON key（'/' 碰撞同型）；replay 段级 ENOENT 容忍（并发归档竞态）；segSize 实测回填 + 尾查补写计数；compactNow 清空后重放失败重试+degrade；promote 先校验后注册（幽灵父块）；wj_decompress file 模式父块路径数组与 context 消息数组消费分离（预算闸门契约对齐）；console 死信道族收口（owner.json 收编异常/diagnose readAll 坏行/blocks 坏行/lock 7 处 onWarn 全部接入 pushLog 或 onWarn 透传族）；_safeStr BigInt 同格式；M6 审核修复（异步适配器 reject 防崩/校准置信度落盘白名单补齐）。新增约 12 钉；收敛判定第 23 轮双片零发现。
- **M6 合并（试验特性）**：模型专用 tokenizer 适配器——宿主经 `registerModelTokenizer(provider, model, countTokens)` 注入同步精确计数函数，失败/非法值/异步结果安全回退启发式估算；`estimateTok(content, {provider, model})` 签名向后兼容；`getTokenizerDiagnostics()` 诊断统计；estimate 校准置信度（prior/low/medium/established）与样本数入档。试验状态：尚未接入所有生产入账路径（主路径 recordOne 透传链已打通）。
- 本补丁是稳定性加固候选，不代表已通过 DSH Desktop 真机崩溃验收；完整 `npm test` 仍需在依赖完整的环境执行。

## v0.10.1（2026-12-05）

- **wj_decompress 档案只读**（第 15 轮设计裁决，用户决策「改为不消费」）：context 模式调阅原文**不再消费块**——旧语义下调阅一次即 recordUnfold，指纹探针随后把「不在表面」的消息驱逐，raw 沦为孤儿被归档（摘要搜不到、原文取不回，与 DESIGN 目标 4 冲突）。新语义：块保持折叠、**可反复调阅**；误折叠纠正走 wj_unfold（显式 + content 回灌）；只读实例可调阅档案（写账本闸门随消费语义退役）
- 第 15 轮收尾四项：CI 加 Windows 矩阵 / package-lock 版本同步 / files 补 CHANGELOG / Config schema 五项补 default
- 测试 292 全绿（node 20/22 CI 双矩阵）

## v0.10.0（2026-11-29 发布，12-01 收口）

- **M5 交付版**：归因九类（真机 1266 条遥测六类命中）/ fold 快照 / content 回灌 / 分批折叠 / 切窗预警 / wj_report 实例状态段
- **第 13 轮全量终审**：源码接缝 fresh-eyes + 测试-文档-真机一致性——1 P1 + 2 P2 + 8 P3 全清（含 foldSeq 变量遮蔽、工具层 this.pushLog TypeError 两个 own-bug）
- **工程化**：GitHub Actions CI（node 20/22 矩阵）· CHANGELOG · raw 尺寸上限 16MB（写前拒绝+分批指引）
- **模糊测试轮**：宿主边界 500 轮畸形事件 + 22 种工具参数 + 10 种 config——零击穿
- **nudge 实战边界**：过期候选可行动提示（已折叠指块号 / 已驱逐无需操作 / 跨会话提示）
- **第 15 轮复审**：P1×1（wj_decompress 预算闸门）+ P2×8（紧急折叠批间毒丸隔离 · 最小收益门 · nudge 降频 key 按起点 · 渲染上限 · 只清命中候选 · pre-step 不跨会话捡 pending · calib 60s 节流 · 陈旧空锁自愈）+ P3×4（rawRef 越界防护 · tokenizer text/thinking 双轴）
- **外部复审两修**：pendingCompress 存在性守卫（扫盘块号撞号双写窗口封口）· recordFold 半途失败按落地态分流（未入账删文件 / 已入账保文件 + 降级登记）
- 测试 266 → 292 全绿；CI 全矩阵绿

## v0.9.0-m5.13（2026-11-29）

- **全量终审 + 收尾修复**：两子智能体并行终审（源码接缝 fresh-eyes / 测试-文档-真机一致性），1 P1 + 2 P2 + 8 P3 全部修复
- 关键修复：wj_unfold 工具层 `this.pushLog` TypeError（R12 own-bug 镜像）；foldSeq 变量遮蔽（autoReconcile 抢跑架空 R9-P3-1）；wj_unfold 回灌尊重账本 rawRef；月报根锁行读数据根（多会话假阴性）；Diagnoser 构造期 mkdir readOnly 守卫；fold 合并补 children/promotedInto 两轴；calib 落盘合并读盘（跨会话丢样本封口）；daily-snapshot calib wrapped 格式兼容
- 真机归因验证：1266 条带 boot 戳遥测，六类新归因全部命中（restart 21 / abort 15 / ttl-suspect 11 / switch-model 4）

## v0.9.0-m5.9 → m5.12（2026-11-28/29，第 8-12 轮）

- **wj_report 实例状态段**（readOnly/根锁/原因——静默只读瘫痪一个 report 可诊）
- **切窗主动预警**（host→host 来源守卫 + 基线生命周期：fallback 不洗基线）
- **分批折叠**（单批 ≤100K srcTok / ≤5000 条，批间串行桥接 + 竞态修复）
- **fold 快照**（stub 三有：tok/at/seq）+ **content 轴回灌**（F1）+ 部分回灌披露
- **readRaw 容错裁决**（tolerant 双模式，B-P2-9 关闭）
- **calib 版本化**（wrapped {version, records}）+ **fork-kill 真实崩溃注入**（B-P2-3 关闭）
- **数字防漂移卫生测试**（README 三处声明与实际用例数自动比对）
- 红队累计：2 P2（基线生命周期/守卫无钉）+ 17 P3 全清，抓出 3 个 own-bug（恒真断言、旧签名调用点、readRaw 双读）

## v0.9.0-m5.1 → m5.5（第 1-7 轮复审闭环，2026-11-28）

- **七轮「子智能体复审→修复」闭环**：222 → 261 测试；P0×3（根锁目录时序只读瘫痪 / 测试可删生产数据 / full-audit 重写被审账本）+ P1×8 + P2×25+ 全清
- **M5 归因分类九类交付**（restart/switch-model/rewrite/compress-repay/ttl-suspect/abort + 形态归因，月报环境桶）
- **设计/文档一致性**：DESIGN 实现状态横幅、README 偏差 13 组回写、exports 修正、数字口径统一
- 红队验证：0 引入回归，抓出 2 个 own-bug + 1 个真 bug（fold 覆盖丢快照）

## v0.9.0-m5.1 → m5.2（M5 开工）

- 折叠流去元数据化：ids 物化消息 stub，恢复重放有界（10 万消息重放 529ms → 24ms）
- 验收 7 风暴预算：Math.min(...spread) 栈溢出全清、单趟扫描建索引

## v0.9.0-m5.3 → m5.5

- Gate 拆分接线（classifyWaterMark 阈值单点化）；Observer/Fingerprinter 终局删除（内联超越）
- Config schema 声明（schemastery，设置页地基）；周度哨兵接入验收 16/15

## v0.8.x（自愈与存储加固）

- v0.8.0 根锁 LockManager（第二实例只读降级，双写撕裂入口根绝）
- v0.8.2-5：故障注入验收首批（writeBlock 原子化 / search 显式排除撕裂块 / 锚点重解析 / 撞锁路由 / 动态超时 / 孤儿档案回收）
- 架构批评处置：ADR-25 三公理 + decompress 档案免责声明 + 手动折叠自述脚注

## v0.7.x（模型自适应）

- baseline 附加量模型（结构性开销改加法，k̂ 回归纯估算误差）
- M5.1 指纹精确驱逐（覆盖最老收缩与中部空洞，零误驱逐）
- 启动回溯入账（挂载时从宿主表面反向重建历史）
- 四层源码审查修复批（B/C/D/E 层，197 → 227 测试）

## v0.6.x（真实接管与自愈）

- M3 水位自动折叠 + M3.5 宿主 compaction 桥接 + 动态窗口感知（自学习落盘）
- M4 自愈全家桶：恢复 / mut 突变吸收 / 摊销对数压缩 / 突变嗅探 / 锁自愈 / signal 中止
- 补桥对账 + 自动补桥限流 + failed 冷却 + 双 end 三重防护
- 多会话隔离（每会话独立账本目录 + 收编归属持久化 + 目录碰撞防护）
- wj_unfold / wj_reconcile 工具加入；k̂ 冷启动保护；水位止血（观测 > 预测）

## v0.3.x → v0.5.x（M1-M2 宿主对齐）

- DSH apply(ctx) 方言适配、session/event 真挂点、raw fsync、影子模式、块时间锚、折叠渲染三段

## v0.1 → v0.2（M1-M2 内核）

- 事件溯源账本、手动折叠与恢复、锚点吸收、责任隔离、断电保护（106 → 126 用例）
