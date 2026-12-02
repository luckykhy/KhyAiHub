<!-- IMPL-STATUS: partial -->
<!-- IMPL-DRIFT-AUDIT: 2026-11-23 · 落稿 · 事实基线来自 2026-11-22/23 两轮只读侦察（8+6 代理）与一轮实现 + 对抗验收 -->

# [DESIGN-ARCH-224] 实体卡片 + 渐进式披露输出系统

> **定位**：本文是「终端 CLI 智能体的输出**形态**」这一维度的裁决真源，回答「每一种可辨识实体
> （工具调用 / Skill / MCP / 报错 / 思维链 / 中间说明）在终端里长成什么样、怎么折叠、怎么交互、怎么降级」。
> **不重复** `[DESIGN-ARCH-102]`（TUI 渲染规则真源）、`[DESIGN-ARCH-155]`（工具调用一行的内容契约）、
> `[DESIGN-ARCH-053]`（agent 散文折叠禁区）、`[DESIGN-ARCH-223]`（终端有几种界面）。
> **单一真源**：`docs/10_规范/registry/CARD-REGISTRY.json`。渲染层与提示词都从它取，不得各自硬编码。
> **状态**：v1 已落地（见 §9），**未接线**——见 §9.3 的上帝文件门。

---

## 0 一句话结论

**仓里早就有了「渐进式披露」的交互层**（`cardClick.js` / `folds` 平行数组 / `Viewport` 贴底哨兵），
缺的一直是**统一的卡片注册表**：六类实体各有渲染、五套「状态→字形+颜色」表各抄各的、
投影层三份（`ProcessGroup` 合并 / `ToolLines` ink / `transcriptLines` 纯文本）无单一真源。
v1 因此只做一件事：**把词汇与模板指针收进一张注册表，让渲染层和提示词都从它取**，
而不新造第二套渲染、第二套折叠、第二个 env 门。

---

## 1 事实基线（两轮只读侦察实测）

口径：仓库实测 > 文档主张 > 任务书。路径为仓库相对路径；行号可能已漂移（仓库被并发改写），引用前复测。

### 1.1 实体-能力矩阵

