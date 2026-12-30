<!-- 文档分类: MGMT-PLAN-012 | 阶段: 项目管理 | 原路径: 新建 -->
# [MGMT-PLAN-012] 对标星瑶 Y-code v1.4.4：内核可靠性差距补齐方案 —— 2026-11-30

> **上游依据**：人提供的 22 维对比表 + Gitee 实抓（`gitee.com/feng-chenhao/xingyao-y-code`，v1.4.4，38 个 tag，dev 分支 1253 commits，MIT，49 star / 9 fork）。
> **仓内前序**：[MGMT-RPT-029] khy-os vs Y-code 能力矩阵（2026-08-26，结论「多数差距有机械等价物」）、[DESIGN-ARCH-105] ycode 第三轮增量借鉴调研报告（2026-09-15，v1.2.27 时点，P-01~P-08 八项提案）、[MGMT-PLAN-011] 开源对标取长补短学习计划（2026-10-10，L1–L8 已完）。
> **性质**：方案。本轮**不改任何生产代码、不 bump 版本、不推送**；借鉴项按 B-P2 七字段提案，内部收口项标注「非借鉴」，每项落地走既有或新建任务面。
> **与前三轮的分工**：029 回答「能力有没有」，105 回答「v1.2.27 增量借什么」，011 回答「45 项目矩阵落后格学什么」，**本文回答「v1.4.4 时点，22 维对比表里哪些是真缺口、怎么收口、公开设计怎么补」**。
> **本轮取证时间**：2026-11-30。本仓并发会话活跃，文中行号仅供定位，判据以符号名为准。

---

## 〇、一句话

**22 维里 11 行是误判或部分误判**——表格把「星瑶 README 写了」当成「khyaihub 没有」，
而实测 khy 在工具数（198 vs 94）、上下文缓存（五要素全有）、扩展生态（43 技能 / 12 插件子命令 / 19 MCP 预设）
三个维度**反向领先**。内核可靠性五件套 khyaihub **已有对等或更强实现且默认生效**，
真缺口收敛为 **6 项收口 + 1 个元问题（公开设计层缺失）**。

三条展开：

1. **方法论沿用 029**：先查机械等价物，再判断是否真缺。星瑶的强项是「README 把可靠性写成
   产品级承诺」；khy 的对等物散落在代码与 200 份设计文档里——**看不见 ≠ 没有，但看不见本身是问题**。
2. **真缺口 6 项**：AI 回合事件 Journal（P-03 待立项）、补跑+延迟执行、recorder-coverage 门接线、
   recall 契约+压缩器接线、tokens/s 回合指标、LICENSE 载体+tag 恢复（后两项需人拍板）。
3. **元问题**：五件套中四件（状态机 / Journal / 撤销 / 指纹）**没有 README 级或设计总册级的公开设计**
   （压缩维度有 [DESIGN-MATH-005] 数学建模可对标）。本方案最便宜的产出不是代码，是一份
   「内核可靠性设计总册」——把已做深的实现对成外部可对照的设计承诺。

---

## 一、核实方法与口径

| 项 | 口径 |
|---|---|
| khy 侧 | 四个只读核查代理（TUI 体验 / 内核基础设施 / 工具与扩展 / 记忆子系统）+ 两个 load-bearing 声明第一手 grep 复验 |
| 星瑶侧 | Gitee 仓库页实抓（2026-11-30）；本轮**未克隆源码**，借鉴方式判定全部取 `idea` / `reference`（本仓无 LICENSE 文本载体，B-S4.1 已排除 verbatim/vendored/fork） |
| 判定分级 | **误判**（有对等或更强实现）/ **误判-反向**（khy 更强）/ **部分误判**（机制在、特定形态缺）/ **部分真缺口** / **真差距-非代码** / **需人拍板** |
| 对比表口径（重要） | 人提供的 22 维表中，khyaihub 列多为**自评/宣称级**判断——「未宣称」「未实测（工具簇按需激活）」这些单元格即自评痕迹：填表依据是文档与自我描述，不是代码。星瑶列亦为其 README 宣称。**两列都未经核实，本表 §二的判定全部升级为代码核实级** |
| 证据形态 | `路径:行号` + 符号名；两个 2.5 个月前的 stale 声明（`validateRecorderCoverage` 未接线、FSM 只做观测）已第一手重验，结论见 §三。**本文的核实是静态代码级（grep/read），不是运行时实测**；运行时行为级验证（崩溃模拟、tokens/s 实跑、补跑场景）留给各收口项的验收判据 |

---

## 二、22 维逐行核实

> 「原判」列取自人提供的对比表；「实测」列全部有路径证据。

