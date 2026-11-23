<!-- IMPL-STATUS: partial -->
<!-- IMPL-DRIFT-AUDIT: 2026-11-23 · 落稿 · 事实基线来自同日两轮只读侦察（桌面端一轮、终端一轮，共 183 次工具调用，零文件改动）；Q1 裁决前的补取证与裁决记录见 §7.1；S1 / S3 / S4 / S5 / G6 已落地（§10 / §10.5–§10.8），S2 裁定不做（§10.9）——ARCH-225 本案收尾 -->

# [DESIGN-ARCH-225] 桌面端过程显示与终端的区别和联系

> **本文只回答一个问题**：同一个 Agent 回合，"正在发生什么"这件事，桌面端和终端各自怎么显示给人看；
> 两者哪些部分**必须一致**（否则同一件事在两个端说出两个版本），哪些部分**必须不同**（否则就是把一端的
> 约束硬安到另一端上）。
>
> 本文**零代码改动**。交付物是三样：实测地图（§2）、必须一致/必须不同的判据（§3 §4）、7 项缺口与 5 个待裁问题（§5 §7）。


---

## 0. 结论速览

| # | 判断 | 一句话依据 |
|---|---|---|
| C1 | **两端消费的是同一份事件流，但投影方式完全不同** | 桌面端走 host IPC `ai.chunk/ai.toolCall/ai.toolResult`（`apps/khyos-desktop/src/host/index.ts:6-54`）；终端走 `useQueryBridge` 的 `status/compaction/statusDetail/streaming`（`runtime/node/backend/src/cli/tui/hooks/useQueryBridge.js:514-534`）。两者最终都源自 `runToolUseLoop` 的同一组回调 |
| C2 | **真正共享的过程显示代码只有一处** | 红绿 diff 行模型 `writeDiffRows.js` 的 `buildWriteDiffRows`，桌面端运行时 require（`src/host/index.ts:804-819`，注释自陈"四端看到的是同一份『改了什么』"） |
| C3 | **终端有显式阶段机，桌面端没有** | 终端 `turnPhaseTracker.js:26-42,244-254` 定义 15 个 phase code + trail；桌面端 host 协议里**没有任何 phase/stage/percent 字段**，过程显示只能靠 chunk 与 toolCall/toolResult 反推 |
| C4 | **两端都拒绝给走马灯挂假百分比，且桌面端的确定进度车道已接上消费方** | 终端 `progressiveProgress.js:59-63` 明写"走马灯不是进度条，挂百分比等于编造分母"；桌面端 `ToolExecutionPanel.tsx:129-130` 同样明写"不编假百分比"。桌面端 `ProgressBar` 一度零消费方（G2），**2026-11-23 第二轮已接上**队列任务的 `progressPct`（见 §10.5） |
| C5 | **实时过程显示只有桌面端是全量的；终端默认 Ink TUI 是折叠式，CC 模式仍为零** | 三档现状（2026-11-23 复核）：① **桌面端**接 host 真事件流，`ai.turn` 广播 + `turnPhaseTracker.snapshot()`，过程显示全量实时；② **终端默认 Ink TUI**（`App.js` 路径）已补上折叠式过程披露（`[DESIGN-ARCH-223]` §9）：仪式链 `onStatus` 事件折成一条 `· 本轮过程 N 条 … (+N 行)` notice，`Ctrl+O`+`Ctrl+E` 展开，右栏另有「过程」段可点击展开；③ **终端 CC 模式**（预览态）仍为零——`CcApp.js` 全文 `Spinner\|Progress\|thinking\|phase\|stage` 零命中。<br>**本条原写「唯一真实可用的过程显示在桌面端」，2026-11-23 起不再准确**（默认 Ink TUI 也已有可用的过程显示），故按事实改写为三档口径。<br>**D-4 已裁定（2026-11-23）**：改写而非删除。理由——原判断对 CC 模式依然为真，且「全量实时 vs 折叠披露」正是两端最实质的差别，删掉会丢掉这个区分；折叠档是渐进式披露的必然形态，不是缺陷。**术语纪律**：不得把终端折叠档说成「等同桌面端」——它是字符网格行帽逼出来的形态（见 §3 输出介质行） |


---

## 1. 术语与范围

**"过程显示"** 在本文中指：把一次 Agent 回合的**中间状态**显示出来的全部 UI。含七族——
① 阶段/进度 ② 思考链 ③ 工具执行过程 ④ 等待与停滞 ⑤ 本轮改动汇总 ⑥ 任务监控 ⑦ 人在环（审批/提问）。

**两端**：

| 端 | 代码位置 | 渲染路径 |
|---|---|---|
| 桌面端 | `apps/khyos-desktop` | Electron 四进程（main/host/scheduler/preload）+ React renderer，DOM 卡片 |
| 终端 | `runtime/node/backend/src/cli` | A. Ink TUI（`KHY_FULL_TUI` 默认开）B. 经典 readline REPL C. one-shot / 非 TTY / 管道 / CI D. CC 模式（`KHY_CC_TUI=1`） |

**不在范围**：khyquant；`delivery/channel/web`（Web 前端）只在对拍时作为第三方参照——它是 pacedProgress 三份实现中的一个源头，不参与 Agent 过程显示的设计。


---

## 2. 事实基线（2026-11-23 只读实测）

### 2.1 桌面端过程显示清单（10 族）

