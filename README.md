# 万卷 (wanjuan)

> 读书破万卷。上下文像卷轴一样一折一折收起来，需要时再展开。
>
> 版本演进史见 [CHANGELOG.md](CHANGELOG.md)。

[![version](https://img.shields.io/github/v/tag/05shizuku/wanjuan)](https://github.com/05shizuku/wanjuan/releases) [![tests](https://img.shields.io/badge/tests-381%20passing-brightgreen)](https://github.com/05shizuku/wanjuan/actions) [![node](https://img.shields.io/badge/node-%E2%89%A520-blue)](https://nodejs.org) [![license](https://img.shields.io/badge/license-MIT-lightgrey)](#-license)

**万卷** 是一个为 LLM 宿主（如 DeepSeek Harness）设计的**上下文压缩内核**。纯原生 Node.js ESM（>= 20），运行时零第三方依赖（唯一例外：Config schema 复用宿主同款 `@deepseek-ai/schemastery`，仅声明用，v0.9.0-m5.4a），以事件溯源（Event Sourcing）与「前缀纪律」为根基，解决长对话场景下的窗口爆炸与 KV 缓存失效问题。

**万卷是一套自运转系统**：折叠自动、桥接自动、补桥自动、校准自动、学习自动、恢复自动、突变吸收自动、崩溃自愈自动、多会话自动隔离、账本自动压缩、**nudge 自动送达**（80% 水位主动提醒模型压缩）——你正常聊天，它自己工作。

```mermaid
flowchart TB
    A["DSH 会话事件（多窗口）<br/>user/message · assistant/message · tool/result"] --> B["每会话独立账本<br/>append-only JSONL · 突变走 mut 吸收"]
    B --> C{"turn/end 水位检查<br/>estFinal ÷（窗口−输出预算）（动态解析）"}
    C -- "≥95%" --> D["自动折叠<br/>显式 ids · 保尾 20 条 · seqSpan 入档"]
    C -- "≥80%" --> E["提醒（日志）：点名可折区间"]
    D --> F["桥接宿主 compactRegion<br/>signal 可中止 · 超时兜底 · 崩溃锁自愈"]
    F --> G["宿主 checkpoint 摘要节点<br/>真实上下文同步收缩"]
    D --> H["补桥对账 wj_reconcile<br/>终态/瞬态分类 · 冷启动探针"]
    B --> I["摊销对数压缩<br/>ledger.0000 检查点 · archive 归档"]
```

## 💡 核心理念：每个 Bug 都有归宿

在长上下文场景中，最大的噩梦不是「截断」，而是「缓存全灭」。万卷直面宿主环境的泥泞：

- **拒绝背锅（责任隔离）**：请求遥测带 `missKind` 归因框架（`overrideMissKind` 注入口已预留）；v0.9.0-m5.7 起产出 `new / compress-repay`（预期内）与 `restart / switch-model / rewrite / ttl-suspect / abort / host-bootstrap / provider-miss / unattributed`（异常侧七类，月报新增环境桶），不虚报命中率。
- **自我愈合（锚点吸收）**：宿主偷偷改了历史？万卷不在历史中重写，而是追加 `mut` 事件吸收突变，让账本真正收敛，告别死循环。
- **绝对容错（断电保护）**：写到一半断电导致账本坏行？跳过坏行并大声告警；下次追加前自动隔离崩溃半行（补换行符），新事件绝不陪葬。状态文件（桥接状态/自学习窗口）原子写，多进程下不读半截。
- **多会话隔离**：每个会话独立账本目录，A/B 窗口的折叠互不干涉；进程内单线程串行追加，跨进程依赖 profile 隔离。

## 🏗 里程碑（M1 → M5，M5 已交付 v0.10.0）

| 阶段 | 内容 |
|---|---|
| **M1–M3 观测与折叠** | 全词汇入账 + 四工具 + 两段式水位引擎（80% 点名区间提醒 / 95% 自动折叠保尾 20 条，UUID 主机走显式 ids） |
| **M3.5–M3.9 真实接管** | 桥接宿主 `compactRegion`（五层真机契约）+ 动态窗口与自学习 + 校准入档 + 自动补桥（终态/瞬态分类）+ 日志落盘审计 |
| **M4 自愈** | 重启恢复 · `mut` 突变吸收 · 摊销对数压缩（启动重放有界）· 突变嗅探（TTL）· 崩溃遗留锁自愈（冷启动主动探针 + busy 反应式双通道）· `signal` 信号中止 · failed 桥接冷却（跨量级切窗口保护，v0.6.24） |
| **M4.5+ 多会话与精度** | 多会话隔离（每会话独立账本目录，首会话收编旧账本升级无感）· `estimateTok` CJK 口径（字符串/ContentBlock 数组同源，中文不再低估 2-3 倍）· bundle 自带 `compaction-basic` 启用（纯 ASCII patch）· 启动环境探针 · 折叠节省估算 · 估算口径统一（`src/tokenizer.mjs` 单一来源，nudge 1.0 低估一并修复） |
| **M5 智能提醒（✅ 已交付）** | M5.2 送达路径真机实证（`agent/pre-step` waterfall 注入，`source.kind` 必填——裸消息宿主崩溃已探明）· **NudgeManager 正式接线**（80% 水位产出 → pre-step 送达模型 → accept/reject 降频生命周期）· k̂ 冷启动保护（observed 钳制 + 双向偏差披露，v0.6.30） |
| **M5.6 复审轮（2026-11-28）** | 第一轮 4-子智能体全量复审 + 修复：P0×3（新装根锁 ENOENT 只读瘫痪 · 测试可删生产数据目录 · full-audit 重写被审账本）· P1×8 · P2×15+ · 文档-实现偏差 13 组；台账见 `docs/复审台账.md` |
| **M5.7–M5.17 复审闭环（✅ v0.10.0 交付）** | 十三轮+闭环：真机归因六类命中 · fold 快照/content 回灌/分批折叠/切窗预警/实例状态段 · 全量终审（foldSeq 遮蔽、工具层 this 误用两个 own-bug 抓出）· 模糊测试零击穿 · CI（node 20/22）· wj_decompress 预算闸门 · 紧急折叠批间隔离 · 空锁自愈 · 外部复审两修（pending 撞号守卫/fold 半途分流）· 292 测试全绿 |
| **v0.10.1–v0.10.2 稳定性与 M6（✅ 已交付）** | v0.10.1 档案只读语义（decompress 不再消费块，可反复调阅）· v0.10.2 **23 轮全量复审约 196 处修复**（子智能体分片 fresh-eyes + workflow 编排，nvidia 变体模型轮换交叉验证，发现率收敛至 0/轮；台账见 CHANGELOG）· **M6 模型专用 tokenizer 适配器**（试验接口：宿主经 `registerModelTokenizer` 注入精确计数后生效，失败安全回退启发式；主路径入账透传链已打通，模型切换历史重算与全路径精确计数未实现）· 326 测试全绿 |

### M3 的两个关键修正

- **`estimator.estRaw` 不是方法**：它是 `estimate()` 返回值的字段。水位 = `（estFinal + baseline）÷（窗口 − output reserve）`，其中 `estFinal = estRaw × k̂ × 1.05`，baseline 为结构性开销附加量（v0.7 交付）；output reserve 全额扣（v0.10.4 对齐官方 `resolve_max_tokens` 语义：prompt + max_tokens ≤ context_limit，仅 output ≥ window 病态跨源组合钳 window×10% 防死循环）；同一模型在 30 分钟内有真实 usage 时，分子使用本次 input 加上回复及后续新增的活跃消息。校准本次 input 时排除本次回复。k̂ 用真实 usage 做按模型 EMA 校准（α=0.2，半衰期约 3 样本、约 15 轮收敛；5 个样本后脱离先验），入档可观测。
- **宿主消息 ID 是 UUID**：字典序 ≠ 时间序（实测不单调）。折叠一律走**显式 ids 列表**，绝不传 range 端点——`ledger.recordFold`、`compressor.compress`、`wj_compress` 工具三处齐备。

### M3.5 为什么桥接宿主 compaction，而不是自己改请求

宿主三条瀑布全查证过：

- `agent/pre-step`：只给本轮新进的 `UserMessage[]`，历史不在场；
- `agent/request`：契约明文 **"cannot mutate messages"**，`LlmCallConfig` 只有控制项；
- `llm/stream`：LOOP 请求的 `messages` **深度冻结**（reconstructability 原则：请求必须是会话日志的纯函数）。

唯一合法入口是 `ctx.compaction.compactRegion(startSeq, endSeq, agent)`——成功后真实日志区间替换成一个摘要节点，模型可见、缓存责任归宿主。万卷在账本里记录事件 `seq`（SessionSeq），完成「账本消息 → 真实日志区间」的映射；服务缺失时优雅降级为只折账本。

### 真机契约五层（每层都是实测踩出来的）

| 层 | 坑 | 解法 |
|---|---|---|
| ① 访问控制 | 直接 `ctx.compaction` 抛 `cannot get property without inject` | `inject` 声明 `compaction`（及 `llm`） |
| ② agent 形态 | 裸传 Session 抛 `reading 'surface'` | 包装 `{ session, options }`（宿主内部走 `agent.session.surface`） |
| ③ whole-surface 稳定性 | 摘要期间表面变化即弃 | 手动路径 **await 宿主摘要完成**再返回工具结果 |
| ④ 净收益检查 | 宿主拒绝越压越大（checkpoint 摘要 ~1.2K token 起步） | 跨度需远大于摘要成本，小跨度转终态跳过 |
| ⑤ 边界配平 | 起点拆散 tool-call/result 对、终点 step 未闭合 | 起点自动回退到最近 user 消息；软失败入补桥队列 |

宿主压缩失败为**软失败**：告警入日志，账本折叠照常生效，欠账由补桥体系清理。

## 🧰 工具面

| 工具 | 作用 |
|---|---|
| `wj_compress` | 折叠指定消息为摘要（`ids` 显式集合优先，`range` 二选一；内置 KEEP/DROP 哲学） |
| `wj_reconcile` | 补桥：对宿主压缩未打通的历史块补发 `compactRegion`，消除「账本折了、真实上下文还在」的错位 |
| `wj_decompress` | 恢复折叠块原文 |
| `wj_search` | 在折叠块中检索（子串/连续短语；块摘要+主题） |
| `wj_unfold` | 纯账本记账修复：把折叠块消息恢复为活跃（不投递原文；误折叠纠正，v0.6.33） |
| `wj_report` | 磁盘账本报告 + 最近日志环；可选 `logTail` 深读落盘日志（事故现场审计） |

## 🛠 架构亮点

- **事件溯源账本**：`msg / mut / fold / evict / unfold / promote`，坏行告警、断电保护、多会话隔离。
- **三段式估算**：`est_raw → × k̂ → × 1.05 偏置`，贝叶斯先验，真实 usage 按模型 EMA 校准且入档可观测。
- **动态窗口感知**：宿主注册表实时解析 `contextWindow`，换模型零配置自适应；解析结果自学习落盘，重启后兜底链依然精确。
- **日志环 + 落盘审计**：内存 30 条（`wj_report` 展示）+ 落盘 `wanjuan.log.jsonl`（256KB 轮转留尾 100 行），重启不丢。
- **账本对数压缩**：等价极简流 + 旧卷归档，月度会话的启动重放延迟有界，原文可达不变式始终成立。
- **多会话隔离**：每会话独立账本目录（`sessions/<sid>/`），折叠不跨会话混选、桥接 seq 恒为本会话位次；首个会话自动收编根目录旧账本（升级无感）。
- **桥接超时兜底**：宿主摘要挂死 180s（`bridgeTimeoutMs` 可调）转瞬态失败，不永久阻塞手动路径。
- **自包含依赖**：bundle patch 自动启用宿主 `compaction-basic`（纯 ASCII patch 文件，防编码事故），安装即完整。
- **启动环境探针**：压缩服务缺失时启动即大字报警，绝不静默待机。
- **防弹测试**：381 个自动化测试用例（含大量失败注入 + 宿主边界模糊测试），`node --test` 全绿（用例数由 bundle 卫生测试自动比对 README 三处声明，防漂移）。
- **账本 append 无 fsync 的取舍（v0.7.7 明示；v0.9.0-m5.9 权衡评估定案）**：断电最多丢尾部事件；块原文（raw）带 fsync 永远完整；重启后由指纹探针从宿主表面重建。评估（量级估算）：给每条 append 加 fsync ≈ 0.5-2ms/事件（10 万事件会话累积 50-200s 阻塞，不可接受），WAL 组提交可解但复杂度不成比例——现状四层各自匹配恢复语义（①账本 append 数据面：丢尾部→回溯重建兜底；②raw/meta/compact 原文面：已 fsync；③requests 遥测面：可丢；④wanjuan.log 审计面：可丢），维持现状。

## 🧩 已知未接线（预留模块）

以下模块代码在库内、有测试保护，但尚未接入生产路径（DESIGN 规划的 L2 决策层与 L0 遥测，实现覆盖约六成）：

| 模块 | 现状 | 计划 |
|---|---|---|
| `fingerprint` 类 | ❌ **v0.9.0-m5.3 类已删除**（M5.1 内联探针为维护版：readOk/drift 护栏 + 驱逐明细审计） | 采样对账算法在 git 历史；其余保留观察 |
| `gate` | ✅ **v0.9.0-m5.3 已拆分接线**（`classifyWaterMark` 纯函数，0.80/0.95 阈值单点化；旧增速门语义由 M5.2 降频生命周期取代） | L2 决策层如需增长门可基于此扩展 |
| `nudge`（NudgeManager 类） | ✅ **v0.6.29 已接线**（M5.2 探针实证送达路径） | 80% 水位产出 → pre-step 注入模型 → `wj_compress` 命中即 accept / 未消费即 reject 降频；验收指标「主动压缩率 30%」观察中 |
| `report.buildReport` | ✅ v0.6.19 已接线 | `wj_report` 现附完整月报段（命中率/责任归属/块统计；归因数值 M5 充实） |
| `Observer` | ❌ **v0.9.0-m5.3 已删除**（薄壳被生产内联超越：k̂ 校准直连 estimator + baseline/degraded/持久化） | — |
| **v0.7 模型自适应**（✅ 已交付） | 复审推演沉淀 + 模块审计 | ✅ 已交付：baseline 附加量模型（estFinal = estRaw × k̂ × 1.05，baseline 在水位处加法吸收）· M5.1 指纹精确驱逐（不在表面且宿主已推进到其后，零误驱逐）· 启动回溯入账（surface 反向重建，幂等）· 超窗口桥接降级 skip · host-bootstrap 归因类别 · Math.min(...spread)→reduce 防栈溢出 · compress at=0 时间锚修正 · **orphan-mut degrade（v0.9.0-m5.9）** · **fsync 权衡评估定案（v0.9.0-m5.9，见「已知局限」）**。✅ **模型自适应待办全部交付（v0.9.0-m5.9/m5.10：切窗主动预警 · 分批折叠每批 ≤100K · orphan-mut degrade · fsync 权衡评估）** |

`classifyMiss` 归因分类 v0.9.0-m5.7 已扩展至九类：预期内 `new / compress-repay`；异常侧确定性信号 `restart / switch-model / rewrite` + 启发式 `ttl-suspect / abort` + 形态归因 `host-bootstrap / provider-miss / unattributed`（月报新增环境桶承接 restart/abort）。`seam` 探针依赖宿主 wire 层字节分歧检测，仍为宿主协同项（与 ADR-25 摘要模板注入口同清单）。

## ⚠️ 已知局限（如实披露）

- **压缩流格式（v0.9.0 / v0.9.0-m5.8 更新）**：压缩流不再携带折叠消息元数据（fold/evict 的 `ids` 数组在重放时物化消息存根，等价承载 wj_unfold 计数/再折叠保护）。**m5.8 起 fold 事件可选携带 `stubs` 快照（tok/at/seq）**：新流重放的 fold 存根「三有」，月报 NaN、锚点扫描与指纹驱逐对存根失明等退化消除（**evict 存根仍三无**——设计裁决见 docs/fold快照设计草案.md「明确不做」）；旧版本万卷读新流（未知字段忽略）回退三无存根现状、静默缺失折叠消息记录——归档卷仍持全量历史、原文可达；跨版本混用请以最新版本为准。超 2 万条折叠不带快照（字节防膨胀保险丝，记 degraded: stub-snapshot-skipped）。

- **Token 计量**。入账优先使用宿主提供的有效 `tok`。未提供时，已注册的模型 tokenizer 计量文本，其余情况用启发式估算。切换模型不会改写历史消息的 `tok`。未提供 `seq` 时，用回复 ID 和入账顺序估算增量，乱序到达的旧消息可能影响结果。
- **档案调阅**。`wj_decompress(mode:"context")` 按最终 JSON 文本估算，包含元数据、转义和图片字段。上限为 24,000 token 和 500 条消息，先到者为准。截断时保留完整消息并提示未返回的条数，首条就超限时请用 `mode:"file"`。此预算只覆盖工具返回的文本，宿主额外包装和本轮剩余窗口另计。
- **归因分类置信度边界**：`missKind` 已覆盖预期内与异常侧九类；其中 `ttl-suspect / abort` 属启发式归因，`host-bootstrap / provider-miss` 属形态归因，`unattributed` 是证据不足时的保守出口。不要把启发式标签解释为供应商或宿主的确定性责任结论。
- **宿主 compaction 异步契约**（上游问题，已报备）：宿主的自动摘要是异步的（可跨 turn 边界），而 loader 要求 compaction/start+end 关在同一个 turn 内——摘要失败或迟到时 end 落在 turn/end 之后，整本日志被判损坏，会话从侧栏消失（磁盘档还在）。万卷侧已修两刀：补偿前等待重扫（防双 end）+「no open turn」挂起重试（防终态停摆）；根治需宿主 loader 容忍跨 turn 的 compaction 对。
- **k̂ 冷启动双向偏差**：万卷挂载时账本只见挂载后的新增消息，挂载前历史（system prompt / tools / 对话）账本看不到。v0.6.30 的 observed clip（[0.5, 5.0]）阻止 k̂ 飞百倍（k̂=118 → 5.0），但引入两个持续偏差：**早期低估**（estRaw 小时 estFinal 远低于真实 input，该折不折）、**中期虚高**（estRaw 涨到几十万后 k̂ 仍停在 5.0 未收敛——EMA α=0.2 半衰期约 3 样本、约 15 轮才收敛——estFinal 虚高约 5 倍，可能误触发折叠）；约 15 轮后收敛到 ~1.0 恢复准确。根治方案 baseline 附加量模型已交付（`estFinal = estRaw × k̂ × 1.05`，baseline 在水位处加法吸收）。可观测信号：`requests.jsonl` 的 `degraded: khat-observed-clipped`。
- **跨量级切窗口**：从大窗口模型切到小窗口（如 1M → 256K）时，首轮会全量折叠账本；若宿主 compaction 因超窗口失败，账本保持折叠、宿主侧上下文需重启 DSH 或开新会话恢复（failed 桥接已有 30 分钟冷却，不会无限重试）。建议跨量级切换时主动开新会话。
- **输出预算**。同一插件下各会话共享宿主解析的窗口和有效的 `defaultMaxTokens`。宿主省略输出预算时，保留已有预算。已有模型条目但没有该字段时按 0 处理，完全未知的模型暂按 128000 窗口、8192 输出预算处理。宿主异步查询完成前沿用已有值，单次请求额外指定的输出上限可能不同。
- **Windows 会话目录**。新目录避免大小写、尾点与设备名冲突。旧映射冲突时会记录警告并隔离冲突项，原文件保留。已混写的历史消息需要人工核对归属。

## 📁 数据文件一览

| 文件 | 内容 | 增长策略 |
|---|---|---|
| `ledger.NNNN.jsonl` | 事件溯源账本（分卷） | 超阈值对数压缩，旧卷入 `archive/` |
| `block.bN.json` + `block.bN.raw.jsonl` | 块元数据 + 折叠原文 | 随折叠增长；`wj_decompress` 的原文来源 |
| `requests.jsonl` | 请求遥测（校准/归因） | 5MB 轮转留尾 2000 行 |
| `models.learned.json` | 自学习窗口（跨重启） | 每模型一条，极小 |
| `host-bridge.json` | 每块宿主桥接状态 | 每块一条，极小 |
| `models-calib.json`（数据根） | k̂ EMA 校准状态（按模型，跨会话共享） | 30s 节流落盘，极小 |
| `calib.json`（会话目录；首会话收编根目录时落数据根*） | baseline / lastRealInput（会话校准持久化） | 60s 节流落盘，极小 |
| `owner.json` | 根目录收编归属（首会话 sid） | 一次写入，tmp+rename 原子 |
| `dirmapping.json` | sessionId → 目录名映射（碰撞防护） | 每会话一条，极小 |
| `wanjuan.lock` | 根锁（持有实例 pid/boot） | 插件运行期存在，进程退出释放。**勿手删**：运行期删除会打开双写窗口（F5a 决策：文档化不修） |
| `wanjuan.log.jsonl` | 审计日志 | 256KB 轮转留尾 100 行 |

\* 首会话被收编到根目录时，其 calib.json 落在数据根而非 sessions/<sid>/——owner 采纳路径的副作用，行为正确但排查时容易看漏（第三轮复审提示）。

## 🧭 快速开始（Quick Start）

```bash
# 获取代码并自检
git clone https://github.com/05shizuku/wanjuan.git
cd wanjuan && npm test        # 预期 381 个用例全绿

# 挂进 DSH profile（junction/软链到 profile 的 node_modules）
# Windows: mklink /J "<profile>\node_modules\wanjuan" "<本仓库>"
```

1. **数据目录**：`dsh.bundle.patch.yml` 已自带 `dir: .wanjuan`，通常零配置。相对 dir 会自动锚定到「node_modules 里有 wanjuan 的 profile」（多 profile 时优先已有 `.wanjuan` 数据者；可用 `DSH_HOME` 指定宿主根；锚不上落影子兜底）——v0.9.0-m5.6 起数据目录创建先于根锁，**新装不再误入只读**
2. **启用宿主压缩**：零操作——v0.6.18 起 bundle patch 自带 `compaction-basic` 启用；若你的环境仍缺失，才需在 patch 层手动加 `{ id: compaction-basic, disabled: false, config: { auto: false } }`（`auto: false` 必不可少：关闭宿主自动压缩引擎，压缩泳道归万卷独家接管——2026-12-08 双压缩竞态致宿主崩溃的根治，见 dsh.bundle.patch.yml 注释）
3. **验收**：正常聊天几轮后对模型说「调 wj_report」——看到请求遥测与日志环即接入成功；水位到线时会出现 `自动折叠完成` / `宿主原生压缩完成` 的成对日志
4. **出问题时**：`wj_report { logTail: 100 }` 深读落盘日志，事故现场不用重启

## 📦 作为 DSH 插件接入

包内自带 `dsh.bundle.patch.yml`（`dsh.bundle.patch` 字段声明）。核心配置：

| 配置 | 默认 | 说明 |
|---|---|---|
| `dir` | — | 数据目录（相对 profile 数据目录，如 `.wanjuan`） |
| `shadowMode` | `false` | `true` 时退回影子模式：折叠只提示、水位引擎关闭 |
| `logToFile` | `true` | 日志落盘审计；`false` 仅内存日志环 |
| `bridgeTimeoutMs` | `180000` | 宿主压缩桥接超时（毫秒），超时转瞬态失败待补桥 |
| `windowTtlMs` | `1800000` | 窗口缓存 TTL（毫秒），宿主配置突变的嗅探周期 |
| `compactionThreshold` | `5000` | 账本对数压缩的事件数阈值（超大 sessions 可调低） |

> 注：宿主侧需启用原生 `compaction-basic`（`{ id: compaction-basic, disabled: false, config: { auto: false } }`——`auto: false` 关闭宿主自动压缩引擎，防止与万卷双压缩竞态）以提供压缩服务；缺失时万卷优雅降级为只折账本。

## 📜 License

MIT

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