| # | 维度 | 原判 | 实测判定 | 证据（khyaihub 侧） |
|---|---|---|---|---|
| 1 | 双形态界面 | 星瑶更完整 | **误判** | khy 三形态：TUI（`cli/` 192+ 文件）+ Electron 桌面（`desktop`）+ Web 管理 UI；星瑶为 TUI + pywebview GUI 双形态 |
| 2 | 终端体验 | 星瑶领先 | **部分误判** | 主题 8 套（`themeRegistry.js:210`）、Markdown 双渲染器（`markdownRenderer.js:823/892`）、思考流（`repl/thinkingRender.js:45`）、@挂载（`atMentionInject.js:97`）、Tab 补全（`router.js:3429`）全在；**真缺口仅 tokens/s**（`turnStats.js:104` 只拼 elapsed/toolCount/tokens） |
| 3 | 工具数量 | 星瑶 94 占优 | **误判-反向** | khy 默认注册 **198** 个（`tools/index.js:133-271` 三阶段自动发现，实测 `TOTAL=198`）；工具面经 `effectiveToolSurface.js:142-147` 提取 |
| 4 | 多模型网关 | khy 领先 | 确认 | 16 适配器级联 + 熔断 + 人民币计价（`aiGateway.js`），星瑶无对等物 |
| 5 | 子代理编排 | 平手 | **部分误判** | khy 30 种内置类型（26 JS + 4 Markdown，`agents/` 42 文件）vs 星瑶 5+自定义；嵌套默认 2（`AgentTool/index.js:183-186`）vs 星瑶 3；依赖感知并行两家都有（`subAgentOrchestrator.js:324` + `dependencyWaveScheduler.js:158`）。互有胜负，非平手 |
| 6 | 计划/工作流 | 星瑶更完整 | **误判** | khy：PlanTool 族（Plan / EnterPlanMode / ExitPlanMode / PlanRetry / VerifyPlanExecution）+ JSON 图 DAG 执行器（`workflowExecutor.js:2`，`MAX_STEPS=1000`，fail-closed 节点类型 + `check-workflow-node-parity.js` 漂移守卫）；星瑶：`.dwf.ts` + 自动生成同名技能。形态不同，均完整 |
| 7 | 内核状态机 | 星瑶领先 | **部分误判** | khy FSM **已驱动热路径且默认开**：`fsm.js:133-137`（非法转移 `{ok:false}` + history，设计上不抛）、`flagRegistry/index.js:3283`（`KHY_FSM_ENABLED` default-on）、`toolUseLoopCore.js:196-208`（8 处 fire）、`replSession.js:1860`（约 50 处）、TUI 消费（`useQueryBridge.js:543-551`）。差异是 **fail-soft vs fail-loud 语义**，不是有无 |
| 8 | 崩溃恢复 | 星瑶领先 | **部分误判** | 星瑶四要素 khy 都有对等物：WAL + CAS 同事务认领（`taskBoard.js:195-198/285-289/622-646`）、owner 租约 + 心跳 fail-closed（`ownerLease.js:363-378/417-438`）、interrupted 不自动重放（`agenticHarnessService.js:211-212` + `resumeAdvisor.js:19-21`，显式 resume 才重武装为新回合）、崩溃痕迹检测（`toolLoopJournal.js:313-335` findIncompleteRuns）。**真缺口：AI 回合事件 Journal**（正文与事件同事务）——即 P-03 |
| 9 | 上下文缓存 | 星瑶领先 | **误判-反向** | 星瑶四招全有且更深：命中率可观测（`cacheWarning.js:85-92` + `cacheMetricsTruth.js:165-177`）、稳定前缀 `cache_control` 三断点（`claudeAdapter.js:2944-2957` + `promptCacheOrder.js:36-97` 易变段 dead-last）、插入式折叠复用主请求字节（`compactionStages.js:68-116`，纯本地无额外模型调用）、前缀形状 SHA-256 + 命中率跌破归因（`promptPrefixShape.js` + `aiGatewayGenerateMethod.js:2211-2227` + `cacheWarning.js:266-276`）+ golden 字节锁（`systemPromptBoundary.test.js:26-60`）。公开设计深度：khy 有数学建模（[DESIGN-MATH-005]），星瑶是 README 级 |
| 10 | 长期记忆 | 星瑶领先 | **部分误判** | 四类记忆（`memoryBridge.js:32-38`）+ Dream 双引擎（`memoryDreaming.js:24-44` + `autoDream.js:8-12`）+ 项目画像（`projectProfile/index.js:28-64`）+ 自我演化（`evoEngine/index.js:29-51`）+ 每日日志 + `MEMORY.md` 索引（`memdir.js:482`）全在。真缺口：**recall 压缩前历史无专用契约**（有 FTS5 兜底 `sessionRecall.js:34-41`）+ **`memoryCompressor` 零调用方**（第一手复验：全 `src` 仅 `memoryBridge.js:7` 注释提及） |
| 11 | 撤销机制 | 星瑶领先 | **部分误判** | `/turn-rollback` 两阶段预检 + 冲突零写入（`turnCheckpointService.js:289-315/461-504`）+ durable manifest 原子写（`:91-96`）+ rolledback 终态拒重放（`:276-282`）+ `/undo` 持久快照（`commandSchema.js:1417` → `rollbackService.js:182-196` → `fileHistoryService.js`）全在。真缺口：**recorder-coverage 启动门未接生产**（`validateRecorderCoverage` 仅定义（`:396`）+ 导出（`:555`），第一手复验 2026-11-30） |
| 12 | 移动端 | khy 领先 | 确认 | mobile 客户端 + APK 三 sprint（T-013/014/015） |
| 13 | 量化能力 | khy 独家 | 确认 | khyquant 独立项目，随平台分发 |
| 14 | 扩展生态 | 星瑶略领先 | **误判-反向** | 43 内置技能 vs 15；插件 12 个子命令已接线 CLI（`router.js:2192-2213`）vs 6；MCP 19 预设 + OAuth + HTTP server（`mcpServerPresets.js:55`）vs stdio only |
| 15 | 自动化任务 | 星瑶更完整 | **部分真缺口** | 定时/周期双端齐备（`cronScheduler.js` + `automationStore.ts` 30s tick）；**补跑 MISSING**（`cronScheduler.js:361-373` 只有同分钟去重，无 backfill）；**延迟执行 MISSING**（无 run-at-timestamp 队列）；无人值守档有对等物（`KHY_UNATTENDED_AUTOANSWER` 默认关） |
| 16 | 测试体系 | khy 领先 5.2× | 确认 | 4,201 vs 813 测试文件 |
| 17 | CI / 质量门 | khy 领先 | 确认 | 20+ `check:*` 守卫 |
| 18 | 文档体系 | khy 领先 | 确认 | 1,083 篇编号轴 01–19 |
| 19 | 部署分发 | khy 领先 | 确认 | PyPI + npm + Docker + portable |
| 20 | 社区影响 | 星瑶领先 | **真差距-非代码** | 0 vs 49 star。运营项，归 T-028 种子用户相邻面，不进技术方案 |
| 21 | License | 星瑶领先 | **需人拍板** | 本仓无 LICENSE 文本载体；`core/runtime/node/backend/package.json:91` 声明 `LicenseRef-Source-Available` 无文本；`docs/08_MGMT_项目管理/00_INDEX` 「已知缺口」已登记（B-S4.1 未闭合）。**文本须由项目所有者撰写，AI 不代笔** |
| 22 | 版本管理 | 星瑶领先 | **部分真缺口** | 有 tag 但断更：9 个 tag 最新 `v1.1.15`，`pyproject.toml` 已 1.3.0；星瑶 38 tag 跟随到 v1.4.4。缺的是「tag 跟随版本」的纪律执行，不是体系 |