| 族 | 位置 | 渲染什么 | 数据来源 |
|---|---|---|---|
| 思考块 | `src/renderer/components/message/ThinkingBlock.tsx:17-78`；挂载门 `MessageBubble.tsx:399-405` | 流式时头部 Spinner + 「最后一句」尾巴；展开后逐字长出贴底滚动；`text` 空或 `enabled===false` 整体不渲染（`:27`） | `message.reasoning` ← `App.tsx:579-585` 拦 `chunk.type==='thinking'`；`messageSlice.ts:110-114` 独立字段累积，**绝不并进 content** |
| 工具执行卡片 | `src/renderer/components/message/ToolExecutionPanel.tsx:289-329`（面板头 + RunningBar + 卡片列表）；单卡 `:144-287` | 状态圆点、family 图标、目标行、diff ±行、耗时、状态文案、复制、展开参数/结果、「等待输出」三点脉冲（`:244-248`） | Redux `state.toolExecution`，事件 `ai.toolCall`（`src/host/index.ts:1052-1058`）/ `ai.toolResult`（`:1084-1095`） |
| 不定长进度条 | `ToolExecutionPanel.tsx:131-142` | `role="progressbar"` + `aria-valuetext="进行中"`，**明确不编假百分比**（`:129-130`） | 无百分比字段 |
| 等待卡 | `MessageBubble.tsx:296-324` | Spinner + 「等待模型响应」+ 已等秒数 + 不定长条 + ≥60s 提示 | `message.timestamp` + `useTicker(true,1000)`（`ui/useTicker.ts:10-21`，纯 UI 计时，不 kill 任务） |
| 在途细条 + 停止 | `src/renderer/components/composer/Composer.tsx:1337-1349`；停止按钮 `:1423-1435` | `animate-pulse` + Spinner + 「已等待 Ns」+ ≥60s 停止提示；`__KHYOS__.aiAbort()` | `inFlight` + `elapsedSec` |
| 本轮改动汇总 | `src/renderer/App.tsx:725-736,891-902` → `components/message/DiffViewer.tsx:134` | DiffSummary 面板（lazy） | `state.toolExecution.affectedFiles` + `executions[].diff` |
| 任务监控 | `src/renderer/components/layout/TaskMonitorDialog.tsx:240-343` | 1s 轮询只读快照；计数行、RunRow（elapsedMs/idleMs/toolCount）、TaskRow（`progressPct` **纯文本** `:213`） | `taskMonitor.snapshot`（`src/host/index.ts:1945-1952`）→ 后端 `runtime/node/backend/src/services/taskMonitorService.js:196-248` |
| 人在环 | `src/renderer/App.tsx:139-167` → `components/message/ElicitationPanel.tsx:17` | 三态卡：允许本次 / 始终允许 / 拒绝 | `ai.controlRequest`（`src/host/index.ts:1102-1113`）；**5 分钟未响应显式 deny** |
| 手机车道 | `components/amoon/AgentbusSection.tsx:111-121`；`AmooSecretaryPane.tsx:305-312` | ProgressLine：「已等 Xs / 上限 Ys」，**没有进度条**；hub 静默等待零广播，靠 1s 轮询兜底（`:252-271`） | `AgentbusLaneState` 9 态 + `AgentEvent{type:'phase'\|'state'}`（`src/main/agentbus/index.ts:26-39`）；`agentbusRound.ts:34` RoundPhase 4 态 |
| 环境安装 | `components/environments/EnvironmentsPage.tsx:474-476` | `progressLine` **自由文本字符串** | `env.progress {jobId, progress, items?}`（`src/host/index.ts:52-53`） |

**通用件（含未被消费的）**：`ui/Spinner.tsx:12-28`、`ui/ProgressBar.tsx:21-64`（确定进度，1%/160ms 渐进）、`ui/ProgressBar.tsx:66-88` ContextUsageBar（刻意不加节拍）、`ui/pacedProgress.ts:33-139`、`ui/usePacedPercent.ts:36-82`、`ui/Skeleton.tsx:16-49`、`theme/globals.css:637-655`（`.khy-indeterminate` 不定长条 + reduce-motion 全局降级）。

### 2.2 终端过程显示清单（四条路径）

**A. Ink TUI（默认）**

| 位置 | 渲染什么 |
|---|---|
| `tui/ink-components/Spinner.js:137-222` | 忙态主指示：braille 帧（160ms，`:151-160,174`）+ 状态语义段 + 「现在在做什么」+ meta（`已用时长 · ~N tok`） |
| `Spinner.js:103-110,190-192` | 停滞行 `⏳ 等待中 · <目标>（已 Ns）`，600ms 呼吸脉冲；`stalled` 门由 `appHostHelpers.js:402` 定（`now - lastActivityAt > 3000`） |
| `tui/ink-components/CompactionProgress.js:109-198` | 压缩进度条：24 格 `█░▒` + `32% · 生成摘要`；阶段地板 `starting/pruning/guarding/summarizing/done → 5/15/30/45/100`（`:118-149`），`done` 后仍逐帧走到 100 |
| `tui/ink-components/ProgressBar.js:225-375` | 五态进度条（bytes/stage/count/time/pulse），**只用于 `/model` 网关探测与模型切换**（`App.js:1326,2574-2580,2752-2760`） |
| `tui/thinkingMarquee.js:35-60` + `App.js:6799-6812` | 流式思维链尾部窗口单行跟随，相位由已累积字符数驱动、**无计时器** |
| `App.js:6789-6798` + `ink-components/Transcript.js:501-541` | 折叠思考块 `💭 思考 · Thought for Ns`，Ctrl+O 展开 |
| `ink-components/ToolLines.js:1138-1152` | **执行中阶段性说明**：工具未 resolve 时在 `◆` 行下渲染 `↳ <t.progress>` |
| `ink-components/ProcessGroup.js:4-18,337-341` | 连续工具合成「过程组」`▸ 过程组 · 3 个步骤 ✓2 ✗1`（运行数 ≥2 才包组） |
| `ink-components/StreamingBlock.js:337-347` | 聚合状态播报 `● 正在搜索 1 个模式、读取 1 个文件…`（`cli/statusBroadcast.js:119-138`） |
| `ink-components/TaskListPanel.js:125-286` | 常驻任务清单面板，1s `nowTick` 心跳，`⋯ 仅显示末尾 N 项（另有 M 项未显示）` |
| `ink-components/ToolExecutionPanel.js:55-104` + `tui/toolExecutionSink.js` | 三区结构化面板：指令原文（dim）/ 过程（常亮）/ 总结（dim）；行帽 `min(rows*0.3, 12, …)`（`toolExecutionSink.js:372-383`） |

**B. 经典 REPL**：`cli/spinner.js:71-489` 单行动画行（120ms 帧）+ 三道写入闸（`:187-211`：非 TTY 直接 return、ink 活跃期让位、交互输入激活时跳过）；停滞分级着色 `:364-382`（>3s 琥珀、>8s 红）；压缩 spinner 换行复用 `cli/compactionDisplay.js`（`replSession.js:1886-1889` 等三处）；`/tasks` 父任务进度快照条 `routerDispatchTail.js:1777-1785`（一次性渲染、刻意不节拍）。