| 实体 | ① 显式数据模型 | ② 今日渲染 | ③ 可用交互原语 | ④ 缺口 |
|---|---|---|---|---|
| **tool** | **三份**：live 对象 + 投影 + D2 完整模型（11 族 6 态） | `ToolLines.js`（1466 行）+ `transcriptLines` 纯文本（**默认路径**）+ `ProcessGroup` 合并；**CC 模式无** | `describeToolLine`、`toolOutcomeSeverity`、`TOOL_FAMILY_BY_NAME`、`cardClick` | 11 个 family 只落 3 条渲染分支；D2 的 `RENDERERS` 登记的 4 种行**一个 ink 实现都没有**；`cancelled`/`pendingApproval` 两态不可见 |
| **skill** | 有目录型（43 份 manifest，8 字段），**缺「触发原因」与「关键产出」两列** | TUI 全树 grep `skill` = **0 命中**；唯一形态是通用工具卡片（`ALIASES['skill']='skillload'`） | `skillCuratorService` 计量（TUI 不读） | TUI 零感知；**存在两个 Skill 注册表**（`src/skills/index.js` vs `services/skillRegistry.js`），建卡前必须先定单一真源 |
| **mcp** | server 侧充足；**tool 侧归属被抹平** | **活 UI 一处都不显示**（`buildSidebarMcp()` 恒返回 `[]`）；只有 `/mcp` 文本表 | `toConnectionObject()`、`ConnectionState` 5 态、`resolveApprovalPolicy`、`CcMcpStatus` 5 态表 | 最严重：`mcp__server__tool` 被 `_normalizeKey` 归一成 `mcpservertool`，**「哪台服务器」在显示层被主动抹掉**；`ConnectionState` 5 态里**没有 awaitingApproval** |
| **error** | 真源在共享层（`errorEnvelope` 七件套），**TUI 侧退化成字符串** | Transcript 红字 + `✗ 错误：` | `khyErrorCategory` 9×5、`toolOutcomeSeverity`、`isStepVisibleWhenFolded` | `recoverable` 是**死字段**；「警告永不自动折叠」**零机制保证**（唯一有保证的 `isStepVisibleWhenFolded` 范围仅限过程组内工具步骤） |
| **reasoning** | 有（text + `durationMs` 真实墙钟，全文已持久化） | `folds` 平行数组 + 尾部滑动窗口；phase 级合并 | `thinkingDuration`、`thinkingMarquee`、`folds` 契约 | 折叠后**不提标题行**；`buildThinkingSummary` 是合成统计量不是标题提取；CC 模式完全没有 thinking |
| **note** | 有（timeline `{type:'text'}` 一等段，**不进工具组**） | `renderMarkdown` + 空行分隔 | `foldLongLines`、`previewOverflowMarker`、`resolveFold` | **`[DESIGN-ARCH-053]` §2 明文禁止 agent 散文折叠** ⇒ 「长文本折叠为 `▸ 说明（N 行）」是禁区 |

### 1.2 三条结构性结论

1. **投影层三份、无单一真源**：合并在 `ProcessGroup.js`、ink 渲染在 `ToolLines.js`、纯文本渲染在
   `transcriptLines.js`。任何卡片改动**必须三处各落一份**，否则默认路径（`KHY_INLINE_TRANSCRIPT` 默认开）看不见。
2. **CC 模式是预览态回声桩**（`utils/ccMode.js:35-37` `isCcPreview()` 恒 true），六类实体里四种在 CC 侧
   **完全没有渲染**。以 CC 为主要落点 = 建在预览态上。
3. **「状态 → 字形 + 颜色」没有单一真源**：现存 5 张各抄各的表（`CcMcpStatus.js`、`CcPhoneLinkPanel.js`、
   `CcCollapsible.js`、`taskPanelLines.js`、`RightPanel.js`），后两张写死 hex 不经 `resolvePalette`。

---

## 2 裁决：R-1 ~ R-7

人授权「有你替代我仲裁」，2026-11-23 逐条裁决如下。**每一条都可在代码里复验。**

| # | 裁决 | 理由与依据 |
|---|---|---|
| **R-1** | 建 **Legacy 为主，CC 侧只做「不炸」的最小投影** | CC 是预览态回声桩；tool/thinking/error 三角色 CC 侧无渲染。以 CC 为主要落点等于建在预览态上，任何「CC 侧实体卡片」只能算设计预演 |
| **R-2** | **零新增 `KHY_*` env 门控** | `check-tui-gates.js` 的 `MAX_GATES=242` 只降不升（唯一上调口是 `--baseline N`，会改写源码）；`debt-ledger.json` 的 plan 阶段A 明写「新门只登记不新增：TUI 区再加门控前先问『能不能不加门』」；H7 目标 ≤40。⇒ 交互开关一律 options/props 注入（先例 `frameBudget.js` 的 `opts.env`）；用户偏好走 `tui/tuiConfig.js` → `~/.khyquant/tui.json`；复用既有门 `KHY_CARD_CLICK`/`KHY_INLINE_TRANSCRIPT`/`KHY_CC_TUI`/`KHY_SELECT` |
| **R-3** | 「永不自动折叠」**收窄**为「折叠态里失败仍可见」+「高危 notice 默认展开」；**不碰 `[DESIGN-ARCH-053]` §2 的 agent 散文折叠禁区**；**不新增 role、不扩 `foldModel.kind` 枚举** | 扩枚举会波及所有既有消费方；区分需求一律用消息对象上的**加性字段**（`_timeline` 已有此先例，旧 reader 忽略未知字段） |
| **R-4** | 符号**只从既有词表取**，且**按状态/焦点出现、不得常驻** | `tui/AGENTS.md` §0.7 明文禁「始终显示的标记（如每行都有 ▸）」、禁状态信号 >2/状态、禁颜色超过 4 种；`[DESIGN-ARCH-102]` §7.3 已钉死 `✓ ✗ ⚠ ℹ ▸ ▾ → ⋯ ⠋⠙⠹⠸`。三个带 carve-out 的（`◆` `toolDisplayLine.js`、`•` `toolOutcomeSeverity.js`、`💭` `thinkingDuration.js`）逐一出处登记 |
| **R-5** | 非 TTY 全平铺**不做成 TUI 的 render 分支**，改为**纯函数投影** | 本仓 TUI 层**没有任何非 TTY 渲染路径**（非 TTY 只被用来关闭各种写入）。唯一不撞配额的路：复用 `transcriptLines.js` 已有的纯文本行数组作为天然平铺形态，由 CLI 层在 `isTuiActive()` 为假时直接消费，不进 ink 树、不加 env 门 |
| **R-6** | hover 与拖选**物理互斥** ⇒ **保拖选，不做 hover** | 1003 是 60~120Hz 事件洪流且**必然吞掉原生拖选**；本仓已知的未解权衡，需产品裁决而非技术绕过 |
| **R-7** | **OSC 8：引入**（人 2026-11-23 裁决，**覆盖** `src/cli/markdownLink.js:22-24` 的成文决定） | 见 §5 的裁决留痕 |

---

## 3 卡片注册表（单一真源）

落点 `docs/10_规范/registry/CARD-REGISTRY.json`；运行时由
`runtime/node/backend/src/cli/cardRegistry.js` **按 path 读、不 require**
（先例 `services/entrypoints/registry.js:34`：读一个已登记的真源数据文件，不构成跨层 import 源码）。

### 3.1 语义层落 `src/cli/` 根，不落 `tui/`

`cardRegistry.js` 与 `cardMerge.js` 都在 `src/cli/` 根，**不 require 任何 `cli/tui/**`**，
只被 tui 层反向 require。理由：先例 `src/cli/modelChoiceGrouping.js`——同一份语义有两个消费面
（TUI ink + 经典 REPL）时，叶子放 `cli/` 根正是为了「避免 `cli/handlers/**` 反向依赖 `cli/tui/**` 的分层倒置」。
本注册表的两个消费面（渲染层 + 提示词装配）是同一形状的倒置风险，处方相同。

### 3.2 字段表

| 区 | 字段 | 说明 |
|---|---|---|
| `meta` | `id/title/version/schemaVersion/updated/ssot/loadMode/failSoft` | `ssot` 指回本文；`loadMode: read-json-by-path`；`failSoft` 语义见 §6 |
| `vocabulary.kinds` | 冻结 7 种，**次序即渲染序** | `[tool, skill, mcp, error, reasoning, note, task]` |
| `vocabulary.kindAliases` | 别名归一，**不扩枚举** | `notice → note + severity`；`gateway → note + channel:'gateway'`；`approval → 所属 kind + lifecycle:pendingApproval + 加性字段 approval` |
| `vocabulary.lifecycle` | 六态，**逐字复刻** `toolExecutionGroups.js` 的 `TOOL_RUN_STATUS` | `inputStreaming/pendingApproval/running/success/error/cancelled` |
| `vocabulary.statusAliases` | 逐字复刻同文件 `STATUS_ALIASES` | `pending→inputStreaming`、`awaitingApproval→pendingApproval`、`failed→error` |
| `vocabulary.severity` | 三档，逐字复刻 `toolOutcomeSeverity.js` 的 `SEVERITY` | `ok/notice/error` |
| `vocabulary.glyphs` | 16 条目（15 个不同字符），**每项带 `char + source(文件:行) + when`** | 含三个 carve-out；`▸` 登记两个角色（focus / disclosureClosed），各带不同 source |
| `glyphMatrix` | `(lifecycle, severity) → 字形` 纯函数查表 | 取代现存 5 张各抄各的状态表的第一步 |
| `summaryTemplates` | 8 条，每条 `kind + toolType? + producer + line + notes` | **`producer` 点名既有函数，内容不复制**（见 §4） |
| `merge` | 合并策略 + 两个注入点 | `implemented` 据实登记 |
| `interactions` | 交互绑定 | `implemented` 据实登记；复用 4 个既有 `KHY_*` 门 |
| `degrade` | `nonTty / noColor / narrow / osc8` | 见 §5 |

### 3.3 关键裁决：kind 枚举

**7 个独立 kind，4 个别名归一。** 不新增 role、不扩 `foldModel.kind` 枚举（R-3）。
`task` 保留为 kind 是因为 `foldModel.js:27` 的 kind 注释里**本来就有** `'task'`，
且 TaskListPanel/taskPanelLines/taskSurface 一族既存——独立成 kind 是承认现实而非扩枚举。
`notice` 与 tool/skill/mcp 的差别只是一个严重度档（`toolOutcomeSeverity` 已有 ok/notice/error 三档），
独立成 kind 会把每个既有 kind 劈成两半。`approval` 是**状态**不是实体，
其字段模型 `permissionNotice.js` 的 `cardRows()` 已返回已类型化行 `{key,kind,label,value,pointer}`，复用即不造第二套。

### 3.4 关键裁决：状态词表

任务书的 `warning` 终态实现为 `lifecycle:'success' + severity:'notice'`（字形 `•`、色 warn），
**不新造第五态**——这正是 `toolDisplayLine.js` 既有四显示态（running/ok/err/notice）的形状。
仓内已有三处状态词汇（`TOOL_RUN_STATUS` 六态、`toolOutcomeSeverity` 三档、`toolDisplayLine` 四显示态），
注册表只做**映射**不做第四份。`[DESIGN-ARCH-155]` R6 禁新增工具名表，同纪律适用于状态词表。

---

## 4 摘要模板：全部委派既有生产者，禁空计数

**不新写拼串逻辑。** 每个模板的 `producer` 字段点名一个真实存在的既有函数，注册表只存指针：

| 场景 | 生产者 | 说明 |
|---|---|---|
| tool / terminal / file / search / generic | `cli/toolDisplayLine.js` `describeToolLine()` | 已与 `[DESIGN-ARCH-155]` §5 逐字段对齐；语法 `<符> <动作> <目标>[ · <结果量>][ · <耗时>]` |
| tool 组行（合并后） | `describeGroupLine()` | `{caret}{glyph} {verbs join ' + '}{target} · N 步 · M 失败`；**时长绝不求和**（§3 R7 成文禁令） |
| 族计数段 `read 3 · shell 2 · search 1` | `cli/toolExecutionStats.js` `renderStatsText` | 按 `TOOL_FAMILY` 序、`>0` 过滤、英文族名——**这就是「禁空计数」的既有实现** |
| 在跑聚合 | `cli/statusBroadcast.js` `buildLiveStatusBroadcast()` | 7 类词表 + `CATEGORY_ORDER` 确定性序 + WeakMap 记忆化 |
| reasoning | `cli/thinkingDuration.js` `buildThinkingSummary()/buildThinkingHeader()` | `💭 思考 7s · N 字（Ctrl+O 展开）` |
| task | `[DESIGN-ARCH-102]` §7.3 既有形 | `✓ 12 已完成` |
| error | — | **必须带修复建议**（`tui/AGENTS.md` §0.10「禁止错误消息无修复建议」） |
| skill / mcp / error（三条） | `producer: null` + `producerStatus:'no-existing-producer'` | **据实登记，不指假函数充数**。这三类今日零渲染、仓内无既有显示生产者 |

**分层纪律**：回合级汇总「执行工具 N 次 · 完成 X · 失败 Y · 未完成 Z」是允许的（stats 区，带 breakdown）；
禁的是**卡片摘要里没有 breakdown 的裸计数**（`Used 6 tools`）。

**CC 显示名变体**（Read/Bash/Search）须经 `cli/toolHeaderDisplayName.js` 的
`renderTheme.getToolDisplayName` 解析器（既有门 `KHY_TUI_TOOL_DISPLAY_NAME`），不新开。

---

## 5 降级、OSC 8 与非 TTY

### 5.1 非 TTY（R-5）

**不做成 TUI 的 render 分支。** 本仓 TUI 层没有任何非 TTY 渲染路径，要从零造一条 render 分支，
而 Legacy 零破坏原则下必须是「新文件 + 门控」——门控无配额（R-2）。
⇒ 改成**纯函数投影**：`transcriptLines.js` 已有的纯文本行数组就是天然平铺形态，
由 CLI 层在 `isTuiActive()` 为假时直接消费。去掉交互后仍是完整可读报告。

**v1 范围据实收窄**：只有今日已有 `transcriptLines` 发射器的 kind 做平铺
（tool/reasoning/note/task）；skill/mcp/error 平铺**显式延后并记录**。
真正的非 TUI 渲染器 `cli/toolDisplay.js`（1263 行）是本系统的**第四处投影**，v1 不吃模型。

### 5.2 OSC 8（R-7）—— 对一份成文决定的反转，此处留痕

**原决定原文**（`src/cli/markdownLink.js:22-24`）：

> khy 的设计是显式 `text (dim url)`（在任何终端都能看清真实目标，不依赖 OSC 8 能力），
> 这是有意的渲染选择而非缺陷，故**不**引入 OSC 8

**覆盖它的人与日期**：人，2026-11-23（任务书硬约束 #6 要求「OSC 8 超链接始终写入 hyperlink 元数据，
终端不支持时静默剥离，不报错」）。**AI 曾建议遵循原决定**（零新增写入器、任务书那条标记为「已裁决偏离」），
人明确选择引入。

**覆盖理由**：任务书把 OSC 8 列为硬约束，且「点击 affordance 由 in-process 派发器提供、
不依赖终端自身链接渲染」这一条与本仓既有的 `collectLayout`/`createMouseDispatcher` 派发器兼容。

**实现范围（v1）**：只服务 `markdownLink` 这一条既有链接路径，**不做卡内链接 helper、不做四层栈**。
新增 `src/cli/osc8.js` 纯叶子：`supportsOsc8(env, caps)`（消费 `terminalCapabilities.js` 的
`supportsHyperlinks`，**今天零消费者**，显式 env 优先、复用既有门不新开）、`osc8Frame(url, text)`
（含 tmux/screen DCS passthrough 的前导 ESC 处理，参考 `ccClipboard.js:88-103`）、
`stripOsc8(s)`、`renderLink(url, text, {caps, env})`（支持 → OSC 8 帧；不支持 → `text (dim url)`）。

**回退方式**：**删掉消费方调用即可**。叶子本身无副作用、不写屏（只返回字符串），
所以回退不需要改叶子。v1 **未接消费方**（`markdownLink.js` 未改），因此今天回退成本为零。

**宽度假设**：`wrapCell.js` / `utils/text/width.js` 已把 OSC 当零宽整体吃掉，可直接依赖；
`osc8.test.js` 有断言「帧的可见宽度 == text 的宽度」钉住它。

### 5.3 其他降级

| 场景 | 规则 |
|---|---|
| 不支持 OSC 8 | 链接降级为可见文本 + 裸 URL，**点击能力保留在 in-process 派发器** |
| 窄终端（<80 列） | header 收起可选元数据，body 按**实际列宽**断行。**禁止硬编码 80**——`effectiveDims.js` 是全仓唯一读 `stdout.columns/rows` 的地方，`fallbackCols/fallbackRows` 的注释明确要求所有消费者走它 |
| 无色终端 | 焦点环降级为 `▸` 前缀标记（§0.8 已核准「反显背景 + ▸ 前缀」）；状态区分有**非颜色冗余通道**（字形本身，`ccThemeBg.js:95-105` 的成文纪律） |
| 鼠标 | 开启条件 `isTTY && mouseButtonsEnabled(env, platform, {hasWheelConsumer})`；CC 模式 `hasWheelConsumer:false` ⇒ 默认 off ⇒ **CC 下卡片默认不可点击**，需显式 `KHY_MOUSE=click`。未知终端兜底 `return false`——这是「可点击」的物理边界，不是 bug |

---

## 6 零破坏与 fail-soft（**禁止写反**）

**零破坏的机制**（这才是真正的保证）：两个注入点都是**可选的**——
`ProcessGroup.groupTimeline(timeline, mergePolicy)` 的第二参，与
`toolExecutionGroups.projectToolExecution(input)` 的 `input.mergeRuns`。
调用方不传时，宿主函数**根本不 consult 合并叶子**，走它自己那份未改动的内联实现。
v1 无任何调用方传参（三个既有 `groupTimeline` 调用点都只传 1 参，已逐个 grep 确认），
故该分支默认不可达。⇒ **零破坏靠的是「不可达」，不是「等价」。**

**等价性的证据边界**（不要宣称比这更强）：`cardMerge.js` 的缺省策略是内联实现的**重新实现**，
不是同一份代码。二者在「今日实际出现的 timeline 形状」上逐元素相等，由 `cardMerge.test.js` 的
黄金判据钉住；但这不是代码共享，故不能推出「任意输入都相等」。
**已知分歧**：`{kind:'tool'|'text'}` 形条目今日不出现在 timeline 里，缺省策略会把它并成一组
而内联实现不认——这类输入若将来出现，**必须先补进黄金判据再谈等价**。
该分歧已由 `cardMerge.test.js` 的「known divergence」测试用 `notDeepStrictEqual` 显式钉住。

**fail-soft 语义**：加载失败（缺失 / 损坏 / 校验不过）⇒ `loadCardRegistry` 返回 null，
消费方**根本不查本表**，tool/reasoning/note/task 的渲染路径逐字节回到今日行为。
注册表只对今日零渲染的 kind（skill/mcp/error）增加渲染。
**禁止**编写「手写 defaults 简化子集」那种假回退——那会让注册表损坏时用户看到**另一套简化输出**，
而不是今日行为。唯一真正逐字节的回退是「根本不查注册表」。`cardRegistry.js` 的
`validateCardRegistry` 有一条机检专门禁这种写法。

---

## 7 帧高、单写者与其他硬约束

| 约束 | 处置 |
|---|---|
| **零新增 chrome 行** | `chromeBudget.js` 的 `chromeRows` 只读 8 个键（inputRows/statusRows/toastRows/messageBarRows/agentTreeRows/streamingRows/extraRows/slack），**新增 shares 键是静默 no-op**；且 `App.js` 的 `const slack = 1` 与 `liveBudget()` 自带的 -1 是两笔，直接喂 shares 会**双重计费、静默丢一行视口**。⇒ v1 不新增 shares 键；卡片要么在转录内继承既有消息行，要么做不占 chrome 的浮层（抄 `ccOverlayLayout` 的 `chromeLadder`：MIN_CHROME=5 / FULLSCREEN_RESERVE=1 / LIST_FLOOR=1） |
| **零行进上帝文件** | `App.js` 8201 / `replSession.js` 14356 / `toolUseLoopCore.js` 11184（字节级 LF 计数；`Get-Content` 会少算 227~329 行，别用它）。三者均已超 `arch-debt-baseline`（+334/+439/+389，R2b 已红）。⇒ 一行都不加 |
| **单写者**（§0.9.7） | 新代码**绝不允许自己 `process.stdout.write`**。`osc8.js` 只返回字符串；`CcSkillCard` 不写 stdio；唯一 `process.stdout.write` 在守卫脚本自身，合规。⚠ `cli/tui/uiAdapter.js` 直写 `process.stderr` 是**未登记的绕过者**，待单独排期 |
| **R4** | 最大新文件 `cardRegistry.js` 746 行，全部远低于 2500 |
| **不新增依赖** | `package.json` 的 deps 42 / devDeps 16 未变 |
| **colocated 测试** | 每个新 `.js` 都有同目录同名 `.test.js`（`check-repo-layout.js` 的 entry-buffer 判据 + promotion-incomplete，超基线 2470 后 warning 升 error） |

---

## 8 锁步机制：如实收窄，不许宣称全锁步

机器判据管到的：**kind 集与次序、字形全集、别名闭合、期望 lifecycle/severity、producer 路径与符号存在性、
提示词片段字节**（`buildCardPromptFragment` 是生成物，改 JSON 后重跑，`check-card-registry` 的
`--json` 契约含 counts）。

机器判据**管不到**的（设计文档必须如实写）：**模板内容**与「三处投影是否真的接入注册表」。
理由：模板内容由 `producer` 点名的既有函数产出，注册表不复制其文案，故没有字符串可比；
「是否接入」今天没有消费方，无从断言。⇒ 锁步靠「点名的函数还在不在」来绑，
`checkCardRegistryLockstep` 的 JSDoc 已写明这个代价。

**代价的实话**：生产者改文案，门禁全绿，而 ink/纯文本实际渲染仍走原函数不变——
这是「委派」换来的可维护性，代价是文案级漂移不可机检。

---

## 9 v1 落地状态（2026-11-23）

### 9.1 已落地

| 文件 | 行数 | 测试 |
|---|---|---|
| `docs/10_规范/registry/CARD-REGISTRY.json` | — | 由 `cardRegistry.test.js` 正测覆盖 |
| `docs/10_规范/registry/CARD-REGISTRY.prompt.md` | 52 | 生成物，两次生成 sha256 一致 |
| `runtime/node/backend/src/cli/cardRegistry.js` | 746 | 23 例 |
| `runtime/node/backend/src/cli/cardMerge.js` | 388 | 19 例 |
| `runtime/node/backend/src/cli/osc8.js` | 321 | 19 例 |
| `runtime/node/backend/src/cli/tui/ink-components/CcSkillCard.js` | 571 | 21 例 |
| `runtime/node/backend/scripts/ci/check-card-registry.js` | 268 | 13 例 |

**合计 95 例全绿**；`node --check` 全过；守卫本体 exit 0（0 error / 4 warning）。
门禁：`check-tui-gates` **227/242** exit 0（未新增 `KHY_*`）；
`check-repo-layout` 的 `docs-index-complete:0`、`functional-unit 277<基线 290`、
`entry-buffer 2431<基线 2470`，均未回归。

### 9.2 修改的既有文件（仅两处注入点）

- `src/cli/tui/ink-components/ProcessGroup.js`：`groupTimeline` 加**可选**第二参 `mergePolicy`，
  分支 `if (mergePolicy && _cardMerge && typeof … === 'function')`，外加模块加载期的 try/catch require。
  5 个静态导出（`groupConsecutiveTools/groupTimeline/statusSummary/groupTitle/classifyTool`）仍在。
- `src/services/domain/catalog/toolUseLoop/toolExecutionGroups.js`：`projectToolExecution` 的
  `input.mergeRuns` / `input.mergePolicy` 可选字段。

### 9.3 **未接线**（据实登记，非遗漏）

`loadCardRegistry` / `buildCardPromptFragment` / `osc8.renderLink` / `CcSkillCard` /
`cardMerge` 两个注入点**今日零运行时消费方**；注册表的
`merge.injectionPoints[].implemented` 与 `interactions.implemented` 都是 `false`。

**接线要改 `App.js`，那是上帝文件门**（R-4 红线 + R2b 已红 + 零行进硬约束）⇒ 需人拍板。
可行的零行路径：把卡片行折进 `App.js` 已在消费的 `toolExecutionSink.panelRows` 返回值，
或走 App.js 已在调的 hook。

### 9.4 明确延后的（砍掉的过度设计）

`panel-app` toolType（grep `panelApp|panel-app` 零命中，`src/tools` 无 openApp/launchApp 注册名）、
`jump-to-error` 交互（仓内无 handler，留着会向模型广告一个不存在的交互）、
`useCardNav.js` + `CcCardRow.js` 焦点 hook（唯一接线点是 `App.js` 的 `_keyDispatch`，上帝文件门）、
`entityCardEntryRows.js` + liveHeightClamp（无实测 collapsed 行数之前不建）、
提示词 golden + `--write` 再生通道、卡内 OSC 8 四层栈、第二个 sink（折进 `toolExecutionSink.panelRows`）、
第二套 parity 测试（3 套合并为 1）。

**保留的两个 kind**：`skill` 与 `error`——任务书 §2.3/§2.5 明确要求，且两者都有真数据模型
（43 份 manifest / `errorEnvelope` 七件套），不算硬套也不算过度。

### 9.5 H9 粒度差（不宣称满足）

点击给到**行级**展开，键盘只给到**组级**（Ctrl+O 既有键）。行级键盘等价要改 `App.js` 的
`_keyDispatch`（上帝文件门）⇒ 延后，理由写死，**不粉饰**。

---

## 10 与既有设计的关系

| 既有设计 | 关系 |
|---|---|
| `[DESIGN-ARCH-102]` Khy TUI 统一规则手册 | 上位规则真源；符号词表 §7.3、键位表 §6.1、H9 都在那里。**本文 §7.3 的 carve-out 三个字形需在 102 补登记或显式 carve-out** |
| `[DESIGN-ARCH-155]` 工具调用短显示规范 | 摘要内容契约；R6 禁新增第 5 张工具名表 ⇒ 本文只做映射 |
| `[DESIGN-ARCH-053]` | agent 散文折叠禁区，本文不动 |
| `[DESIGN-ARCH-151]` | 思维链折叠存储与显示减载；「再建一个 thinking 存储」直接违反红线 |
| `[DESIGN-ARCH-223]` 终端形态唯一化 | 只管「有几种界面」；本文只管「每种实体长什么样」 |
| `tui/AGENTS.md` | 工程约束真源（零破坏 / 渲染安全 / 性能 / 单写者） |

---

## 11 待人裁决项（AI 不得自行决定）

| # | 问题 | 备选 |
|---|---|---|
| **C-1** | **接线要不要做、走哪条零行路径** | (a) 折进 `toolExecutionSink.panelRows`（App.js:7410 已在消费）(b) 走 App.js 已在调的 hook (c) 暂不接线，v1 就停在「注册表 + 叶子 + 组件」 |
| **C-2** | MCP 的 `mcp__server__tool` 归一化要不要改 | 不改 ⇒ MCP 卡片拿不回 server 归属，MCP kind 永远只能落 generic。改 `_normalizeKey` 属显示层行为变更 |
| **C-3** | 两个 Skill 注册表的单一真源定哪个 | `src/skills/index.js`（43 份 manifest）vs `services/skillRegistry.js`。不定则 skill 卡片的数据源不稳 |
| **C-4** | `[DESIGN-ARCH-102]` §7.3 要不要补登记 `◆`/`•`/`💭` 三个字形 | 不补则 `R-4` 与 `glyphVocabularyViolations` 自相矛盾 |
| **C-5** | hover 要不要重议 | R-6 判了「保拖选不做 hover」，但这是产品取舍不是技术结论 |

---

*2026-11-23 · 事实基线来自两轮只读侦察（8+6 代理）+ 一轮实现与对抗验收 · 状态：v1 已落地未接线*