**统计**：原判「星瑶领先/更完整」14 行 → 完全误判 5 行（1/3/6/9/14）、部分误判 5 行（2/7/8/10/11）、
部分真缺口 2 行（15/22）、非代码 1 行（20）、需人拍板 1 行（21）。原判「khy 领先」7 行全部确认。
原判「平手」1 行（5）实为互有胜负。

---

## 三、内核可靠性五件套：精确账（本方案核心）

> 收敛自人的补充判断：「星瑶真正强的是单点打磨深度——严格状态机、SQLite journal、
> 按回合撤销、四级水位线压缩、请求指纹防漂移，且 README 写得很细」。逐件对账如下。

### 3.1 严格状态机（Turn 8 态 / Step 10 态）

| 侧 | 事实 |
|---|---|
| 星瑶公开设计 | 固定主 agent 内核，非法转移**显式失败**（抛错，不静默修正）；4 个终态目标集合为空集，物理上无法再变；内核非插件化 |
| khy 实现 | 通用 FSM 内核（`fsm.js`：构造期校验转移表 L34-54、环形 history L109-115）+ turn/step 两级转移表（`toolLoopPhases.js` L54-113、`replPhases.js` L53-91、`turnPhaseTracker.js` 单一真源） |
| 接线深度 | `toolUseLoopCore.js:196-208` 建机，send/tools_found/tools_done/retry/error/verify/finish/interrupt 全生命周期 fire；`replSession.js:1860` 约 50 处；TUI 经 `useQueryBridge.js:543-551` 消费 |
| 默认状态 | `KHY_FSM_ENABLED` **default-on**（`flagRegistry/index.js:3283`）——[DESIGN-ARCH-105]「唯一接入点只做观测」的记载（2026-09-15）**已过期** |
| 差异定性 | **语义差异，非能力差异**：星瑶非法转移 fail-loud（抛错）；khy fail-soft（`{ok:false}` + history 留痕，不拖垮宿主热路径——`fsm.js` 注释明载此设计理由） |

**结论**：不是缺口，是**待裁决的设计取舍**。见 §五 X-07 总册的开放问题 O-1：
驱动面已深（8 + 50 处 fire），是否对特定非法转移升级为 hard fail，须以「观测层永不崩」
为前提逐类裁定，**不建议一刀切改成抛错**（那会把可靠性观测层变成新的崩溃源）。
⚠ 另记一处实测才可见的已知损失：FSM 测试套件是 quarantine 空壳（原始测试因编码损坏
全损，债务在 `tests/DEBT.md`）——**驱动中的 FSM 没有测试覆盖**，任何语义变更前须先补覆盖（§十一）。

### 3.2 SQLite journal 崩溃恢复（owner 租约 + 心跳 + 同事务原子提交 + interrupted 不重放）

| 星瑶四要素 | khy 对等物 | 证据 |
|---|---|---|
| SQLite WAL | `journal_mode=WAL` + NORMAL 统一收口 | `taskBoard.js:195-198`、`config/sqliteCompat.js:80-88` |
| 同事务原子提交 | CAS 认领 + task_run 落库同一 `_db.transaction` | `taskBoard.js:285-289/622-646` |
| owner 租约 + 心跳 | atomic mkdir 抢占、owner.json 心跳 1s/unref、陈旧判定 = pid 死 ∪ 心跳超时 5s、写前 `assertStillOwner` | `ownerLease.js:363-378/199-232/417-438`；消费者 `sessionPersistence.js:332-400`（拿不到租约不写并发 notice）、`taskBoard.js:76-114` |
| interrupted 不重放副作用 | 自动续作门只认 `in_progress` 且用户消息相似；interrupted 检查点仅经显式裸 `resume` 重武装为**新模型回合**（非重放已执行工具） | `agenticHarnessService.js:211-212`、`boulderState.js:553-564`、`resumeAdvisor.js:19-21/46-78` |
| （星瑶另有）崩溃痕迹检测 | append-only JSONL + `findIncompleteRuns`（有 start 无 end）+ `isPidAlive` + `summarizeForResume` | `toolLoopJournal.js:313-335/344-355/367-407` |

**真缺口（唯一）**：**AI 回合事件 Journal**——星瑶把「正文插入 + 序列号自增 + Journal 事件」
放同一事务，且 Journal 只存元数据与哈希（严禁正文/Key/原始工具参数）。khy 的回合级证据是
JSONL（`toolLoopJournal`）与远程执行流的单调 seq（`remoteExecStreamStore.js:367`
getEventsSince/after_seq/truncated），**没有与副作用同事务的回合事件日志**。
此即 [DESIGN-ARCH-105] P-03，已提案未立项，本方案建议立项（§四 X-01）。

### 3.3 按回合撤销（快照持久化 + 整轮预检 + 冲突零写入）