**C. one-shot / 非 TTY / 管道 / CI**：`replSession.js:434-447,512-580,1382-1400` 非 TTY 契约（双端非 TTY 且无 prompt 才读 stdin，30s 停滞超时 + 1MiB 上限，空则 stderr + exit 1）；`:1419-1467` first-response ack（静默窗内无 chunk 则往 stderr 补「仍在等待」）；`bin/khy.js:2057-2125` + `cli/headlessProgress.js:520-580` 人类友好进度全写 **stderr**，门 `shouldEmitProgress(env, stderr.isTTY)`（`:497-514`）；长时工具心跳 5s 一行、`unref` 不阻塞退出（`:377-378`）。

**D. CC 模式**：`CcApp.js:933-944` `setBusy(true)` + 500ms → `[预览] 未连接 AI 网关…收到: <文本>`，`steps: []` 恒空；`:1034,1060` slash 只回显「预览模式：未执行」；`:898-928` 唯一真接线是 `khy phone/amoo` 命令桥；`:215-269` Agent 树只在 `KHY_CC_DEMO_AGENTS=1` 下显示手写假数据（注释自陈"谎报比缺失更难发现"）。**全文件 grep：无 spinner、无进度条、无思考块、无工具执行过程。**

### 2.3 同一份事件流的两侧投影

| | 桌面端 | 终端 TUI |
|---|---|---|
| 通道 | host fork IPC，点号 type（`src/host/index.ts:6-54`）→ main→renderer 映射（`src/main/index.ts:401-412`） | `ai.js onStatus` → `useQueryBridge.js:514-534` |
| 阶段 | **无** | `status: 'idle'\|'thinking'\|'streaming'\|'tool'\|'compacting'\|'done'`；`turnPhaseTracker` 15 个 phase code + `trail[]` |
| 进度 | **无** | `compaction: {active, pct, stage, tokensBefore, startedAt}` |
| 工具 | `ai.toolCall {id,callId,tool,input}` / `ai.toolResult {…,diff,iteration,elapsed,affectedFiles}` | `streaming.tools[]`，条目含 `name/input/result/progress/durationMs` |
| 三数时钟 | 无（各组件自己 `useTicker`） | `appHostHelpers.js:398-433` `_spinnerProgress` **单一时钟源**，注释 `App.js:7907-7912` 记着三处历史漂移，调用点不许重算 |

### 2.4 共享与重复

| 项 | 状态 | 证据 |
|---|---|---|
| diff 行模型 | **真共享** | `src/host/index.ts:804-819` 运行时 require 后端 `runtime/node/backend/src/cli/writeDiffRows.js` 的 `buildWriteDiffRows` |
| 压缩阶段标签 | 端内共享，桌面端不参与 | `cli/compactionDisplay.js:4-19` 明列两个消费端（TUI `CompactionProgress.js:44`、REPL `replSession.js:1886/10753/11735/12239`） |
| pacedProgress | **三份重复实现，无对拍守卫** | 桌面 `ui/pacedProgress.ts:22-27`（自陈"改动请三处一起改"，且只有确定进度一条车道）；浏览器 `runtime/substrate/platform/packages/ui-shared/src/progress/pacedProgress.js:32-33`（含 CAP=96/TAIL_STEP_MS=4000/TAIL_CAP=99 尾巴档 `:36-38,108-111`）；后端 `runtime/node/backend/src/services/progressiveProgress.js:91-113` |
| 工具 family 归一化 | **手抄** | `ToolExecutionPanel.tsx:23-27` 注释"口径照后端 `cli/renderTheme.js` 的 normalizeToolKind"，别名表 `:29-62` |
| `@khy/core` | 声明未用 | `package.json:25-26` 有依赖，但只用于定位核心 node（`src/host/index.ts:152-180`），无任何过程显示逻辑；`ui-shared` 根本不是桌面端依赖 |


---

## 3. 区别（必须不同的部分）

| 维度 | 桌面端 | 终端 | 为什么必须不同 |
|---|---|---|---|
| **输出介质** | DOM 卡片，可滚动、可展开、可点 | 字符网格，行高与列宽受限、无回滚 | 桌面端能常驻面板 + lazy 展开；终端必须行帽 + 「仅显示末尾」 |
| **阶段机** | 无，靠事件反推 | 有，15 个 phase code | 终端要在**一行**里同时表达阶段/进度/停滞，没有显式状态机就会三处漂移（`App.js:7907-7912` 已记三处）；桌面端有卡片层级，不需要把阶段压缩进一行 |
| **百分比语义** | 确定进度车道存在但**零消费**；不定长条明确不编百分比 | 确定进度只给 `/model`；spinner 刻意不接 pacedProgress（`progressiveProgress.js:59-63`） | 两端共识是"没有分母就不显示百分比"；差别在桌面端有真实分母的数据源（`task.progress_pct`）却没用上 |
| **TTY 分野** | 无 TTY 概念，只有窗口前后台 | 四条路径按 TTY/非 TTY/one-shot/CI 分流（`cli/spinner.js:187-199` 非 TTY 一律不画；`headlessProgress.js:497-514` 走 stderr） | 终端的 stdout 是管道，写错一个字节就污染下游；桌面端的 stdout 归 Electron，不存在这个问题 |
| **思考链形态** | `ThinkingBlock` 卡片：流式 spinner + 最后一句 + 展开逐字 | `thinkingMarquee` 单行尾部窗口 + 折叠块 `💭 思考 · Thought for Ns` | 终端受帧高约束（`StreamingBlock.js:6-14` anti-staircase）；桌面端可以贴底滚动 |
| **停滞表达** | WaitingCard 秒心跳 + ≥60s 提示 + 停止按钮 | `stalled` 门 3000ms + 分级着色 + `⏳ 等待中` 行 | 桌面端能给出「停止」这个动作；终端只能给状态 |
| **裁剪可见性** | 卡片列表无行帽；`⋯ 仅显示末尾` 未实现 | 行帽 12 / 0.3×rows，`TaskListPanel` 有「另有 M 项未显示」 | 终端必须让人知道"被裁了"；桌面端目前既没裁也不提示 |
| **人在环** | `ElicitationPanel` 三态卡 + 5 分钟未响应显式 deny | `CcPermissionPrompt` / `QuestionPrompt` / `FormFlow` | 同一语义两种载体；桌面端多一个超时兜底 |
| **手机车道** | 有（agentbus / amooSecretary 的 ProgressLine） | 无 | 手机桥是桌面端独有通道 |