| 星瑶公开设计 | khy 实现 | 证据 |
|---|---|---|
| 受控文件修改持久化快照 | `beginTurn`/`recordMutatedFile` 捕获编辑前内容入 durable manifest（tmp+rename 原子写），崩溃后仍可还原 | `turnCheckpointService.js:91-96/32-35` |
| `/undo` 整轮预检 | `previewTurnRollback` 只读零写预检 + 交互确认 | `turnCheckpointService.js:461-504`、`handlers/turnRollback.js:90-115` |
| 冲突零写入 | `rollbackTurn` 两阶段：先校验全部文件，任一冲突整轮中止、零写入；rolledback 终态拒绝重放 | `turnCheckpointService.js:289-315/276-282` |
| （星瑶另有）快照存 SQLite | manifest JSON + `/undo` patch 级持久快照（`~/.khyquant/file_history/`） | `commandSchema.js:1417`、`fileHistoryService.js:9/36/100` |

**真缺口（一个，小）**：`validateRecorderCoverage`（启动校验「凡声明会改文件的工具必须接入
记录器，否则启动即失败」——撤销红线的机器执行面）**生产零调用**。第一手复验（2026-11-30）：
仅定义（`:396`）+ 导出（`:555`）+ 文件头注释（`:19`），`src` 全目录无调用方。
即「功能全在、红线没接」——第三例「名义具备、生产未接线」（前两例：影子 FSM 已随接线消解、
`memoryCompressor` 见 3.5）。

### 3.4 四级水位线上下文压缩（稳定前缀 + omit/fold/summarize + 插入式复用）

| 星瑶公开设计 | khy 实现 | 证据 |
|---|---|---|
| 稳定前缀（跨轮不变内容并入 system） | staticPrefix 打 `cache_control: ephemeral` 三断点；易变段 dead-last 重排 | `claudeAdapter.js:2944-2957/2890-2907/2969-2972`、`promptCacheOrder.js:36-97` |
| 四级水位线 | 四层递价管道：microcompact（本地折叠）→ snipCompact → contextCollapse → 模型摘要；模型调用次数 0,0,0,1 单调不减 | `compactionStages.js:68-116/24-54`、`compactPipeline.js:217-283` |
| 插入式压缩复用主请求字节 | 对同一 message 数组的纯本地折叠，无额外模型调用 | 同上 |
| 长会话命中率不塌 | 命中率可观测（会话累计趋势 + 每渠道累计）+ 命中率跌破时前缀形状归因 + golden 字节锁 | `cacheWarning.js:85-92/266-276`、`cacheMetricsTruth.js:165-177`、`systemPromptBoundary.test.js:26-60` |
| （星瑶另有）压缩触发 60/80/95% | 触发线 70% + 输出预留钳制 + 缓冲 + 滞回反抖动（冷却 + N 连击） | [DESIGN-MATH-005] §0、`contextCompressor.js`、`contextRouter.js:61` |

**结论**：**反向领先**。khy 不仅有对等四招，还有数学建模级公开设计（[DESIGN-MATH-005]，
率失真建模 + 每层测试映射 + §10 缺口台账）。这是五件套中唯一「公开设计已对等」的维度，
也是总册（X-07）的模板样板。

### 3.5 长期记忆与 recall（四类 + Dream + 画像 + 自演化 + 摘要回溯）

| 星瑶公开设计 | khy 实现 | 证据 |
|---|---|---|
| 四类记忆（user/feedback/project/reference） | 同四类 + session 附加，各带过期视界 | `memoryBridge.js:32-38`、`memoryStaleness.js:26-30` |
| Dream 整理线程 | 双引擎：`memoryDreaming` 三阶段（Light 6h 去重 / Deep 每日健康评分 / REM 每周模式提取）+ `autoDream` 四阶段（Orient→Gather→Consolidate→Prune，归档不删除） | `memoryDreaming.js:24-44`、`autoDream.js:8-12/51-78` |
| 项目画像 + 自我演化 | `PROJECT_PROFILE` 单一真源 + SelfBootstrapEngine 闭环（阻力捕获→归因铸造→代码生成→沙箱验证→热融合，含信任熔断） | `projectProfile/index.js:28-64`、`evoEngine/index.js:29-51` |
| recall_history（召回压缩前历史） | **无专用契约**；底层数据保全（压缩只推进 `summarized_until_msg_id` 边界、不删消息）+ FTS5 逐字召回可兜底 | `memoryCompressor.js:140-142`、`sessionRecall.js:34-41` |
| 每日日志 + 记忆索引 | `logs/YYYY/MM/YYYY-MM-DD.md` + `MEMORY.md` 自动维护索引 | `memoryBridge.js:92-120`、`memdir.js:482/995` |

**真缺口（一个，双重）**：① `memoryCompressor` **全 `src` 零调用方**（第一手复验：
仅 `memoryBridge.js:7` 注释提及）——「压缩边界推进」这件事实际上没有在生产发生，
recall 契约缺一半的原因就在这里；② 无「召回压缩前历史」的专用 API/契约。
两者是同一件事的两面：**先裁定 `memoryCompressor` 去留（接线或走 B-L2 三步退役），再谈 recall 契约**。

---

## 四、真缺口 6 项：收口方案

> 标注【B-P2】的为借鉴项，七字段齐全；标注【内部】的为仓内债务收口，不涉借鉴；
> X-01 为 [DESIGN-ARCH-105] P-03 的立项建议（B-L3：只追加立项，不改写原提案）。

### X-01【内部·立项】AI 回合事件 Journal（P-03 延续）

- **是什么**：回合正文插入 + 单调 seq + Journal 事件**同事务**提交；Journal 只存元数据与哈希，
  严禁正文 / API Key / 原始工具参数；崩溃只标 interrupted，不补造工具结果、不自动发起模型请求。
- **为什么是唯一真缺口**：崩溃恢复四要素中三星瑶要素 khy 已有对等物（§3.2），缺的正是这一形态。
- **落点**：扩展 `fsm.js` + `toolLoopPhases.js`；序号模型复用 `remoteExecStreamStore.js:367`
  的同构实现（不建第三套缓冲）。
- **路径**：按 B-L2 三步——步骤 1/3 标记（`turnPhaseTracker` 影子态如需转驱动，先 deprecated
  并写替代路径与删除日期）→ 步骤 2/3 迁调用方 → 步骤 3/3 删旧实现。**一次提交只做一步。**