---

## 4. 联系（必须一致的部分）

| # | 契约 | 现状 | 一致性要求 |
|---|---|---|---|
| L1 | **工具执行的事件字段** | 桌面 `ai.toolCall/ai.toolResult`；终端 `streaming.tools[]` | 同一 `runToolUseLoop` 回调的两侧投影。字段名可不同，**语义必须一一对应**（`progress` 字段终端有 `ToolLines.js:1143`，桌面端无对应物） |
| L2 | **diff 行模型** | 已共享（`writeDiffRows.js`） | 保持唯一真源；桌面端额外做 `localizeDiffRows`（`src/host/index.ts:832-846`）中文化，属显示层本地化，不回写共享件 |
| L3 | **pacedProgress 常量** | 三份重复 | 桌面端只有确定进度一条车道，**没有尾巴档**。若将来桌面端要接不确定进度，必须连尾巴档一起引，否则三处漂移 |
| L4 | **工具 family 词表** | 桌面端手抄后端别名表 | 手抄即漂移起点。要么提共享包，要么加守卫比对 |
| L5 | **「不编假百分比」原则** | 两端都有明文注释（`ToolExecutionPanel.tsx:129-130` / `progressiveProgress.js:59-63`） | 这是唯一一条两端已经自觉对齐的原则，**写进规范防止回退** |


---

## 5. 缺口清单（7 项，按危害排序）

| ID | 缺口 | 证据 | 危害 |
|---|---|---|---|
| **G1** | 桌面端 host 协议无阶段/百分比字段 | `src/host/index.ts:6-54` 全表无 phase/stage/percent | 过程显示只能靠 chunk + toolCall/toolResult 反推；「第几步/共几步」这类问题桌面端**结构上答不了** |
| **G2** | ~~`ProgressBar`/`usePacedPercent`/`pacedProgress` 整条车道零消费方~~ **已关闭（2026-11-23 第二轮）** | 三者曾只互相引用，全仓（排除 `out/`）无 `<ProgressBar` 渲染点；唯一有百分比的是 `task.progress_pct`，而 `TaskMonitorDialog.tsx:213` 用纯文本渲染 | 一段完整的"1% 1% 渐进加载"实现只活在 `tests/pacedProgress.test.mjs:41-149` 里。现已接上，并有测试钉住"不许再退化成零消费方" |
| **G3** | ~~「在跑」的表达分散在六处，各写一套~~ **AI 回合那半已关闭（§10.2），另半重新定性为「计时器与文案模式重复」，S2 裁定不做（§10.9）** | 六处里只有三处是 AI 回合（WaitingCard / Composer 在途条 / 工具面板头），另三处等的是手机桥与安装作业 | 六套秒心跳、六套 ≥60s 文案。AI 回合的三处已统一到 `turnPhase` 单一真源；剩余重复与阶段源无关 |
| **G4** | 终端裁剪标记无任何端侧渲染 | `toolExecutionSink.js:248-251` 白纸黑字："`view.truncatedZones` 记录了哪一区被裁，但目前没有任何端侧渲染这个标记" | 指令区被裁在屏幕上是隐式的，用户以为看到了全部 |
| **G5** | ~~桌面端死字段/死状态/不可达状态~~ **已关闭（2026-11-23 第四轮）** | 五项：`trajectory`/`toolCalls`/`toolCallIds`（0 写入）、`isAgentWorking`（4 写入 0 读取）、`currentThinking`（0 写 0 读）、`pending` 工具态（不可达） | 类型系统在说谎，读代码的人会按声明推理。已全部删除，见 §10.7 |
| **G6** | ~~webRemoteHub 下发丢字段~~ **已关闭（2026-11-23 第五轮）** | `src/main/remote/index.ts` 的 `tool_result` 帧只发 `{tool, ok}`，丢 input/result/diff/elapsed；且 `ok` 是手机页**唯一没有消费**的字段 | 手机端看不到工具细节，且失败与成功长得一模一样。已补字段 + 手机页消费，见 §10.8 |
| **G7** | 跨进程汇总未实现 | `TaskMonitorDialog.tsx:7-8` 与 `src/host/index.ts:878-879` 均注明"跨进程工具调用汇总不在首版范围"；`Composer.tsx:259` Bash 子进程计数恒 0 | 任务监控面板的数字是局部真值，容易被当成全局真值 |


---

## 6. 建议（只定方向，不动代码）

- **S1 把阶段机提成跨端契约，而不是把桌面端 UI 改成终端 UI。** 终端已有 `turnPhaseTracker` 的快照形状（`{phase,label,iteration,maxIterations,trail[]}`）；建议桌面端 host 协议新增 `ai.turn {phase, label, iteration?, maxIterations?}` 广播，形状直接复用快照。这是 G1 的最小解，且不要求桌面端改变任何视觉。
- **S2 桌面端六处「在跑」收敛到一个 `AgentProcessState` 单源 + 一个 `<ProcessIndicator>` 组件。** ~~字段口径对齐 `turnPhaseTracker`；秒心跳统一走 `useTicker`；≥60s 提示文案收敛为一处。这是 G3 的最小解。~~ **2026-11-23 裁定不做，理由见 §10.9**（单源部分已由 S1 达成，抽组件反而会统一掉三种本应不同的视觉）。
- **S3 pacedProgress 三处加一道值级对拍守卫。** 不合并实现（桌面端不引 `ui-shared` 是既有决定），但让常量漂移在 CI 里红掉。若将来桌面端要接不确定进度，连尾巴档（`pacedProgress.js:36-38,108-111`）一起接。
- **S4 ProgressBar 车道二选一：接上或删掉。** 最自然的接法是 `TaskMonitorDialog.tsx:213` 的 `progressPct`（后端 `taskMonitorService.js:239` 已有真值）；若本期不接，应把死车道降级为「仅测试引用」并注释说明，别让它看起来随时可用。
- **S5 死字段按「接或删」处理，不要留中间态。** `trajectory`/`toolCalls`/`isAgentWorking`/`currentThinking`/`pending` 五项，各自标注 `TODO(ARCH-225)` 并给出判定截止时间；`G5` 的代价是类型系统说谎。