- **任务面**：**需先立任务**（30 条现有任务无一覆盖；可考虑与 T-021 toolUseLoopCore 拆分
  同批评审，但不得并题——拆分是结构手术，Journal 是语义增量）。
- **验收**：崩溃模拟（kill -9  mid-turn）后 `findIncompleteRuns` 类检测能指认回合中断点；
  重放时**零副作用工具执行**；Journal 表经字段白名单强制（结构上无 payload 字段）。
- **量级**：大（动主循环热路径 + 持久化形状），**高风险，须测试背书；达不到「逐字节不变」就回退**。

### X-02【B-P2】补跑（catch-up）+ 延迟执行（run-at-timestamp）

```
1. 借鉴对象：xingyao-y-code @ v1.4.4（星轨自动化：定时/周期/启动/延时触发 + 补跑）
2. 借鉴内容：结论。借「错过的窗口按策略补跑（次数上限 + 迟发阈值）」与「一次性延迟任务
   入队而非轮询匹配」两条调度结论
3. 解决的问题：khy 定时/周期双端齐备（cronScheduler.js + automationStore.ts），但
   ① 无 backfill：cronScheduler.js:361-373 只有同分钟去重，进程关机期间错过的窗口
   至多补一次迟发；② 无 run-at-timestamp 队列，延时只能靠 cron 表达式匹配一次
4. 许可证与代码性质：MIT（Gitee 仓库页实抓 2026-11-30）；按 B-S4.1（本仓无 LICENSE
   文本载体）降级，不取 verbatim/vendored/fork
5. 借鉴方式：idea —— 两条结论均可一句话抽象，本仓从零实现
6. 落点与现有实现对比：
   a. 落点：core/runtime/node/backend/src/services/cronScheduler.js（后端 canonical）与
      desktop/src/main/automationStore.ts（桌面 canonical），两侧同构扩展
   b. 四步检索：① 符号检索 catch-up/backfill/missedWindow 全仓零命中，确认无既有补跑；
      ② 现有去重逻辑（:361-373 / :470-474）是补跑的天然挂点，不新建调度器；
      ③ 模式注册表 Strategy 既有；④ 层级 L2 services + 桌面 main
7. 验收方式：构造「任务每 5 分钟一次、进程休眠 20 分钟」场景，恢复后按策略补跑且
   补跑次数有上限（不无限追补）；一次性 run-at 任务在指定时刻执行且不重复；
   不补跑场景（默认关）下现有同分钟去重行为逐字节不变
```

- **任务面**：**需先立任务**。
- **门控**：补跑默认关（`KHY_CRON_CATCHUP`），走 flagRegistry 登记 + S1 观察者起步（PROCESS-008）。
- **量级**：中（2–3 天，纯调度逻辑 + 桌面同构）。

### X-03【内部】recorder-coverage 启动门接线

- **是什么**：把 `turnCheckpointService.validateRecorderCoverage`（`:396`）接入启动序列——
  凡声明会改文件的工具必须接入回合记录器，否则启动即失败。这是按回合撤销红线的机器执行面，
  功能已存在 2.5 个月，生产零调用（2026-11-30 第一手复验）。
- **落点**：`replSession.js` 与 `cli/tui/app.js` 的启动序列，与 `runStartupSkillSync` 同位置；
  按既有 flagRegistry 门控风格加 env 门（默认开，可用 `KHY_TURN_RECORDER_COVERAGE=off` 应急）。
- **任务面**：**需先立任务**（可与 X-01 同批评审，但不并题）。
- **验收**：临时摘除一个写工具的记录器接入 → 启动失败且报错点名该工具；全接入 → 启动正常；
  `node --test tests/services/turnCheckpointService*.test.js` 全绿。
- **量级**：小（0.5 天）。**这是 6 项里性价比最高的一项**：红线早该在拦，现在只是在睡觉。

### X-04【内部】memoryCompressor 去留裁定 + recall 契约

- **子项 a（先行）**：`memoryCompressor` 全 `src` 零调用方（第一手复验）。二选一，由人裁定：
  **接线**（接到会话压缩编排，让 `summarized_until_msg_id` 边界真实推进）或
  **走 B-L2 三步退役**（标记 deprecated → 迁调用方 → 删旧实现）。**不得留着不接也不退役**——
  那是第四例「名义具备」的种子。
- **子项 b（a 之后）**：recall 契约——「召回压缩前历史」的专用 API/查询面，
  底层数据已保全（压缩不删消息）+ FTS5 兜底已存在（`sessionRecall.js:34-41`），
  缺的是显式契约（入参/边界语义/与 `session_recall` 的分工）。
- **任务面**：**需先立任务**；子项 a 的裁定本身是人的决定（B-P3）。
- **验收**：a：接线后有测试证明边界推进真实发生，或退役后 `grep memoryCompressor` 零命中且
  无孤儿导入；b：一条命令可查「某会话压缩前第 N 条消息的原文」。
- **量级**：小–中（1–2 天，主要是裁定 + 契约文档）。

### X-05【B-P2】tokens/s 回合输出速率

```
1. 借鉴对象：xingyao-y-code @ v1.4.4（回合指标：输出速度/墙钟时长）
2. 借鉴内容：交互行为结论——回合结束同时展示墙钟时长与输出速率（tokens/s）
3. 解决的问题：khy turnStats.js:104 只拼 elapsed/toolCount/tokens 三项并「诚实省略」
   未提供的量；全 CLI 渲染层无速率计算（唯一 tokens/s 字样在 ollamaAdapter.js:423 注释）
4. 许可证与代码性质：MIT（同上）；按 B-S4.1 降级
5. 借鉴方式：idea —— 一个除法 + 一处渲染，本仓自写
6. 落点与现有实现对比：
   a. 落点：cli/turnStats.js（指标拼装单一真源）+ cli/tui/hooks/useQueryBridge.js:3484
      （调用处，需补传 outputTokens 与流式首/末时间戳）
   b. 四步检索：① 符号检索 tokens/s、tokenRate、outputSpeed 全 CLI 零命中，确认无既有速率；
      ② 不新建指标模块——turnStats 即 canonical；③ 模式注册表既有；④ 层级 CLI 渲染层
7. 验收方式：一次真实流式回合后，状态行同时含墙钟秒数与 tokens/s；流式首/末时间戳
   缺失时速率字段缺失而非 0（不造假数字）；tests/tui/turnStats.test.js 增补用例
```

- **任务面**：**需先立任务**（或挂 T-012 启动提速同批——不，指标与提速无关，独立立）。
- **量级**：极小（0.5 天）。**注意规则 2.1**：指标行不得膨胀成多行小作文，一行拼完。

### X-06【需人拍板】LICENSE 文本载体 + tag 断更恢复

- **LICENSE**：本仓无 LICENSE 文件，`backend/package.json:91` 声明
  `LicenseRef-Source-Available` 无文本载体，`docs/08_MGMT_项目管理/00_INDEX` 已登记为已知缺口
  （B-S4.1 未闭合）。**选哪种许可证是项目所有者的决定，AI 不代笔、不建议具体许可证**。
  影响：B-S4.1 闭合前，一切对外借鉴被迫降级为 idea/reference（本方案 6 项均受此约束）。
- **tag**：9 个 tag 最新 `v1.1.15`，版本已 1.3.0——断更 2 个 minor。恢复动作是人的
  （PROCESS-001：AI 不自动 commit/push）：给 1.2.0 / 1.3.0 补 tag 或明确「tag 只在发布时打」
  的纪律并写入 [DESIGN-SEMVER-002]。
- **任务面**：无（人的决定，不立 AI 任务）。

---

## 五、元问题：公开设计层缺失（X-07）

**现象**：星瑶把五件套写进 README，作为产品级可靠性承诺（「说明是刻意做的」）；
khyaihub 的实现不弱甚至更深，但**外部看不见**——散落在代码注释与 200 份设计文档里，
且四件套（状态机 / Journal / 撤销 / 指纹）**没有一份 README 级或设计总册级的公开设计**。
压缩维度是唯一例外（[DESIGN-MATH-005] 数学建模 + §10 缺口台账），它证明了本仓**有能力**
写出对等的公开设计，只是没写。

**同源问题（自评缺口）**：22 维表的 khyaihub 列本身就是证据——「未宣称」「未实测」
这些单元格说明填表时的判断依据是**文档与自评，不是实测**。其后果不是夸大成风，而是
**系统性低报**：实测 11 行误判中，khy 真实更强的 3 行（工具数 198 vs 94、上下文缓存五要素、
扩展生态）全部被写成落后。对外对标时，**被低估比被高估更危险**——高估会被代码打假，
低估会让真实的护城河连自己人都看不见。由此立一条口径惯例（建议进 X-07 总册）：

> 能力判断分三级，引用时必须标注是哪一级：**宣称**（文档/README 说了什么）、
> **实现**（代码里有什么，路径:行号）、**实测**（跑起来是什么行为，命令+输出）。
> 跨项目对标时，拿对方的宣称比自己的宣称没有意义；至少要做到「对方宣称 vs 我方实现」，
> 做到「双方实测」才可下结论。

**X-07【内部·提案】内核可靠性设计总册**

- **是什么**：一份设计文档，把五件套逐件写成「设计承诺 + 数学/结构不变量 + 测试映射 +
  缺口台账」四段式（[DESIGN-MATH-005] 即模板），覆盖：状态机语义（含 O-1 开放问题）、
  回合 Journal 设计（X-01 的规格前置）、按回合撤销红线（X-03 的动机出处）、
  水位线压缩（指向 MATH-005 不重复）、请求指纹防漂移。
- **落点**：`docs/03_DESIGN_设计/DESIGN-ARCH/[DESIGN-ARCH-NNN] 内核可靠性设计总册.md`；
  **编号在落地时重查**——2026-11-30 实测 231 已被并发会话占用（会话真源单轨化设计稿），
  本方案不钉死号。该目录文档须带 `<!-- IMPL-STATUS: todo -->` 头（DOCS-005 守卫扫描该目录）。
- **开放问题 O-1（写入总册，由人裁定）**：非法转移 fail-soft（现状，理由：影子观测不得拖垮
  热路径）vs fail-loud（星瑶，理由：非法转移是 bug 必须显式）。驱动面已深（8 + 50 处 fire），
  建议逐类裁定而非一刀切。
- **验收**：总册中每条设计承诺都能指到一个测试或用例名；每条缺口都进台账而非隐藏；
  **每条能力判断标注三级口径（宣称/实现/实测）之一**——这是对 22 维表「未宣称即未实现」
  低报事故的直接纠正。
- **量级**：中（2–3 天，主要是把已有实现写成设计，不是写新代码）。

---

## 六、分期与出口条件

> 排序原则（沿用 011）：低成本高确定先做，高风险需测试背书后做，人的决定并行等着。
> 每个阶段的出口条件**可证伪**——达不到不进下一阶段。

### 阶段 A · 一周内（X-05 → X-03 → X-04a 裁定）

| 序 | 项 | 为什么先做 |
|---|---|---|
| 1 | **X-05** tokens/s | 0.5 天，纯渲染层加法，风险近零 |
| 2 | **X-03** recorder-coverage 接线 | 0.5 天，**性价比最高**——撤销红线早该在拦 |
| 3 | **X-04a** memoryCompressor 去留裁定 | 是人的一句话决定（接线/退役），定了才能排 b |

**出口条件**：① 一次真实流式回合状态行含 tokens/s 且无假数字；② 摘除任一写工具记录器
→ 启动失败点名；③ memoryCompressor 去留已裁定并记录（B-L3 追加式）。