---

## 7. 待裁决问题（Q1 已裁，见 §7.1）

| ID | 问题 | 选项 |
|---|---|---|
| **Q1** | 桌面端要不要阶段机？ | **已裁 = (a)**（2026-11-23，人裁决）：要，走 S1 的 `ai.turn` IPC 广播。依据见 §7.1 |
| **Q2** | 两端过程显示要不要统一到同一个组件库？ | (a) 统一（成本高，终端是字符网格）；(b) 不统一 UI、只统一契约（本文倾向）；(c) 只统一 diff/词表/pacedProgress 三类底层 |
| **Q3** | CC 模式的过程显示算不算本期范围？ | `CcApp.js:933-944` 是 500ms 回声桩，`isCcPreview()` 恒 true（`utils/ccMode.js:35-37`）。在 CC 接上真 AI 网关之前，给它做过程显示等于给回声桩做 UI。<br>**2026-11-23 补充（[DESIGN-ARCH-223] §9 落地后）**：共享叶子已就位（`cli/processDisclosure.js` + `cli/tui/processLedgerNotice.js`），CC 侧只差一个外观变体与一行接线。接线前置条件三条，缺一不动：① 本条裁为「本期做」② [DESIGN-ARCH-223] Q4（命令面板/手机联动归属）裁完 ③ CC 真接 `ai().chat`。<br>⚠ 另有一个字节锁：`CcApp.js` 的 `busyText` 投影被 `ccMessageProjection.oracle.test.js` 用 ink `renderToString` 对拍，改文案必须同步改投影，否则立刻红 |
| **Q5** | 终端裁剪标记（G4）由哪端先做？ | 桌面端没有行帽，先做等于凭空造需求；终端先做更自然，但会加 `KHY_*` 门控（`check-tui-gates` 余量需先数） |


---

## 7.1 Q1 裁决记录（2026-11-23，人裁决 = (a)）

**裁决：桌面端要阶段机，且走 IPC 广播（S1 方案），不在 renderer 侧推导。**

裁决前补做的取证（本条是"为什么 (a) 便宜"的依据，不在 §2 的初轮侦察范围内）：

| 取证项 | 结论 | 证据 |
|---|---|---|
| 阶段信息的**生产者**是否已存在 | **已存在且已在逐事件触发** | `runtime/node/backend/src/services/tool/toolUseLoopCore.js:852` 的 `onPhase` 钩子，文档注释原文「每次循环 FSM 转移的阶段通知（turnPhaseTracker 消费）」；由 `_setupLoopObservability`（`:910`）接线 |
| 阶段**词表**是否已存在 | **已存在，16 个冻结态 + 中文标签** | `runtime/node/backend/src/services/domain/state/stateMachine/turnPhaseTracker.js:29-46`（`waiting_input / input_received / reasoning / responding / tool_executing / tool_result / completion_check / awaiting_choice / vision_delegating / recovering / handling_error / verifying / finalizing / done / interrupted / unknown`） |
| 该模块能否被桌面端复用 | **能，且是纯叶子零依赖** | 同文件 `:3-5` 自述「一次 AI 回合的阶段划分单一真源（纯叶子，零依赖）」；`:19-21` 设计原则明写「**不发明新状态机，消费既有的影子 FSM + shell 状态**」；`snapshot()` 无变化时返回同一对象引用（`:23-25`） |
| 桌面端加载后端模块的现成机制 | **有，正是 diff 行模型那条** | `apps/khyos-desktop/src/host/index.ts:814-827` `loadDiffRows()`：`nodeRequire(path.join(resolveKhyOsDir(), 'runtime','node','backend','src','cli','writeDiffRows.js'))`，加载失败返回 null 不抛 |
| 当前消费端 | **只有 TUI** | 全文检索 `turnPhaseTracker` 的 require 方仅：`cli/tui/hooks/useQueryBridge.js`、`cli/tui/ink-components/appHostHelpers.js`、`services/stateMachine/index.js`（再导出）、`toolUseLoopCore.js`（文档引用）。经典 REPL 与桌面端均未接 |

**据此确认 (a) 的成本边界：零后端改动、零新状态机、零新词表。** 具体为三项加法——
① 桌面端 host 的 `runToolUseLoop` 选项多传一个 `onPhase`；② 经 `loadDiffRows()` 同款机制加载 `turnPhaseTracker`；
③ 新增一条 `ai.turn {id, phase, label, iteration?, maxIterations?}` IPC 广播（`snapshot()` 引用不变则不發，天然去重）。

**明确不做的事**（防止范围蔓延）：不给桌面端新增任何进度百分比（守 L5）；不改 `turnPhaseTracker` 与 `toolLoopPhases` 一个字节；
不统一两端 UI（Q2 维持"统一契约不统一 UI"）；不新增 `KHY_*` 门控。

**遗留风险**：裁决时（2026-11-23 13:30）仓库内有并发代理在改 `src/cli/tui/` 与 `tests/tui/`（ARCH-224 的 decisionLine 一线）。
S1 的落点全在 `apps/khyos-desktop/` 与对 `turnPhaseTracker.js` 的**只读**引用，不重叠；动手前需再探一次最近修改。


---

## 8. 验收判据（将来动手时）

1. 桌面端 AI 回合的「在跑」表达能回答「第几步、在等谁、已等多久」，且答案来自单一状态源（G3 的 AI 回合部分已关闭；另三处等的是别的作业，见 §10.2）。
2. `ai.turn` 广播落地后，桌面端与终端的阶段词汇在同一张表里可逐项对齐（L1）。
3. ~~pacedProgress 对拍守卫存在，三处常量任一漂移即 CI 红（L3）~~ **已满足（§10.6）**。
4. ~~死字段五项全部有明确归属（接了或删了）~~ **已满足（§10.7）：五项全删。**
5. 不新增 `KHY_*` 门控；若必须新增，先跑 `node scripts/ci/check-tui-gates.js` 报数。
6. `node scripts/ci/check-repo-layout.js` 的 `docs-index-complete` 不因本文上升（基线 0）；其余 finding 与既有基线逐项比对，不用 exit code 判断。


---

## 9. 与其它文档的关系

- `[DESIGN-ARCH-223] 终端形态唯一化方案`：本文不参与"留哪种终端界面"的裁决，只提供过程显示这一维度的实测输入。223 若走向"只留 Ink TUI"，本文 §2.2 的 A 路径就是唯一需要继续维护的终端路径。
- `[DESIGN-ARCH-224] 实体卡片与渐进式披露输出系统`：与本文的"渐进式披露"是同一原则在不同层的两次落地——224 管 CLI 卡片，本文管桌面端/终端的中间态披露。
- `apps/khyos-desktop/docs/[DESIGN-ARCH-092] ZCode 1：1 复刻设计文档`：桌面端过程显示的外观真源；本文只谈与终端的契约关系，不改 092 的任何视觉决定。

---

## 10. S1 落地记录（2026-11-23）

**裁决 Q1=(a) 后当天落地。零后端改动**（`turnPhaseTracker.js` 与 `toolUseLoopCore.js` 一个字节都没改，桌面端只读复用）。

### 10.1 改了什么

| 层 | 文件 | 改动 |
|---|---|---|
| host | `apps/khyos-desktop/src/host/index.ts` | 协议表登记 `ai.turn`；新增 `loadTurnPhaseTracker()`（与 `loadDiffRows()` 同款 `resolveKhyOsDir()+nodeRequire`，失败返回 null 静默降级）；`runToolUseLoop` 选项传入 `onPhase`；`onToolCall`/`onToolResult` 各补 `noteToolStart()`/`noteToolResult()`；回合开头 `reset()+noteShellPhase('input_active')`；`catch` 里按 `controller.signal.aborted` 收口到 `interrupted`/`error_handling`；`finally` 兜底再发一次 |
| main | `apps/khyos-desktop/src/main/index.ts` | `HOST_EVENT_TO_RENDERER_CHANNEL` 加 `'ai.turn'→'ai:turn'`；中继条件加 `m.type === 'ai.turn'` |
| preload | `apps/khyos-desktop/src/preload/index.ts` | 新增 `onAiTurn`，监听 `ai:turn`，返回退订函数 |
| 状态 | `apps/khyos-desktop/src/renderer/state/messageSlice.ts` | 新增 `TurnPhase` 接口与 `turnPhase` 字段、`setTurnPhase`/`clearTurnPhase`；`clearMessages`/`setMessages` 一并复位 |
| 装配 | `apps/khyos-desktop/src/renderer/App.tsx` | 在同一 effect 内订阅 `onAiTurn` 并 dispatch `setTurnPhase`；缺 `onAiTurn` 时降级为 no-op，不影响其它通道；cleanup 退订 |
| UI | `MessageBubble.tsx` / `Composer.tsx` / `ToolExecutionPanel.tsx` | 三处原本写死的阶段文案改读 `turnPhase.label`，旧文案降级为「label 为空时的兜底」 |

### 10.2 范围修正：六处里只有三处是 AI 回合

原计划把 §5 G3 列的六处全改，落地时发现要分开看：

| 站点 | 等的是什么 | 处理 |
|---|---|---|
| `MessageBubble.tsx` WaitingCard | AI 回合首字 | **已接入**单一真源 |
| `Composer.tsx` 在途条 | AI 回合 | **已接入** |
| `ToolExecutionPanel.tsx` 面板头 | AI 回合 | **已接入** |
| `AgentbusSection.tsx` ProgressLine | 手机桥车道（`LaneResult.elapsedMs/budgetMs`） | **不接**：它是另一个作业，接 AI 阶段会显示「推理中」而其实在等手机 |
| `AmooSecretaryPane.tsx` 进度行 | 手机秘书车道（`waitedMs/round/budgetMs`） | **不接**，同上 |
| `EnvironmentsPage.tsx` 文本条 | 依赖安装作业（`env.progress`） | **不接**，同上 |

后三处共享的只是「秒心跳 + ≥60s 文案」这个模式，不是阶段本身。那部分的收敛（抽共用 elapsed 组件）是比 S1 小得多的一项独立清理，**未做**，登记为遗留。

⇒ **G3 因此只关闭了一半**：AI 回合的三处已统一；另三处的重复是「计时器与文案模式」的重复，不是「阶段源」的重复。

### 10.3 验证（全绿）

| 项 | 结果 |
|---|---|
| 新增 `tests/turnPhaseBroadcast.test.cjs` | **12/12 通过**。钉：16 态词表冻结且 label 全中文、`_LOOP_STATE_MAP` 值都落在词表内、广播字段是 `snapshot()` 子集、`snapshot()` 引用去重契约、`reset()` 不继承上一轮、reducer 整包替换与会话级复位、四层接线（host/main/preload/App）+ 三处 UI 不再写死文案 |
| `npm test` 第一组（mjs，26 文件） | **376/376 通过**，exit 0 |
| `npm test` 第二组（cjs，30 文件） | 325/332；7 个失败全是 `Cannot find module 'jsdom'`——**jsdom 既没装也没在 devDependencies 里声明，是这份工作树的存量缺口，与本次改动无关** |
| 读到我改过的文件的契约测试 | `toolExecutionTurn` / `desktopUiContract` / `envUiContract` / `amooUiContract` / `taskMonitorUiContract` / `thinkingBlockState` 合计 **76/76 通过** |
| `npm run typecheck`（src/host + src/renderer） | exit 0，既有 4 条 / 实际 4 条，无新增 |
| `npm run typecheck:node`（src/main + src/preload） | exit 0，既有 6 条 / 实际 6 条，无新增 |
| `scripts/ci/check-repo-layout.js` | `docs-index-complete: 0`（与基线持平），无 finding 点到 225 |