### 阶段 B · 二至三周（X-04b → X-02 → X-07）

| 序 | 项 | 为什么其次 |
|---|---|---|
| 4 | **X-04b** recall 契约 | 依赖 4a 裁定；底层数据已在，主要是契约 + 文档 |
| 5 | **X-02** 补跑 + 延迟 | 调度逻辑自含；默认关 + S1 观察者起步，不影响现有 cron 行为 |
| 6 | **X-07** 设计总册 | 依赖前 5 项的结论落定（总册写的是收口后的设计，不是收口前的愿望） |

**出口条件**：① 补跑场景有测试且默认关时现有去重行为逐字节不变；② 总册五件套每条承诺
有测试映射、每个缺口在台账里。

### 阶段 C · 高风险分期立项（X-01）

- **P-03 是 6 项里唯一的大项**：动主循环热路径 + 持久化形状。按 B-L2 三步走，
  一次提交一步；每步独立可回滚。**立项时先冻结黄金字节夹具，再谈迁移**（105 §2.1 迁移策略）。
- **出口条件**：崩溃模拟能指认中断点且重放零副作用；Journal 字段白名单经结构强制
  （无 payload 字段）；任何一步达不到「逐字节不变」→ 回退该步，不妥协。

### 阶段 D · 并行等人的决定（X-06）

LICENSE 文本（所有者撰写）+ tag 纪律（人执行推送）。**本方案不代笔、不代推。**

---

## 七、明确不学的清单（与学清单同等重要）

| # | 不学什么 | 对象 | 理由 |
|---|---|---|---|
| 1 | **品牌资产**（「星瑶Code」界面文案、官网、技能命名） | 星瑶 2026-09-14 三个品牌提交 | B-S2 第 5 条：品牌素材搬运即侵权。khy 的品牌与文案保持自有 |
| 2 | **桌面宠物、小说工作台、GUI 文档批注** | 星瑶特色功能 | 定位差异。[INIT-PRD-005] 已裁定「平台/OS 心智是留存故事、不是获客故事」；khy 的差异化在插座架构（CLI-Anything，任意第三方 agent 一键接入）与量化终端，不在消费级娱乐功能 |
| 3 | **社区 star 追赶** | 49 vs 0 | 运营项非代码项。归 T-028 种子用户相邻面；且 011 §四已登记「不因 star 涨得快就列入学习对象」 |
| 4 | **tag 数量** | 38 vs 9 | 学「tag 跟随版本」的纪律执行（X-06b），不学数字。为凑数字打 tag 是反向操作 |
| 5 | **上游 Python 源码本体**（`core/harness/`、`core/llm.py` 6704 行单文件等） | B-S3 红线 | 不搬任何文件；且上游 6704 行单文件 + 27 处 `if harness_runtime is not None` 挂接是渐进迁移的历史产物，其自身设计规格承认要收缩——本仓直接分层，不复制该形态 |
| 6 | **上游量化提速数字**（204 倍 / 11.5 倍 / 25.6 秒） | 105 §1.1 | 仓库内无对应基准脚本，属作者自测值，按推算值对待，不作为本仓收益承诺 |
| 7 | **fail-loud 一刀切** | 星瑶状态机语义 | khy 的 fail-soft 是「影子观测不得拖垮热路径」的 deliberate 设计（`fsm.js` 注释明载）。是否对特定非法转移升级为 hard fail 是 O-1 开放问题，由总册逐类裁定，不照搬 |
| 8 | **`~/.ycode/` 数据目录布局与 SQLite 表 schema** | B-S2 第 3 条 | 只借信息模型，落本仓路径（`.khy/`、`~/.khyquant/`），不破坏既有消费者 |

---

## 八、与既有文档的分工（真源归属）

| 问题 | 真源 |
|---|---|
| 22 维对比的逐行核实与判定 | **本文** §二 |
| 内核可靠性五件套的精确对账 | **本文** §三 |
| 6 项收口的提案与分期 | **本文** §四/§六 |
| v1.2.27 时点的 8 项借鉴提案（P-01~P-08） | [DESIGN-ARCH-105]（本文只追加立项建议，不改写） |
| Y-code 能力矩阵与「先查机械等价物」方法论 | [MGMT-RPT-029] |
| 45 项目矩阵落后格的学习项（L1–L8） | [MGMT-PLAN-011] |
| 竞品情报图谱（12 项目全景） | [MGMT-RPT-016]（本轮建议追加星瑶行，见 §十） |
| 上下文压缩的数学建模公开设计 | [DESIGN-MATH-005]（X-07 的模板样板） |
| 版本同步与发布触发纪律 | [DESIGN-SEMVER-002]（tag 断更归 X-06b） |
| 能力自评三级清单（防「未宣称即未实现」误判的常设查阅点） | `core/works/record/ai/CAPABILITY-CLAIMS.md`（2026-11-30 随本文建；AGENTS.md 须知第 6 条有指针） |

**一条边界**：本文每项落地**不替代任务面**。X-01/X-02/X-03/X-04/X-05 均无既有任务覆盖，
按 011 §五 边界「先立任务再动手」；X-06 是人的决定，不立 AI 任务。

---

## 九、合规要点（落地前必读）

| 项 | 状态与约束 |
|---|---|
| B-P2 先提案后编码（SOURCING-003） | 本文即提案工件（X-02/X-05 七字段齐全）；落地提交时在 `PROPOSAL-ARTIFACT-INDEX.json` 的 `commitProposalMapping` 登记映射（当前空表只 warn，不阻断） |
| 交付棘轮（PROCESS-014） | **四线已破**：命令 249/245、别名 595/591、handler 167/155、规则 102/94。本方案 6 项**均不新增命令面**（X-05 改现有渲染、X-03/X-04 内部接线、X-02 扩既有调度器、X-01 立项时评估）；确需新命令必须先退役一条 |
| 新机制落地阶段（PROCESS-008） | X-02 补跑默认关 + flagRegistry 登记 + S1 观察者起步；升阶看样本量不看时间 |
| 版本（PROCESS-005 R-1） | 本文档仅文档改动 → **不 bump**；不推 tag、不推送（PROCESS-001） |
| 结构锁 | 新文件落在既有目录内（`docs/08_MGMT_项目管理/MGMT-PLAN/`），根目录零新增 |
| 工程规则四红线 | 任何落地跑 `node core/scripts/ci/check-agent-rules.js --changed`；X-05 注意规则 2.1（状态行简洁） |
| 软著（PROCESS-010） | 本文不触及界面标题/产品名/版本串；若 X-07 总册将来进登记材料候选，按 C-E 九问过一遍 |

---

## 十、验收与复现命令

```bash
# 本文全部断言的复验入口（2026-11-30 取证）
findstr /s /n /c:"validateRecorderCoverage" runtime\node\backend\src\*.js     # 仅定义+导出=未接线
findstr /s /n /c:"KHY_FSM_ENABLED" runtime\node\backend\src\utils\flagRegistry\index.js  # default-on
findstr /s /n /c:"memoryCompressor" runtime\node\backend\src\*.js             # 仅注释=零调用方
git tag                                                                       # 9 个，最新 v1.1.15
node -e "console.log(require('fs').readFileSync('pyproject.toml','utf8').match(/version\s*=\s*.([0-9.]+)/)[1])"  # 1.3.0
node core/scripts/ci/check-delivery-baseline.js --json                            # 棘轮四线读数

# 落地后（每项）
node core/scripts/ci/check-agent-rules.js --changed
node core/scripts/ci/check-repo-layout.js
node core/scripts/ci/check-proposal-index.js
```

**索引同步建议**（随本文发布执行）：① `docs/08_MGMT_项目管理/MGMT-PLAN/00_INDEX_MGMT-PLAN-总目录.md`
收录 11 → 12 篇；② `docs/08_MGMT_项目管理/00_INDEX_项目管理-分类索引.md` 增一行；
③ [MGMT-RPT-016] 竞品情报图谱 §一追加星瑶行为第 13 个项目（其自身更新规则要求），
§七更新日志加一行——本轮只追加，不改写原文（B-L3）。

---

## 十一、实测记录（2026-11-30，防复发闭环）

> §一/§二/§三的判定原本止于静态代码级。为兑现「自评不会实测」的纠正，
> 2026-11-30 对五件套的可测面做了第一手运行验证（只读，未改生产代码）：

| 套件 / 读数 | 方言 | 结果 | 证明什么 |
|---|---|---|---|
| `tests/tui/turnStats.test.js` | node:test | **14/14** | 回合指标拼装契约（诚实省略未提供的量） |
| `tests/services/turnCheckpointService.test.js` | node:test | **15/15** | 按回合撤销两阶段零写、durable manifest、**validateRecorderCoverage 正反两分支** |
| `tests/services/toolLoopJournal.test.js` | node:test | **19/19** | 崩溃痕迹检测：findIncompleteRuns / isPidAlive / summarizeForResume / append-only |
| `tests/services/systemPromptBoundary.test.js` | node:test | **6/6** | 前缀 golden 字节锁（缓存漂移的机器防线） |
| `tests/themeRegistry.test.js` | jest | 过 | 8 主题切换与持久化 |
| `tests/services/contextMicrocompact.test.js` | jest | 过 | T-039/040/041 微压缩回归锁（47 tests，2 suites 合计） |
| 工具计数（运行时） | — | **`getAll().size = 198`** | 第 3 行「星瑶 94 占优」为反向误判 |
| FSM 门控（运行时） | — | **`KHY_FSM_ENABLED` default-on = true** | FSM 驱动默认生效，非可选影子层 |

**合计 6 个套件 / 101 条断言全绿 + 2 项运行时读数。**

两条跑法陷阱（本轮实测踩到，复跑者会再踩）：① `tools` 的 `getAll()` 返回 **Map**，
计数用 `.size`——`Object.keys().length` 恒为 0，会假报「没有工具」；
② node:test 汇总行经 cmd 管道给 findstr 时 `#` 行可能因编码不匹配而不显示，
**管道退出码 1 ≠ 测试红**，以汇总行读数为准。

**新发现的一处已知损失**（静态核查未覆盖，实测才可见）：FSM 的测试套件
`tests/services/domain/state/stateMachine/__tests__/fsm.test.js` 是 **quarantine 空壳**——
文件头明载「原始测试因编码损坏全部丢失，覆盖记为债务（tests/DEBT.md）」。
即 §三 3.1「FSM 已驱动热路径」是代码级事实，**但它没有测试覆盖**。
这给 X-01/X-07 各加一条前置：恢复 FSM 覆盖应先于任何语义变更（fail-soft→fail-loud
的裁定尤其需要覆盖在场，否则改的是没测试保护的热路径）。

**防复发的常设 artifact（本轮落地）**：

| 文件 | 作用 |
|---|---|
| `core/works/record/ai/CAPABILITY-CLAIMS.md` | 能力自评三级清单：22 维纠正记录 + 五件套速查 + 「名义具备生产未接线」登记处 + 可复跑实测基线。**回答「本仓有没有 X」之前先查它** |
| `AGENTS.md`「AI 助手须知」第 6 条 | 指针进每次会话全文注入的 compat 层——误判发生的地方就是执行面 |

判据范式取自 `docs/10_规范/registry/CAPABILITY-VOCAB.json`（「实测，不是愿望」）。

---

*本文为方案文档，未实施任何生产代码改动（本轮只跑了测试与运行时只读探针）。
所有 khyaihub 侧判定均经只读核查代理、第一手 grep 或第一手运行取证；星瑶侧依据
Gitee 仓库页实抓（v1.4.4），未克隆源码。行号随时间漂移，判据以符号名为准。*