**基线行号推移（错误本身没变）**：在 `src/main/index.ts` 插入 3 行使既有两条类型错误 617→619 / 675→678，
`tsconfig.node-baseline.json` 的 `known` 行号已同步更新，并按该文件既有惯例在 `_comment` 追加了一条推移记录
（这是该基线第四次记录同一现象：449→559、584→616→617、642→674→675、本次 617→619/675→678）。

### 10.4 未做 / 遗留（S2 已裁定不做，见 §10.9）

- **S2**（六处收敛为 `<ProcessIndicator>` 组件）：**已裁定不做，见 §10.9。**
- **S3**（pacedProgress 三处对拍守卫）：**已做，见 §10.6**，L3 关闭。
- **S4**（ProgressBar 死车道接上或删掉）：**已做，见 §10.5**，G2 关闭。
- **S5**（G5 死字段接或删）：**已做，见 §10.7**，G5 关闭。
- **G6**（webRemoteHub 的 `tool_result` 丢字段）：未做。
- **G7**（跨进程汇总）：未做。
- 并发风险：落地期间（13:16–13:40）仓库内有另一代理在改 `src/cli/tui/` 与 `tests/tui/`（ARCH-224 decisionLine 一线），与本次落点无重叠；`runtime/node/backend/` 根目录另有三个 bash 重定向事故垃圾文件（`0)`、`console.log(JSON.stringify(l`、`l.slice(4))…`）未处理。
- 按 R1 **未提交**，全部改动留在工作树。



---

## 10.5 S4 落地记录（2026-11-23 第二轮）

**G2 关闭：`ProgressBar` 车道接上了真实消费方。**

| 文件 | 改动 |
|---|---|
| `src/renderer/components/layout/TaskMonitorDialog.tsx` | `import { ProgressBar }`；`TaskRow` 在 `progressPct !== null` 时渲染 `<ProgressBar size="sm" />` |
| `tests/taskMonitorUiContract.test.cjs` | 新增 2 例：钉住接线（import + 渲染 + 节拍开关），以及「`ProgressBar` 至少有一个仓内渲染点，组件自身与它的测试不算消费方」 |

**节拍开关为什么用 `completedAt` 而不是手抄后端状态词表**：`active`/`pace` 都取
`task.completedAt === null`。没有完成时间的任务百分比还可能往前走；已完成的报的是终值，
挂定时器反而是编造「还在动」。若照 `taskMonitorService.js:21` 的
`RUNNING_TASK_STATUSES` 抄一份到渲染层，就是 §2.4 已经批评过的那种手抄词表——多一处、
就会多一处漂移。

**原有的纯文本百分比保留**（`${task.progressPct}%`）：条是 1%/帧 的渐进动画，数字才是事实，
这与 `ProgressBar` 组件自己的口径一致（`ui/ProgressBar.tsx:50-53`：`aria-valuenow` 报真实值）。

**验证**：`taskMonitorUiContract` 8/8 通过；`desktopUiContract` / `toolExecutionTurn` /
`turnPhaseBroadcast` 合计 58/58 通过；两个 typecheck 均无新增错误。



- `[DESIGN-ARCH-223] 终端形态唯一化方案`：本文不参与"留哪种终端界面"的裁决，只提供过程显示这一维度的实测输入。223 若走向"只留 Ink TUI"，本文 §2.2 的 A 路径就是唯一需要继续维护的终端路径。
- `[DESIGN-ARCH-224] 实体卡片与渐进式披露输出系统`：与本文的"渐进式披露"是同一原则在不同层的两次落地——224 管 CLI 卡片，本文管桌面端/终端的中间态披露。
- `apps/khyos-desktop/docs/[DESIGN-ARCH-092] ZCode 1：1 复刻设计文档`：桌面端过程显示的外观真源；本文只谈与终端的契约关系，不改 092 的任何视觉决定。


---
---

## 10.6 S3 落地记录（2026-11-23 第三轮）

**L3 关闭：pacedProgress 三处实现有了机械对拍守卫。**

对拍加在**已登记**的 `tests/pacedProgress.test.mjs` 里（不新增文件，因此不必碰
`package.json` 的 test 脚本 —— 那一行正被并发代理改动，见 §10.4）。两段：

1. **常量逐值对拍**：把后端 `runtime/node/backend/src/services/progressiveProgress.js` 与
   浏览器 `runtime/substrate/platform/packages/ui-shared/src/progress/pacedProgress.js`
   真的 import 进来，七项（`STEP_MS / EASE_AFTER / SLOW_STEP_MS / CAP / TAIL_STEP_MS /
   TAIL_CAP / RENDER_MS`）必须全同；桌面端 `pacedProgress.ts` 与后端在共有四项上必须全同。
   桌面端按设计没有 `CAP` / 尾巴档（它只有确定进度一条车道），这是**既定的范围差，不是漂移**。
2. **行为对拍**：「一帧最多 +1%」这条不变式，后端与桌面端都导出常量可直接比；
   浏览器侧在 `pacedProgress.js:53` 有同一个 const 但**没有导出**，所以那一侧只能
   行为验证 —— 用 `createPacer` 配注入时钟，隔 60 秒再采样，断言只 +1%。

**这条守卫第一次运行就抓到一个真问题**：浏览器侧不导出 `MAX_STEPS_PER_CALL`，
导致该不变式在那一侧**无法对拍**。不是值漂移（实测内部就是 1），是**不可验证** ——
已按「常量能比就比、不能比就行为验证」分别处理，并在测试里写明原因。

**验证**：`pacedProgress.test.mjs` 13/13 通过（原 11 例 + 新增 2 例）；
第一组全量 378/378 通过（此前 376）；改动为 95 行纯新增，`git diff` 无行尾噪音。
---

## 10.7 S5 落地记录（2026-11-23 第四轮）

**G5 关闭：五项全部删除，没有留中间态。**

裁决前逐条核实（文档原指控有两处不准，已订正）：

| 项 | 文档原指控 | 实测 | 处置 |
|---|---|---|---|
| `Message.trajectory` | 0 写入 | ✅ 属实 | **删** |
| `Message.toolCalls` / `toolCallIds` | 0 写入 | ✅ 属实 | **删** |
| `isAgentWorking` | 「无 UI 读取方」 | ✅ 属实，但比指控更糟：**4 个写入点、0 个读取点**（Composer 每次发送/停止都在白写） | **删**（连 4 处 dispatch 一起） |
| `currentThinking` | 无 UI 读取方 | ✅ 属实，且 0 写入 0 读取 | **删** |
| `pending` 工具态 | 不可达 | ✅ 属实（`startToolExecution` 落库即 `running`） | **从联合类型删** |

删除范围：`messageSlice.ts`（`TrajectoryStep` 接口、`trajectory`/`toolCallIds` 字段、
`isAgentWorking`/`currentThinking` 字段与两个 reducer 与全部复位点与导出）、
`MessageBubble.tsx`（`ToolCall`/`TrajectoryStep` 两个局部接口、`TrajectoryTimeline` 85 行、
`ToolCallCard` 41 行、两个死渲染块，共 **-160 行**）、
`Composer.tsx`（4 处 `dispatch(setAgentWorking(...))` 与 import）、
`toolExecutionSlice.ts`（`'pending'` 出联合类型）。

**没有动的**：`--color-trajectory-*` CSS 色 token。它们被 `ThinkingBlock.tsx`、
`MessageBubble` 用户名/助手名、`usageCharts.tsx` 真实消费，与死掉的 trajectory 字段同名但无关。

**顺带订正测试**：`thinkingBlockState.test.cjs` 原先断言「ThinkingBlock 渲染在
`TrajectoryTimeline` 之前」，锚点已删。不变式「思考 → 动作 → 答复」仍然成立，
锚点改成活着的 `<ToolExecutionPanel`（「动作」那一档）。

**验证**：第一组 378/378；第二组 327/334，7 个失败全是存量 `Cannot find module jsdom`
（jsdom 既没装也没在 devDependencies 声明），其中 `toolExecutionPlacement` 单独复核过，
确证只是 jsdom；我改的 `thinkingBlockState` 18/18。两侧 typecheck 均 exit 0、无新增错误。

**过程中的环境插曲**：本轮多次遇到瞬时 I/O 失败（`Test-Path` 对确已存在的路径报不存在、
同一字面量的 node.exe 报 not recognized），根因是机器内存压力（空闲物理 2.18 GB、
空闲虚拟 1.46 GB、页面文件峰值 2150 MB）叠加并发代理在跑重活。所有「通过」结论均已重跑确认，
不接受单次读数。
---

## 10.8 G6 落地记录（2026-11-23 第五轮）

**G6 关闭：`tool_result` 帧补齐字段，手机页开始消费成败。**

调查发现比文档记载的多一层：帧里**本来就有 `ok`**，而手机页是唯一没有消费它的地方 ——
所以「失败与成功在手机上长得一模一样」不是字段缺失，是**字段发了没人用**。两侧都改：

| 侧 | 文件 | 改动 |
|---|---|---|
| 桌面 | `apps/khyos-desktop/src/main/remote/index.ts` | `tool_result` 帧补 `elapsed` 与有界 `preview`；新增模块级 `remoteResultPreview()` |
| 手机 | `runtime/node/backend/src/webRemoteControl/mobilePage.js` | `tool_result` 分支改用 `ok` 区分成败（红字 + 左边界同色），渲染 `elapsed` 与 `preview`；补 `.msg.tool.fail` 与 `.msg.tool small` 两条 CSS |
| 测试 | `apps/khyos-desktop/tests/webRemoteHub.test.mjs` | 该用例补 `ai.toolResult` 消费，断言帧带 `tool/ok/elapsed/preview`、预览有界、**不下发** diff/input/affectedFiles、失败如实送达、缺省字段不崩 |

**`broadcastStream` 是纯透传**（`server.js:524` 直接 `send(browser, {type, seq, event})`），
所以桌面端加字段不需要动后端协议。

**刻意不下发的**：`input` / `diff.rows` / `affectedFiles`。手机页是纯文本流，红绿 diff
在它上面没有对应形态；而 diff.rows 动辄上千行、input 可能带整份文件内容 —— 那会把一条
WS 帧撑爆，也把本该留在桌面端的细节推到手机上。预览收紧到 300 字（桌面端自己的卡片
给 4000/600），超长截断并标注，不静默吞尾部。

**向后兼容**：`elapsed` / `preview` 缺省时手机页静默降级（退回无毫秒文案、不渲染预览行），
不会因为字段不在就把整行崩掉。
---

## 10.9 S2 裁定记录（2026-11-23 收尾）

**裁定：S2 不做。G3 的剩余部分重新定性，不作为缺陷跟踪。**

理由三条：

1. **S2 要解决的那个问题，S1 已经解决了。** G3 的原罪是「六处各写一套、没有单一阶段源」；
   S1 落地后 AI 回合的三处全部读 `message.turnPhase.label`，单一真源这件事已经达成。
   剩下的是「秒心跳 + ≥60s 文案」这个模式的重复，它与阶段源无关 —— 那是三处**不同的作业**
   （AI 回合 / 手机桥车道 / 依赖安装）各自都要计时，不是同一个东西被抄了三遍。
2. **抽 `<ProcessIndicator>` 会统一掉三种本应不同的视觉。** WaitingCard 是消息卡内的一行、
   Composer 在途条是贴上沿的一根细条、工具面板头是面板标题的一部分 —— 三者的信息密度、
   位置、交互都不同。硬套一个组件要么三处都变丑，要么组件退化成一堆开关。
   这与 Q2 裁定的「统一契约、不统一 UI」是同一条边界。
3. **另三处按 §10.2 本来就不接阶段源。** 它们等的是手机桥与安装作业，接 AI 阶段会是错的；
   把它们也塞进 `<ProcessIndicator>` 等于把三个作业的语义混成一个。

**保留的**：`useTicker` 已经是共用的（`ui/useTicker.ts`），三处都在用它，没有第四份实现。
≥60s 文案三处各写一句，代价是三句话，不是三套逻辑 —— 记在此处，不再单独立项。
*落稿 2026-11-23。事实基线全部来自同日两轮只读侦察，未改动任何源码；文中所有 `文件:行号` 为侦察时读数，动手前需按 §8 复核。*