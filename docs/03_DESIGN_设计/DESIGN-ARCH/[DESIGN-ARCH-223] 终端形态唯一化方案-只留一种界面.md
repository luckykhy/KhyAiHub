# [DESIGN-ARCH-223] 终端形态唯一化方案：只留一种界面

<!-- IMPL-STATUS: todo -->
<!-- IMPL-DRIFT-AUDIT: 2026-11-22 · 落稿 · 依据见 §2 实测表 -->

> **定位**：本文是**终端界面形态**维度的唯一裁决真源，回答「khyos 的终端最终长成什么样」。
> **裁决**：终端**只保留一种交互界面**——Ink TUI。其余形态要么并入、要么降为非界面输出契约、要么删除。
> **不重复** `[DESIGN-ARCH-117]`（端矩阵：有哪些端）与 `[DESIGN-ARCH-221]`（终端清单与能力词表：端怎么声明）。
> **隶属**：TUI 设计族。族计数口径**实测不统一**：按 `[DESIGN-ARCH-122]` §1 五组成员表逐组点数为 **23 编号 / 24 文件**（`119` 同号双文件），`[DESIGN-ARCH-122]:5`、`[DESIGN-ARCH-102]:4`、`docs/00_INDEX_文档索引.md:200` 三处亦写 23/24；同族其余 `.md` 头部的「隶属」行已于 2026-11-22 批量订正为 23/24（此前 18 份写「20 编号 / 21 文件」、`[DESIGN-ARCH-129]:6` 写「21 编号 / 22 文件」），`[DESIGN-ARCH-167]` / `134` / `140` / `178` 不写计数。**本文原写「20 编号 / 21 文件」是陈旧值**，订正见 §2.7 C-17。总纲与 scope 裁决见 `[DESIGN-ARCH-122]`；规则冲突以 `[DESIGN-ARCH-102]` 为准。
> **状态**：设计稿，**待人工评审**。本文主体（§1–§6）未改动任何生产代码；
> **§9「信息密度对齐」子方案已于 2026-11-23 落地生产代码**，是该盲区的实施方案，见 §9。

---

## 0 一句话结论

**终局：khy 只有一种终端界面——Ink TUI。没有第二套界面可选。**

| 原形态 | 终局处置 | 理由一句话 |
|---|---|---|
| **Ink TUI**（Legacy App） | **保留为唯一界面** | 功能完整、已是默认、投入最大 |
| **CC TUI**（预览态） | **并入 Ink TUI**，外观能力变成可切换的视觉配置 | 它**真正独占的只剩外观**；功能面多数是 Legacy 的重复实现，但**手机联动命令桥是真接线、真独占**（订正见 §2.7 C-4/C-5） |
| **经典 readline REPL** | **删除**，其仅存的独有能力**补齐进 Ink TUI** | 缺口数**存疑**：`appHostHelpers.js` 注释称 3 处，`replSession.js:893-895` 注释称 4 项，**两份源码注释直接矛盾，动手前必须先裁决**（订正见 §2.7「源码矛盾」） |
| **一次性 CLI** | **保留但降格**：它不是界面，是**同一套界面的非交互输出契约** | `-p` 走独立分支不碰 Ink，是脚本入口不是形态 |

**核心判断：唯一化的障碍不是「CC 没做完」，是「经典 REPL 还差几个命令没搬进 TUI」。**
缺口条数本身**尚未定案**（3 条 vs 4 条，两份源码注释互相矛盾，见 §2.7「源码矛盾」）；
补齐它们、并先给管道/CI 的非 TTY 路径定好契约（§2.7 R-1），经典 REPL 才**可以整体删除**。

---

## 1 唯一化为什么可行（本轮新增的核查结论）

上一版方案曾把形态收敛为「一主二从」，保留经典 REPL 作为兜底。本轮进一步核查发现：

> **兜底的价值，来自它能顶替 TUI 的场景；而那些场景里 TUI 其实没坏。**

具体地，经典 REPL 承担 3 项职责，逐项检验是否真的需要一套独立界面：

| 经典 REPL 的职责 | 唯一化后怎么办 | 判定 |
|---|---|---|
| ① **非 TTY**（管道 / CI） | ⚠ **原判据被推翻**。`replSession.js:1109` 的 `options.oneShot && options.prompt` 只覆盖 `khy ai "x"`；而 `echo x \| khy`、CI 里不带 `-p` 的裸 `khy` **今天拿的就是经典 REPL**（`replSession.js:1047-1048`：TUI 分支不进、one-shot 也不命中时直接落到经典 REPL，readline 建在 `:1585`） | **需要界面**——删除前必须先给这条路径定契约（§2.7 R-1） |
| ② **TUI 崩溃后的降级** | TUI 自愈阶梯已有 4 级：还原终端 → 强制源 heal → runtime 修复 → **重试一次**（`replSession.js:963-1032`） | **重试仍失败 = 真的坏了**，此时退到无界面错误输出即可 |
| ③ **未移植的交互 handler** | 缺口数**存疑**（3 条 vs 4 条，源码注释互相矛盾，见 §2.7「源码矛盾」），全部可补齐进 Ink | **必须补齐，这是唯一化的真实工作量** |

**结论**：职责 ① **不是**「已被 one-shot 覆盖」——one-shot 判据要求同时有 `oneShot` 与 `prompt` 两个 options，管道/CI 的裸 `khy` 两个都没有，它落到的是经典 REPL。⇒ 唯一化前**必须先裁决这条非 TTY 路径的契约**（降为一次性输出？还是允许非交互 stdin 批处理？）。
职责 ② 在「重试仍失败」时无界面可退；职责 ③ 是真实缺口。

---

## 2 事实基线（本轮实测）

> 口径：仓库实测 > 文档主张。每条给路径 + 行号；未读到的写「未核实」。

### 2.1 分派链与形态判定

```
bin/khy.js → src/cli/repl.js → src/cli/replSession.js:898
```

| 形态 | 判定式 | 位置 |
|---|---|---|
| Ink TUI | `tuiRequested && process.stdout.isTTY` | 三处：`:483`（bootFrame 行数）、`:507`（bootWindow）、`:898`（TUI 分支头） |
| 经典 REPL | `KHY_FULL_TUI=0` / 非 TTY / TUI 崩溃降级 | `replSession.js:474-475`（`tuiOptOut`/`tuiRequested` 两个 const 定义）、`:1041-1043`（降级提示） |
| 一次性 CLI | `khy -p/--print`（text/json/stream-json）、`khy ai "问题"` | `bin/khy.js:1944`、`:1893`、`printOutputFormat.js` |

> **订正（C-1）**：原表把 Ink TUI 判定式写成 `replSession.js:474-475` 与 `:898`。**`:474-475` 不是判定式，是 const 定义**（`:474` `tuiOptOut`、`:475` `tuiRequested`）；合取式 `tuiRequested && process.stdout.isTTY` 的真位置是三处：`:483`、`:507`、`:898`。

**⚠ 易漏的分叉**：`khy ai "问题"` 在 **TTY 下走 TUI 分支**（`replSession.js:466-475` 注释自述：
「under a TTY `khy ai "…"` takes the TUI branch, and only non-TTY falls to the one-shot return」）。
即**一次性形态只在非 TTY 时才真的「一次性」**。

**⚠ `khy -p` 路径是干净的**：走 `bin/khy.js:1944` 的 `printOutputFormat` 独立分支，**不经 `startRepl`、不加载 Ink**。
⇒ 显式带 `-p` 的脚本场景不受唯一化影响。**但这不等于「脚本/管道场景全部安全」**——不带 `-p` 的管道/CI 走的是经典 REPL（见 §1 ① 与 §2.7 R-1）。

### 2.2 Ink TUI 内部的两套实现

| 项 | 事实 | 位置 |
|---|---|---|
| 根组件 | Legacy `App.js`（**8218 行**，R2 存量巨石） vs CC `CcApp.js`（1270 行） | `ink-components/` |
| 门控 | `isCcMode()` = `KHY_CC_TUI === '1'` | `tui/utils/ccMode.js:53-55` |
| **CC 是预览** | `isCcPreview()` **恒返回 true** | `ccMode.js:35-37` |
| CC 桩 | AI 回应是回声（`[预览] 未连接 AI 网关`）；slash 命令只回显「预览模式：未执行」 | `CcApp.js:931-944`（回声文案在 `:940`）；slash 回显在 `:1034` 与 `:1060` |
| CC 真接线 | `/copy`（`CcApp.js:1030`）、Ctrl+E 外部编辑器（`:845`）、Ctrl+R（`:821`）、鼠标选择/复制，**外加第 5 项：手机联动命令桥** | `CcApp.js:22-23`；手机桥 `CcApp.js:898-928` → `ccPhoneLinkCommand.js:70`（`require('../router')`）与 `:78`（`route()`） |
| 活的布局 | 2 种：Legacy 单栏全宽（默认）+ `PreviewLayout` 宽屏分栏（**≥122 列自动开**） | `App.js:7049-7054` |
| 死门控 | `KHY_THREE_COLUMN` **NOT WIRED**，块只算 flag、无人消费 | `App.js:7636-7656` |

> 行数口径 = `split('\n').length`（与仓库自有 `archDebtScan` 的 R2 口径一致）。

**CC 侧规模（实测，订正 C-6）**：原写「37 文件 / 约 7640 行」的分解**全错**。按本轮复核：

| 口径 | 文件数 | 行数 |
|---|---|---|
| `utils/cc*.js` | 18 | 2477 |
| `ink-components/Cc*.js`（**不含** `CcApp.js`，大小写敏感） | 16 | 3712 |
| `CcApp.js` | 1 | 1270 |
| **按原口径合计** | **35** | **7459** |
| 若把 `components/Cc*`（3 个 / 250 行）、`ccPhoneLink*`（2 个 / 175 行）、`ccMessageProjection.js`（1050）、`ccOverlayLayout.js`（286）、`theme/ccTheme.js`+`ccThemeBg.js`（412）也计入 | 约 **42** | 约 **8300** |

对照 Legacy 单根 `App.js` 8218 行 ⇒ **CC 是等量级的第二套交互栈，不是「一层皮」**。
且 `App.js` 本身是 R2 存量巨石（「只许减不许增」），**两套并行 = 每次改交互要改两棵巨石**。

**CC 真正独占的资产 = 外观 + 少数真交互**（订正 C-4 / C-5，原判「独占的只是外观」被推翻）：

- **独占交互**：Ctrl+P 命令面板（`CcViewStack.CcCommandPalette`：分组 + 实时过滤 + **每视图状态缓存**，`CcApp.js:815`）、Ctrl+G 手机联动面板 + 命令桥（`CcApp.js:858-867`，桥见 `:898-928`）、Ctrl+E 外部编辑器（`CcApp.js:845`）、Ctrl+T AgentTree 折叠开关（`CcApp.js:839-840`）、Ctrl+Y 剪贴板（`CcApp.js:872`）。
- **外观**：无边框输入框、纯文本用户消息、`+` 粗体青色工具名、单行状态栏 —— 这些 `tui/theme/ccTheme.js`（已存在，且是 `AESTHETICS-TOKENS.json` 的对齐点）就能表达。
- **不算独占的反向事实**：AgentTree / transcript / vim 模式 / 历史搜索 **Legacy 全都有**，不能算 CC 资产。
- **未接线的死 prop**：CC 的 `shell` / `voice` 是死 prop，不构成「已具备能力」。

### 2.3 唯一化的真实工作量：经典 REPL 的缺口清单 ✅（条数存疑，源码矛盾见 §2.7.3）

`appHostHelpers.js:203` 的 `tuiUnsupportedReason()` 是**这条缺口的候选权威清单**（订正 C-8：它**不是**「单一真源」——G3 的分流与该函数无调用关系，见下）：

| # | 缺口 | 位置 | 补法 | 难度 |
|---|---|---|---|---|
| **G1** | `/forgot`（找回密码） | `appHostHelpers.js:210-211`（无条件 `return '找回密码'`） | 移植密保问题流程为 Ink 表单（参考 `bin/khy.js:1125` `_recoverViaSecurityQuestion` 的既有逻辑） | 中 |
| **G2** | `/learn` 离线课程交互 | `appHostHelpers.js:216-217` + `_learnNeedsClassic()`（`:188-196`） | 判据**不是**「无可用模型」而是「**适配器注册表为空**」；注册表恒非空 ⇒ `_learnNeedsClassic()` **恒 false** ⇒ **G2 是幽灵缺口**（订正 C-9） | **接近零** |
| **G3** | `/apikey` 高级网关配置（完整设置树） | `App.js:3142`（菜单项名「其他高级配置（经典模式）」）→ `:3152-3154`（`top.action === 'advanced'` 即 push notice） | 移植设置树为 Ink 多步表单 | 中高（工作量被低估，订正 C-10 / R-5） |

**关键订正（三条，原表述全部不准确）**：

1. **C-8 —— `tuiUnsupportedReason()` 不是单一真源**。G3 的分流在 `App.js:3152-3154`，与该函数**没有调用关系**（`tuiUnsupportedReason` 在全仓只有 **1 个调用点**：`App.js:3681`）。**经典模式分流出口全仓共 2 处**：`App.js:3153` 与 `App.js:3687`。
2. **C-9 —— G2 是幽灵缺口**。`_learnNeedsClassic()` 的真判据是「适配器注册表为空」（`appHostHelpers.js:188-196` 读 `aiGateway.getStatus()`），而注册表恒非空（复核代理称恒 19 项；本次静态读盘 `aiGateway.js:2206-2239` 数出 **18 项**——条数不必纠结，**非空即让该函数恒返回 false**）⇒ `/learn` 在 TUI 里**从来没被拦过**。且该 `case` **不区分子命令**：一旦条件为真，会把 `/learn progress` / `rank` / `roadmap` / `export` 等**纯打印子命令一并拦掉**。若保留此 case，必须加 `subCommand` 白名单。
3. **C-10 —— `FormFlow` 的「多步」是窄义**。它支持**固定有序字段的前进式分步**（`input` / `password` / `select` / `checkbox` + per-field `validate`）；**不支持回上一步、不支持条件分支/动态字段、Esc 一刀全废**。G3 的设置树必须 **N 层链式 `askForm` + JS 分支手搭**，先例在 `App.js:3132` → `3159` → `3191`。

**其余命令的原生化状态（照抄 `appHostHelpers.js:212-225` 注释，但见下方「源码矛盾」）**：
`/rollback` `/worktree` `/review` `/study` `/intent` `/mind` 已在 TUI 内原生执行（`:222-225` 逐个点名）；
`/login` `/register` `/passwd` `/model` 已走 `FormFlow` 原生覆盖层；
`/pool` `/publish` `/docs` `/cloud` `/app` `/plugin` 等**注释声称**已走 `promptCompat → FormFlow` 桥（`:212-215`）。

**⇒ 补齐 G1（+ 存疑的缺口条数）后，经典 REPL 才不再拥有任何 Ink TUI 无法提供的交互能力。**

**⚠ 源码矛盾（动手补缺口前必须先裁决，本文只采信了后者）**：

| 方 | 位置 | 说法 |
|---|---|---|
| A | `replSession.js:893-895` | 自称未移植的是 **4 项**（含 `/init` 与 `/pool import`）：`// available via KHY_FULL_TUI=0 for the not-yet-ported interactive handlers (e.g. /apikey, /init, /forgot, /pool import).` |
| B | `appHostHelpers.js:212-225` | 声称 `cloud` / `app` / `docs` / `pool` / `publish` / `ai-owner` / `init` **全部已走 uiPrompt 桥** |

两处源码注释**直接矛盾**。补充实测：`App.js` 内 grep `pool` 与 `init` 均**零命中** ⇒ 二者在 `App.js` 无原生拦截，靠全局 `uiPrompt` 桥兜底，而兜底路径 `uiPrompt.js:283-298` 落的是**真 `inquirer.prompt`**。
⇒ **实施第 2 步前必须先裁决哪份注释是事实；若 A 为真，缺口表少了两项（应为 5 条而非 3 条），第 4 步「前置条件已满足」直接不成立。**

### 2.4 `KHY_FULL_TUI` 的引用面（删除成本实测，订正 C-2）

原写「全仓仅 5 个文件引用」**错**。实测：**源码 3 个 + 磁盘 4 个 bundle = 7 个文件**。

| 文件 | 次数 | 性质 |
|---|---|---|
| `terminal/bin/khy.js` | 2 | 日志级别门控（`:1661`）+ 注释 |
| `terminal/src/cli/replSession.js` | 7 | 核心判定 + 降级路径 |
| `terminal/src/cli/tui/ink-components/App.js` | 2 | 提示文案 |
| `core/runtime/substrate/platform/khy_platform/bundled/runtime/khy/bundle.mjs` | 6 | **构建产物** |
| `core/entries/executables/modules/khy/bundle.mjs` | 6 | **构建产物** |
| `core/works/ship/npm/bundled/runtime/khy/bundle.mjs` | 6 | **构建产物**（**原文档漏了这份**） |
| `core/entries/pip/build/lib/khy_platform/bundled/runtime/khy/bundle.mjs` | 6 | **构建产物**（**原文档漏了这份**） |

**三条必须一起记的实测事实**：

1. **这 4 份 bundle 已被 `.gitignore` 吞掉，默认 grep / ripgrep 一个都搜不到**（本轮用默认 Grep 工具扫全仓得 37 个命中文件，其中 0 个是 bundle；必须显式指定路径才数得出上面 4 行）。
2. **4 份已互相不同步**：其中 3 份 MD5 相同（`439EC73971BACBAF8CDB13D84A8FD31F`，19,632,705 字节），`core/works/ship/npm/bundled/…` 是另一份（`AD04ECE84F60096C73209EAD6C5D1D96`，19,819,013 字节）——至少已分叉。
3. **无测试文件依赖该 env**（字面成立，订正 C-3）：但漏了两件事 ——
   ① `replTestHarness.js:439` 传的是 `fullTui: false`（走的是 `options` 而非 env，**测的就是经典 FakeReadline REPL**），共 5 套测试经它起步（`repl.tierA.fallbackMenu` / `repl.tasks.interaction` / `repl.intentAssuranceDebug` / `repl.inputFrameResize` / `__diag`）；
   ② `replSession.js:474` 是**「env 或 options」两项或**（`process.env.KHY_FULL_TUI === '0' || options.fullTui === false`）⇒ **删 env 必须同时处置 `options.fullTui` 入口**，否则这 5 套测试的经典路径直接失效。

**⇒ 删除面 = 3 个源文件 + 4 个 bundle，且 bundle 本机重建不出来**（见 §2.7 R-2）。

### 2.5 性能实据（「好看 vs 流畅」的真实成本）

来源：`works/data/khy/perf/README.md`（2026-11-04 认证基线，`--reuse-home` 口径）。

| 口径 | 读数 |
|---|---|
| 首帧（wordmark，裸 ANSI 品牌帧后） | **570 ms** |
| Ink 首帧 | 1655–1991 ms |
| `ink_esm` 阶段 | **929.3 ms**（react + react-reconciler + yoga，**是求值不是解析**） |
| `module.enableCompileCache()` | **实测无效**（暖缓存 777/966/1019 vs 无缓存 860 ms） |
| 阶段拆解其余 | khy_top_require 155 / repl_require 127 / boot_screen_paint 117 / ink_tail 77 / setup 56 |

**已证伪方向（别再试第二遍，原文口径）**：
「去 Ink 化（裸 ANSI 画启动屏）能让聊天界面更早出现」→ **不能**。
聊天界面由 Ink 画，`import('ink')` ~1 s 是硬门槛；裸 ANSI 只能把「品牌图」提前，不动界面。

**⇒ 那 ~1 秒压不掉，所以「唯一界面」必须选 Ink TUI**（选经典 REPL 换来的是功能残缺，不是速度）。
唯一能优化的是余下 ~100 ms 量级的小头。

### 2.6 文档/代码分歧（一并处置）

| # | 分歧 | 实证 |
|---|---|---|
| F1 | `core/entries/README.md:56-66` 列 **9 个端**（含已删的 desktop-legacy / mobile-legacy），`entries.json` 只有 **7 条** | 读盘确认 |
| F2 | `entries.json:79` 写 npm 落点 `packaging/npm/bin/khy.js`，该路径**不存在**；真源是 `core/works/ship/npm/bin/khy.js` | 读盘确认 |
| F3 | `khy-standalone.cmd`（仓库根，同样直连 `bin/khy.js`）**未登记**进端矩阵 | 读盘确认 |
| F4 | `[DESIGN-ARCH-221]` 规划的 7 份 `khy.terminal.json` 实测 **0 份**，端矩阵重构仍是纸面 | 读盘确认 |
| F5 | `[DESIGN-ARCH-110]:125-131` 画成两条互斥分支，与代码一致，但**漏了第三形态** | 读盘确认 |
| F6 | `CLAUDE.md` §六 按「长期子系统」叙述 CC TUI，但 `ccMode.js:35-37` 自述恒预览 | 两处对读确认 |
| F7 | `App.js` 主动把用户**引导去经典模式**，是唯一化要消灭的分流；订正 C-15：**共 3 处**而非 2 处 —— `:3142`（菜单项名「其他高级配置（经典模式）」）、`:3153` 与 `:3687` 两条 notice | 读盘确认 |

### 2.7 对抗式复核订正（2026-11-22 第二轮）

> 来源：只读对抗式复核，共 **44 条声明**（29 确认 / 10 部分确认 / 5 推翻），逐条实测本方案 §2。
> 本节是**汇总记录**：C-1~C-17 是 17 处必须订正的分歧，R-1~R-10 是必须登记的 blocker。
> 纪律：本节所有行号以**本次读盘复核**为准；复核代理给出但本次未复读的行号不在此新增。

#### 2.7.1 十七处订正（C-1 ~ C-17）

| # | 原表述 | 订正后的事实 | 位置 |
|---|---|---|---|
| C-1 | Ink TUI 判定式在 `replSession.js:474-475` 与 `:898` | `:474-475` 是 **const 定义**（`tuiOptOut` / `tuiRequested`）；合取式 `tuiRequested && process.stdout.isTTY` 真位置是**三处**：`:483`（bootFrame）、`:507`（bootWindow）、`:898`（TUI 分支头） | §2.1 |
| C-2 | `KHY_FULL_TUI` 全仓仅 5 个文件、2 个 bundle | 源码 3 个 + **磁盘 4 个 bundle**（漏了 `core/works/ship/npm/bundled/runtime/khy/bundle.mjs` 与 `core/entries/pip/build/lib/khy_platform/bundled/runtime/khy/bundle.mjs`）；4 份均被 `.gitignore` 吞、默认 grep 0 命中；且 4 份已不同步（3 份同 MD5，`core/works/ship/npm` 那份分叉） | §2.4 |
| C-3 | 无测试文件依赖 `KHY_FULL_TUI` | 字面成立，但漏了：`replTestHarness.js:439` 传 `fullTui: false`（5 套测试经它起步，测的就是经典 FakeReadline REPL）；且 `:474` 是「env **或** options」两项或 ⇒ 删 env 必须同时处置 `options.fullTui` | §2.4 |
| C-4 | CC 真接线仅 4 项 | **第 5 项是手机联动命令桥**：`CcApp.js:898-928` 真 `require('../router')` 并 `route()`（实现在 `ccPhoneLinkCommand.js:70`/`:78`），输出落 notice，桥失败时 `:909` 明确说未执行 | §2.2 |
| C-5 | CC 独占资产只是外观 | **被推翻**。CC 独有交互：Ctrl+P 命令面板（`CcViewStack.CcCommandPalette`，分组+实时过滤+每视图状态缓存）、Ctrl+G 手机联动面板+命令桥、Ctrl+E 外部编辑器、Ctrl+T AgentTree 折叠开关。反向：AgentTree/transcript/vim/历史搜索 Legacy 都有，**不算独占**；CC 的 shell/voice 是**未接线死 prop** | §2.2 |
| C-6 | CC 侧 37 文件 / 约 7640 行（utils 18 个 2016 + ink Cc 19 个 5625） | 分解全错：`utils/cc*.js` = 18 个 2477 行；`ink-components/Cc*.js` = 17 个 4982 行（不含 `CcApp` 则 16 个 3712 行）；按原口径合计 **35 文件 / 7459 行**。宽口径（`components/Cc*`、`ccPhoneLink*`、`ccMessageProjection`、`ccOverlayLayout`、`theme/ccTheme*`）约 **42 文件 / 8300 行** | §2.2 |
| C-7 | CC 桩在 `CcApp.js:931-942`、slash 回显 `:1044-1053` | 回声在 **`:931-944`**（文案在 `:940`）；slash 回显在 **`:1034` 与 `:1060`**；`:1044-1053` 实为 `CcFuzzyPicker` 的 `items` 数组 | §2.2 |
| C-8 | `tuiUnsupportedReason()` 是缺口单一真源 | 反证：G3 分流在 `App.js:3152-3154`，与该函数**无调用关系**（全仓唯一调用点 `App.js:3681`）。经典模式分流出口全仓共 **2 个**（`App.js:3153`、`:3687`） | §2.3 |
| C-9 | G2 `/learn`「仅当无可用模型时才需经典」 | 误述：真判据是「**适配器注册表为空**」（`appHostHelpers.js:188-196`），注册表恒非空 ⇒ `_learnNeedsClassic()` **恒 false** ⇒ `/learn` 在 TUI 里从来没被拦过 ⇒ **G2 是幽灵缺口**。且该 case 不区分子命令，一旦为真会把 `/learn progress/rank/roadmap/export` 一并拦掉 | §2.3 |
| C-10 | `FormFlow` 已支持多步 | 窄义成立：固定有序字段的前进式分步（input/password/select/checkbox + per-field validate）；**不支持回上一步、不支持条件分支/动态字段、Esc 一刀全废**。G3 设置树必须 N 层链式 `askForm` + JS 分支手搭，先例 `App.js:3132` → `3159` → `3191` | §2.3 |
| C-11 | A3 判据 = `tuiUnsupportedReason()` 恒 null | **不充分**：删 `appHostHelpers.js:210-211` 一个 case 即可让单测通过，但 `/forgot` 会撞闪退、`/apikey` 高级项仍被劝退经典。应改为三断言复合判据（恒 null + `src/` 下 `KHY_FULL_TUI` 0 命中含 bundle 口径 + TUI 可达 slash handler 内裸 `inquirer.prompt` 0 命中） | §5 A3 |
| C-12 | A4 基数「CC 侧代码量 < 1000 行（现 37 文件 / ~7640 行）」 | 基数错，见 C-6：按原口径 **35 文件 / 7459 行**，宽口径约 **42 文件 / 8300 行** | §5 A4 |
| C-13 | 第 2 步 G2 排第一位、工作量「低」 | G2 工作量应从「低」降到「**接近零**」，判据本身要重写（见 C-9）；若保留 case 必须加 `subCommand` 白名单 | §4 第 2 步 |
| C-14 | 删除面 = 3 源 + 2 bundle | 实际 **3 源 + 4 bundle**，且 bundle **本机重建不出来**（见 R-2） | §4 第 4 步 |
| C-15 | F7「暂需经典模式」文案 2 处 | 实际 **3 处**：`App.js:3142`（菜单项名「其他高级配置（经典模式）」）、`:3153`、`:3687` 两条 notice | §2.6 F7 / §4 |
| C-16 | A6 `grep -rn "经典模式" core/runtime/node/backend/src/` 归零 | 字面执行会把与唯一化无关的**中性注释**一起删，已知至少 9 处：`replSession.js:339`/`:925`、`startupBeats.js:7`、`handlers/ide.js:17`、`handlers/learn.js:22`、`handlers/plugin-dev.js:17`、`routerDispatchSlash.js:413`、`tuiCommandReports.js:12`、`nlConfigResolver.js:553`、`progressiveProgress.js:54` | §5 A6 |
| C-17 | 本文写「TUI 设计族（20 编号 / 21 文件）」 | **族计数无单一真源**：`[DESIGN-ARCH-122]` §1 五组成员表逐组点数为 **23 编号 / 24 文件**（`119` 同号双文件），`:5`、`[DESIGN-ARCH-102]:4`、`docs/00_INDEX_文档索引.md:200` 三处亦写 23/24；同族另有 15+ 份 `.md` 仍写「20 编号 / 21 文件」（`081:4`、`082:4`、`083:4`、`084:4`、`085:4`、`086:7`、`087:4`、`088:4`、`089:4`、`090:4`、`095:4`、`101:4`、`103:4`、`107:3`、`108:7`、`110:3`、`115:4`、`119`×2），`[DESIGN-ARCH-129]:6` 写「21 编号 / 22 文件」。⇒ 本文原值是陈旧值，按 122 §1 成员表取 23/24。**2026-11-22 已收口**：同族 19 份 `.md` 头部「隶属」行的「20 编号 / 21 文件」/`129` 的「21 编号 / 22 文件」已批量订正为 23/24（本文除外——本文这两处引用是漂移证据，刻意留档） | 文首「隶属」 |

> **C-17 的一处与复核代理不符（按本次读盘为准）**：复核代理称「223 不在 122 §1/§2 任何组成员表中」。本次读盘见 223 **已在** `[DESIGN-ARCH-122]:24`（§1 组 1「设计规范与统一规则」）与 `:38`（§2 组 1 详情）中，故该条只取「族计数口径不统一」这一半。

#### 2.7.2 十条 blocker（R-1 ~ R-10，动手前必须先处置）

| # | 级别 | 内容 |
|---|---|---|
| **R-1** | **致命** | 删经典 REPL 会**静默破坏管道/CI 的第二条非 TTY 路径**：`replSession.js:1047-1048`，TUI 分支不进、one-shot（需 `options.oneShot && options.prompt`，`:1109`）也不命中时**直接落经典 REPL**，readline 建在 `:1585`。§1 ①「非 TTY 已被 one-shot 覆盖」只对 `khy ai "x"` 成立；`echo x \| khy`、CI 里不带 `-p` 的裸 `khy` **今天拿的就是经典 REPL**。删除前必须给这条路径定契约 |
| **R-2** | 高 | **bundle 重建本机不可执行/未验证**：真源 `node core/works/ship/build/esbuild-modules.js --module khy --prod`；`core/works/record/ai/hq/BUGS.json:437-451`（BUG-023，`status: open`，2026-11-22）记录该链在 `picocolors` 解析处中止。需重建的是 **4 份不是 2 份**，且 4 份已互相不同步。⇒ 应列为**发布期动作**，正常栖息地是 `.github/workflows/dual-channel-release.yml:97`。<br>⚠ 本次读盘与复核代理有一处不符：根 `node_modules/esbuild`（0.25.12，含 `.bin`）与 `node_modules/picocolors` **均已在盘**（后者疑即 BUG-023 `suspect_area` 记录的「本地解锁」动作已执行），故当前证据只剩 BUGS.json 的 `open` 状态；**本代理未实跑构建验证**，不得据此宣称可重建 |
| **R-3** | 高 | A2 / A3 / A6 三条判据会**给假绿灯**（分别见 C-2 / C-11 / C-16） |
| **R-4** | 高 | **G1 只删 case 不移植 = 主动制造 TUI 闪退**：`appHostHelpers.js:210-211` 无条件 `return '找回密码'`；改 `null` 后 `/forgot` 穿过 `App.js:3681-3692` 掉进 `route()`，而 `routerDispatchTail.js:1377-1392` 是裸 `require('inquirer')` + `inquirer.prompt`（未接 uiPrompt 桥），会掀翻 Ink 托管输入。好消息：`_recoverViaSecurityQuestion`（`bin/khy.js:1125`）全用 input/password/list，落在 `uiPrompt.js:69` `SUPPORTED_TYPES` 内且无 `:79` 的 `when`/`filter`/`transformer`，**可走 promptCompat 桥而不必重写表单组件** |
| **R-5** | 中高 | **G3 工作量被低估**（C-10）。另：`handlers/gatewayConfigEditor.js:197` 才是真调 `inquirer` 的地方（**不在 App.js**），其 `when`/`filter` 类动态问题会触发 `uiPrompt.js:293` 整体回退到真 inquirer（兜底路径 `uiPrompt.js:283-298`） |
| **R-6** | 中 | **R2b 巨石门当前已红，不是回归**：`arch-debt-baseline.json` 记 `App.js` 基线 7867 / 现行 8218（已超 351 行）；`replSession.js` 基线 13917 / 现行 14035、`toolUseLoopCore.js` 基线 10794 / 现行 10981 **同向超标** ⇒ 整份基线已过期。R2b 只禁增长，删文案只会变更短 |
| **R-7** | 中 | **删 `CcApp.js` 必须同轮处理 4 处**：生产侧唯一消费者是 `app.js:423-425` 的 CC 门控三元表达式；另有 `tests/tui/ccOverlayFit.test.js:161`、`hooks/khy.module.json:14` 登记，以及约 30 个只服务 CC 的模块会沦为孤儿。其中 `ccMode.js` **不能删**（`app.js:109-110` 依赖）、`AgentTree.js` **不能删**（Legacy `ToolLines.js:50` 依赖），`ccClipboard`/`ccTimers`/`ccTheme`/`ccLayout` 等共享叶子也要留。<br>反向：**5 个零引用 Cc 组件可直接删**（`CcSidebarPanel` 唯一"引用"是 `ccRenderStrategy.js:55` 的字符串字面量、`CcMcpStatus` 唯一命中是 `CcPhoneLinkPanel.js:29` 的注释、`CcSelectable`/`CcCollapsible`/`CcTable` 全仓 0 引用），外加 `CcTaskCompleteCard`（只在 `CcViewStack.js:382`/`:417` 定义导出、无人渲染）与死 prop，合计约 1400 行死重 |
| **R-8** | 中 | **`docs-index-complete` 是 0 基线棘轮、没有 warning 容忍**：`check-repo-layout.js:93-103` 的 `BASELINE_IDS` 含它，基线 `repo-layout-baseline.json:22` 为 0，实测 > 基线即升 error、error 即 exit 1（`:2197-2207`）。判据是**精确文件名子串匹配**（`:744-747` 只解 `%5B`/`%5D`/`%20`），写简写编号 `DESIGN-ARCH-223` **不匹配**；该规则只看 `.md`（`:744`），不查 HTML 孪生 |
| **R-9** | 中 | `entries.json` 新增顶层 `surfaceForms` **目前是死字段**：`services/entrypoints/registry.js:413-422` 只白名单读 5 个顶层键（`meta`/`kinds`/`statuses`/`modes`/`entries`），其余**静默忽略**——不报错但也不生效；必须同时加读取方。且 223 自己的终局落点是 `khy.terminal.json` 的 `capabilities`，先落 `entries.json` 属**过渡形态**，需在 `meta.notes` 写清清退路径 |
| **R-10** | 低-中 | **三栏方向无上位障碍**（`[DESIGN-ARCH-102]` 全文零命中三栏），但删除需**显式废弃登记**：`App.js:7647-7649` 自述「Per repo rule 'planned but unwired code with design backing must not be silently deleted', this is reported, not removed」 |

#### 2.7.3 一条源码矛盾（实施第 2 步前必须先裁决）

`replSession.js:893-895` 现行注释自称未移植的是 **4 项**（含 `/init` 与 `/pool import`）：

```
// available via KHY_FULL_TUI=0 for the not-yet-ported interactive handlers
// (e.g. /apikey, /init, /forgot, /pool import).
```

而 `appHostHelpers.js:212-225` 的注释声称 `cloud` / `app` / `docs` / `pool` / `publish` / `ai-owner` / `init` **全部已走 uiPrompt 桥**。
两处源码注释**直接矛盾**，§2.3 原稿只采信了后者、写「只剩 3 处缺口」。

补充实测：`App.js` 内 grep `pool` / `init` **零命中** ⇒ 二者在 `App.js` 无原生拦截，靠全局 `uiPrompt` 桥兜底，而兜底路径 `uiPrompt.js:283-298` 落的是**真 `inquirer.prompt`**。

⇒ **实施第 2 步前必须先裁决哪份注释是事实；若前者（`replSession.js:893-895`）为真，缺口表少了两项（应为 5 条而非 3 条），第 4 步的前置条件直接不成立。**

---

## 3 裁决：唯一形态（Target Model）

### 3.1 终局形态

```
终端端（2 个入口：cli / cli-node）
    │
    └── 唯一交互界面：Ink TUI
          ├── 外观配置：默认 / CC 风格（可切换，非独立界面）
          └── 布局：单栏全宽（窄屏） / PreviewLayout 宽屏分栏（≥122 列）

非界面出口：
    └── 一次性输出契约：khy -p（text / json / stream-json）——不加载 Ink
```

**用户视角的答案**：**khy 只有一种终端界面**（Ink TUI）。
脚本/管道用 `khy -p`（那是输出契约，不是另一种界面）。**没有「经典模式」这个选项了。**
⚠ 但**管道/CI 里不带 `-p` 的裸 `khy` 必须先定契约**（今天它落经典 REPL，见 §1 ① 与 §2.7 R-1），否则这句对脚本用户不成立。

### 3.2 三张对照表

**表 A — 界面 vs 非界面**

| 项 | 界面 | 非界面 |
|---|---|---|
| 定义 | 人与程序**来回交互** | 程序只**输出**结果 |
| 唯一实现 | Ink TUI | `printOutputFormat.js`（text/json/stream-json） |
| 加载 Ink | 是 | **否** |
| 入口 | `khy`（TTY） | `khy -p "…"` / `khy ai "…"`（非 TTY） |

**表 B — 保留 / 并入 / 删除**

| 原形态 | 处置 | 具体动作 |
|---|---|---|
| Ink TUI | **保留（唯一界面）** | 补齐缺口（条数待裁决，见 §2.7.3）；吸收 CC 的外观 |
| CC TUI | **并入** | 外观变可切换配置；`CcApp.js` 退役；预览桩清除 |
| 经典 REPL | **删除** | 补齐缺口 + 非 TTY 路径定契约后下线 `KHY_FULL_TUI=0`；保留崩溃时的**无界面错误输出** |
| 一次性 CLI | **保留（降格为契约）** | 明确它不是界面；补 TTY 下的一次性语义（Q1） |

**表 C — `KHY_FULL_TUI` 的门控去向**

| 现语义 | 终局 |
|---|---|
| `KHY_FULL_TUI=0` = 切经典 REPL | **删除该门控**（引用面 = 3 源文件 + 4 个 bundle，**不是**「5 文件 / 2 产物」，见 §2.4） |
| `KHY_FULL_TUI=0` 也用于日志降级（`bin/khy.js:1661`） | 改为「非 Ink 路径」判据（一次性 / 非 TTY），不再依赖该 env |
| `KHY_FULL_TUI` 出现在 `App.js` 的提示文案 | 随经典模式一起删除（连同 `App.js:3153`、`:3687` 两条 notice 与 `:3142` 的菜单项名） |

### 3.3 为什么是 Ink TUI 而不是别的

| 候选 | 判定 | 依据 |
|---|---|---|
| **Ink TUI** | **采纳** | 功能完整（89 个 ink-components）、已是默认、投入最大；那 ~1 s 是硬门槛但**只需付一次** |
| 经典 REPL | 不采纳 | 功能残缺（缺口条数待裁决，3 vs 4 条）、靠 inquirer 补交互、非 TTY 场景它也不适用 |
| CC TUI | 不采纳 | 预览桩（AI 回声、slash 不执行），**功能上不成立** |
| 裸 ANSI 重写 | 不采纳 | `perf/README.md` 已证伪方向；且要重写 8218 行，风险与收益不成比例 |

---

## 4 落地路线（五步，每步独立可交付）

> 顺序原则：**先让混乱可被看见 → 再补齐最后的缺口 → 最后删**。
> 删除是最后一步，且每步都有独立验收，**任何一步失败都可停在原地**。

### 第 1 步：把现状写准（纯文档，零行为变更）— 可立即执行

| 动作 | 落点 |
|---|---|
| 修 F1 | `core/entries/README.md:56-66` 的 9 端表 → 与 `entries.json` 对齐的 7 端 |
| 修 F2 | `entries.json:79` → `core/works/ship/npm/bin/khy.js` |
| 修 F5 | `[DESIGN-ARCH-110]:125-131` 补第三形态分支 |
| 修 F6 | `CLAUDE.md` §六 补「CC 当前为预览态（`ccMode.js:35-37` 恒 true）」 |
| 修 F7 | 标注 `App.js:3142`（菜单项名）、`:3153`、`:3687` **共 3 处**「暂需经典模式」分流（订正 C-15） |
| 标注 D4 | `[DESIGN-ARCH-079]` 三栏章节标注 NOT WIRED（引 `App.js:7636`） |
| 登记 F3 | `khy-standalone.cmd` 补进端矩阵 `entryFiles` |
| **本文落盘 + 两级索引登记** | **✅ 已完成（2026-11-22）**：`docs/03_DESIGN_设计/DESIGN-ARCH/00_INDEX_DESIGN-ARCH-总目录.md:237` 与 `docs/00_INDEX_文档索引.md:202` 均已收录本文。**不得新增第三种索引格式** |

**验证**：`node core/scripts/ci/check-repo-layout.js`；`npm run docs:verify`。

### 第 2 步：补齐缺口（唯一化的真实工作量，顺序已按实测重排）

按 §2.3 的缺口表逐个补，每补一个都在 TUI 内做一次真实验证：

| 顺序 | 缺口 | 落点 | 验收 |
|---|---|---|---|
| 1 | **先裁决源码矛盾** | `replSession.js:893-895` vs `appHostHelpers.js:212-225` | 缺口条数定案（3 条 or 5 条），缺口表据此重写 |
| 2 | G2（`/learn`） | `appHostHelpers.js:216-217` | 工作量**从「低」降到「接近零」**（订正 C-13）：判据是「适配器注册表为空」而注册表恒非空 ⇒ 该 case 恒不触发。**要么删掉这个 case，要么保留但加 `subCommand` 白名单**（否则一旦条件为真会把 `/learn progress`/`rank`/`roadmap`/`export` 一并拦掉） |
| 3 | G1（`/forgot`） | 新增 Ink 表单（复用 `bin/khy.js:1125` 逻辑） | 密保问题全流程在 TUI 内可走通。⚠ 只删 `appHostHelpers.js:210-211` 的 case **不移植** = 主动制造 TUI 闪退（见 §2.7 R-4） |
| 4 | G3（`/apikey` 高级） | `App.js:3152-3154` → `FormFlow` 多步表单 | 完整设置树在 TUI 内可达。⚠ 工作量被低估（C-10）；真调 inquirer 的地方在 `handlers/gatewayConfigEditor.js:197`（**不在 App.js**），其 `when`/`filter` 类动态问题会触发 `uiPrompt.js:293` 整体回退到真 inquirer（R-5） |

**判据（订正 C-11：原单断言不充分，会给出假绿灯）**：必须三条同时成立 ——
① `tuiUnsupportedReason()` 恒返回 `null`；
② `KHY_FULL_TUI` 在 `src/` 下 **0 命中**（并注明 bundle 口径：磁盘另有 4 份 bundle 命中，均为构建产物）；
③ TUI 可达的 slash handler 内**裸 `inquirer.prompt` 0 命中**。

> 为什么①不充分：只删 `appHostHelpers.js:210-211` 一个 case 就能让单测通过，但 `/forgot` 会撞闪退、`/apikey` 高级项仍被劝退经典（见 R-4 / R-5）。

### 第 3 步：CC 并入 Ink TUI（外观配置化）

1. **先接线再拆**：CC 已真接线的**不是 4 项而是 5 项**（订正 C-4）——`/copy`、Ctrl+E、Ctrl+R、鼠标选择/复制，**外加手机联动命令桥**（`CcApp.js:898-928` 真 `require('../router')` 并 `route()`，输出落 notice；桥失败时 `:909` 明确说未执行）。这 5 项**先**在 Legacy 落地，否则用户会先丢能力。
2. **主题层提取**：`ccTheme.js` 的 token 抽成 Legacy 可注入的 visual token；
   `CcPromptInput` / `CcStatusLine` / 消息样式改为 Legacy 组件的 props 变体。
3. **非外观组件归位**：`CcViewStack`（命令面板）、`CcPhoneLinkPanel`（手机联动）并入 Legacy 或加等价物
   （**Q4** 裁决）。
4. **删根组件**：`CcApp.js` 退役；`app.js:107-110` 的门控改为切换 props 而非切换组件。
5. **清除预览措辞**：删 `isCcPreview()` 的恒真与各处「预览模式：未执行」。

**门禁**：`tui/AGENTS.md` §0.1 零破坏原则（Legacy 逐字节不变）+ `npm run check:tui-gates`。

### 第 4 步：下线经典 REPL

1. 删 `KHY_FULL_TUI=0` 分支（**3 个源文件 + 4 个 bundle**，订正 C-14）。⚠ bundle **本机重建不出来**，必须列为**发布期动作**（`core/works/ship/build/esbuild-modules.js --module khy --prod` 是真源，其正常栖息地是 `.github/workflows/dual-channel-release.yml:97`），见 §2.7 R-2。
2. `replSession.js:1041-1043` 的降级提示改为**无界面错误输出**（说明原因 + 退出码 + 建议 `khy -p`）。
3. 清 `App.js` 的「暂需经典模式」文案：**共 3 处**（订正 C-15）——`:3142`（菜单项名）、`:3153`、`:3687` 两条 notice。
4. **保留**：TUI 自愈阶梯的重试逻辑（`replSession.js:963-1032`）不动。

**风险对冲**：删除前先确认缺口已补齐且三条判据同时成立（见第 2 步判据）；
且必须先给管道/CI 的非 TTY 路径定契约（§2.7 R-1），**否则停在第 2 步**，不进入第 4 步。

### 第 5 步：性能与契约收口

- 一次性路径**不得**因任何原因加载 Ink（现状已满足，加回归测试锁死）。
- `khy ai "问题"` 在 TTY 下的一次性语义（**Q1** 裁决后实施）。
- 形态词表入库（**Q3**：随 `[DESIGN-ARCH-221]` 同批，终局落 `khy.terminal.json` 的 `capabilities`）。

---

## 5 验收判据（做完的定义）

| # | 判据 | 怎么验 |
|---|---|---|
| A1 | 文档口径一致：无任何**端表格**说「有 9 个端」 | `grep -rn "desktop-legacy" core/entries/ docs/03_DESIGN_设计/DESIGN-ARCH/` **限定在端表格/端清单语境**归零。**判据已于 2026-11-22 收窄并留痕**：`entries.json:104` 的 statusNote 与 `core/entries/README.md:66-69` 是**已退役端的历史记录**，删掉会丢失「这两端曾存在并已退役」的信息，故刻意保留；因此全文 grep 归零不可达、也不应作为判据（`core/entries/README.md:66-69` 已把这条裁决写进端矩阵说明） |
| A2 | **只剩一种界面** | `KHY_FULL_TUI` 在源码中 0 命中；`replSession.js` 无经典 REPL 分支。⚠ 判据须注明 **bundle 口径**：磁盘另有 4 份 bundle 各 6 处命中（构建产物，且被 `.gitignore` 吞掉、默认 grep 搜不到），见 §2.4 |
| A3 | 无 TUI 无法提供的交互 | **三条复合判据**（订正 C-11）：① `tuiUnsupportedReason()` 恒 `null`；② `KHY_FULL_TUI` 在 `src/` 下 0 命中（含 bundle 口径说明）；③ TUI 可达 slash handler 内裸 `inquirer.prompt` 0 命中。**单断言①会给假绿灯** |
| A4 | CC 不再是第二根组件 | `ink-components/` 下**无第二个根组件**；CC 侧代码量 < 1000 行。⚠ 原基数写「现 37 文件 / ~7640 行」是**错的**（订正 C-12）：按原口径实为 **35 文件 / 7459 行**；宽口径约 **42 文件 / 8300 行** |
| A5 | 一次性路径不加载 Ink | 回归测试：`-p` 与一次性路径下 `inkRuntime.loadInk` 未被调用 |
| A6 | 无残留分流文案 | ⚠ `grep -rn "经典模式" core/runtime/node/backend/src/` 归零**会误伤**（订正 C-16）：字面执行会把与唯一化无关的**中性注释**一起删。已知至少 9 处：`replSession.js:339`/`:925`、`startupBeats.js:7`、`handlers/ide.js:17`、`handlers/learn.js:22`、`handlers/plugin-dev.js:17`、`routerDispatchSlash.js:413`、`tuiCommandReports.js:12`、`nlConfigResolver.js:553`、`progressiveProgress.js:54`。⇒ 应改为**精确点名**只删 `App.js:3142`/`:3153`/`:3687` 三处用户可见分流 |
| A7 | 死门控清零 | `KHY_THREE_COLUMN` 退役或接线，文档同步。⚠ 删除需**显式废弃登记**（`App.js:7647-7649` 自述「planned but unwired code with design backing must not be silently deleted, this is reported, not removed」），见 §2.7 R-10 |
| A8 | Legacy 零破坏 | `npm run check:tui-gates` 全绿 + Legacy 路径逐字节回归 |
| A9 | 索引登记完整 | `node core/scripts/ci/check-repo-layout.js`（`docs-index-complete`）绿。⚠ 该判据是 **0 基线棘轮、无 warning 容忍**（基线 `repo-layout-baseline.json:22` = 0，超出即 error 即 exit 1），且判据是**精确文件名子串匹配**，只解 `%5B`/`%5D`/`%20`——写简写编号 `DESIGN-ARCH-223` **不匹配**；该规则只扫 `.md`，不查 HTML 孪生，见 §2.7 R-8 |

---

## 6 待人裁决项（AI 不得自行决定）

按 CLAUDE.md B7 的精神——**对外可见的判断归人，机械执行归 AI**：

| # | 问题 | 备选 | 状态 / 本文倾向 |
|---|---|---|---|
| **Q1** | TTY 下 `khy ai "问题"` 该一次性退出还是进会话？ | (a) 一次性退出（与 `-p` 同契约） (b) 保持现状进会话 | ✅ **已获人裁决，取 (a)**。倾向同原稿：否则「一次性」名不副实 |
| **Q2** | `KHY_THREE_COLUMN` 退役还是接线？ | (a) 退役 (b) 接线三栏 | ✅ **已获人裁决，取 (a)**：`PreviewLayout` 已是活的宽屏分栏。删除需按 `App.js:7647-7649` 的规矩**显式废弃登记**（§2.7 R-10） |
| **Q3** | 形态词表落 `entries.json`（过渡）还是直接落 `khy.terminal.json`（终局）？ | (a) 直接落终局 (b) 过渡先落 entries | ⏳ **未裁**。原倾向 (b)：221 的 7 份清单实测 0 份落地，直接落终局会等很久。另注意 `entries.json` 新增顶层键**当前是死字段**（§2.7 R-9） |
| **Q4** | `CcViewStack`（命令面板）/ `CcPhoneLinkPanel`（手机联动）归 Legacy 还是留 CC 专属？ | (a) 全部归 Legacy (b) 按功能分别裁决 | ⏳ **未裁（人待确认）**。**AI 建议（2026-11-22）**：① `CcViewStack`（命令面板）**留 CC 专属、提为独立可复用组件**——Legacy 无对应物，并入等于给 `App.js`（现 8202 行、已超 `arch-debt-baseline.json` 的 R2b 基线）新增功能，直接撞「存量巨石只许减不许增」；而 `tui/AGENTS.md §0.1` 明写「新增文件优先于修改现有文件」。② `CcPhoneLinkPanel`（手机联动）**拆两半：命令桥提为共享叶子，面板留 CC 专属**——`ccPhoneLinkCommand.js` + `ccPhoneLinkSource.js` 是真能力（`CcApp.js:898-928` 真走 `require('../router')` 并 `route()`），删 `CcApp` 时会一并消失，这是唯一化**唯一会丢失能力**的点，必须提成不依赖 `CcApp` 的叶子；面板本身是 CC 视觉，随皮肤走。③ 无论怎么裁，`CcApp.js` 退役时这两个能力都不许静默消失（`R-7` 的同轮处置清单） |

**另需人确认**：Q1 属用户可见行为变更，按 `[DESIGN-PROCESS-001] §2.2` 超出维护者自决粒度。
**本轮新增待裁**：非 TTY 管道/CI 路径的契约（§2.7 R-1）、缺口条数 3 vs 5 的源码矛盾（§2.7.3）、bundle 重建的归属（§2.7 R-2）。

### 6.4 Q3 / Q4 决策简报（2026-11-23 备料，不代裁）

> §9 落地后这两问的筹码变了，故补一份最新材料供人快速决断。**结论仍待人裁。**

**Q3 —— 形态词表落点。** 关键新事实：`entries.json` 的新增顶层键至今仍是**死字段**
（`services/entrypoints/registry.js:413-422` 只白名单读 5 个顶层键，其余静默忽略，§2.7 R-9），
且 `[DESIGN-ARCH-221]` 规划的 7 份 `khy.terminal.json` 实测 **0 份落地**（§2.6 F4）。
⇒ 两条路都不是「写了就生效」：(a) 直接落终局要先有读取方，(b) 落 entries.json 也要先加白名单。
**建议**：先修 R-9 的读取方（否则落哪都是死字段），再按 (b) 过渡——理由是 (a) 会让
「已声明的形态」与「已实现的形态」长期脱节，而 (b) 至少有个能被读到的中间态。

**Q4 —— CcViewStack / CcPhoneLinkPanel 归属。** 关键新事实：§9 已把过程披露的共享叶子
（`processDisclosure.js` / `processLedgerNotice.js`）落地，证明「抽共享叶子 + 外观留 CC」
这条路在本仓是走得通的，且没有撞 R2b（新文件，不碰 `App.js`）。
⇒ 原 AI 建议（留 CC 专属 / 命令桥提为共享叶子）**筹码更强了**，且多了一条可复制先例。
**仍待确认的一点**：`CcPhoneLinkPanel` 的命令桥（`ccPhoneLinkCommand.js`）是唯一化**唯一
会丢失的能力**（§2.7 R-7），建议无论怎么裁都先把它提成不依赖 `CcApp` 的叶子——
这一步与 Q4 的裁决无关，可以**先行**。

### 6.1 本轮已裁决并落地（2026-11-22，人授权「按 AI 建议执行」）

| # | 问题 | 裁决 | 理由 |
|---|---|---|---|
| **N1** | 非 TTY 且无 prompt 时裸 `khy` 的契约（§2.7 R-1，删经典 REPL 的头号前置） | **(a) 降为一次性输出** | 非 TTY 且无 `options.prompt` 时读完整 stdin 当 prompt，走与 one-shot 同一契约输出后退出；stdin 为空则 stderr 明确报错 + 非零退出码，**绝不再建 readline REPL**。另两个选项一个要新造批处理功能（无人要求），一个是把第二界面留着（与本方案目标相反）。**经典 REPL 代码此步不删**（第 4 步才删），只是让非 TTY 不再落到它 |

**N1 落地状态（2026-11-22，已实现并通过对抗验证）**：
`replSession.js` 新增模块级辅路（`readStdinFully` / `decideNonTtyStdinContract` / `resolveNonTtyStdinTimeoutMs` / `resolveNonTtyStdinMaxBytes` / `buildNonTtyStdinErrorMessage` / `exitWithStderrMessage`）与 `startRepl` 内一段接线块，插在 `readline.createInterface` **之前**——非 TTY 场景下 readline 永不被创建（全文件仍只有一处）。读到的 stdin 经**重绑 `options` 参数**落进下方一字未改的 `if (options.oneShot && options.prompt)` 分支，复用同一 renderer 与同一条 `return` 退出路径，零复制输出逻辑。
两道防护：30s 停滞超时（`KHY_NON_TTY_STDIN_TIMEOUT_MS`，0=禁用，有进展就续期）**与** 1 MiB 字节上限（`KHY_NON_TTY_STDIN_MAX_BYTES`）——后者专防 `yes | khy ai` / `tail -f x | khy ai` 这类永不结束的上游（只有超时会一直续期、既不超时也不退出）。超限/超时都按同一条「stderr 报错 + 退出码 1」路径收尾，且**停止消费流**。
「非 TTY」口径取 stdout 与 stdin **两端都非 TTY**（与 `bin/khy.js:1117 isInteractiveTerminal()` 同口径），故 `khy ai > log` 这类真人在终端打字、只重定向输出的场景仍落经典 REPL。
测试：`core/runtime/node/backend/tests/nonTtyStdinContract.test.js`（node:test，31 例全绿）+ 存量 `oneShotPathsNoInk.test.js`（14 例）未回归。
门禁：`check-tui-gates` 227/242 exit 0；`check-repo-layout` 的 `docs-index-complete` 仍 0、`functional-unit` 277 < 基线 290、`entry-buffer` 2431 < 基线 2470。

**已知遗留（本轮未修，如实记账）**：经新 stdin 通路进来的 **AI 失败**请求退出码是 0（one-shot 分支 `:1468-1472` 只 `printError` + `return`，而 `khy ai` 无参入口 `bin/khy.js:1905` 之后没有 `process.exit`），而同价的 `khy -p` 在 `result.errorType` 时 exit 2。这是 one-shot 分支的存量不对称，被本契约新暴露出来——管道/CI 里靠退出码判成败的脚本会误判成功。修它要动 `bin/khy.js:1894/:1859/:1905` 三处 `process.exit(0)`，属对外可见语义变更，**留待人裁**。

### 6.2 源码矛盾已裁决：缺口不是 3 条也不是 5 条，是 **5 族**（2026-11-22）

`replSession.js:893-895` 与 `appHostHelpers.js:212-225` 两份注释的矛盾，经逐行走码 + 双反对者复核定论：

| 命令 | `replSession.js:893-895` 说 | 实测 | 依据 |
|---|---|---|---|
| `/init` | 未移植 | **已移植** | `handlers/init.js:591-592` 取 `promptCompat`，8 处提问全走桥，type 全在 `uiPrompt.js:69 SUPPORTED_TYPES` 内、零 when/filter/transformer |
| `/pool import` | 未移植 | **已移植**（默认 Ink TUI） | `handlers/pool.js:138-146` 唯一交互走 `promptCompat`；`poolImporter.js:725-751` 本身零交互 |
| `/apikey` | 未移植 | **已移植** | `App.js:3116-3258` 原生 `askForm` 拦截 |
| `/forgot` | 未移植 | **确未移植** | `routerDispatchTail.js:1381/1395/1410/1444/1460` 5 处裸 `inquirer.prompt`，被 `appHostHelpers.js:210-211` 的文字标签挡在 `route()` 外 |
| `/learn` | （`appHostHelpers` 说缺） | **不是 inquirer 缺口** | `learn.js` 全文零 `inquirer.prompt`，交互走 `ui.list → uiFacade → uiAdapter`；真实问题是 `console.log` 直写 stdout 违反 `tui/AGENTS.md §0.9.7` 单写者原则 |

⇒ `replSession.js:893-895` 那条注释**整体陈旧**，是这场矛盾的源头，应同批订正（低风险文档修正，未做）。

**同时新发现 4 族真缺口**（`tuiUnsupportedReason()` 一条都没列）：

| 族 | 裸 `inquirer.prompt` 位置 | 为什么桥不了 |
|---|---|---|
| `/cloud login` | `router.js:2038` | 根本没桥；`App.js` 拦截清单与 `tuiCommandReports.js:448-477` 均不含 cloud |
| `/cloud register` | `router.js:2072` | 同上 |
| `/onboarding trust` | `trustGate.js:192` | 薄壳 `handlers/onboarding.js:274-276` 把**真 inquirer 实例注入**进去，而 `trustGate.js:129-130` 的契约是「传了就尊重」 |
| `/onboarding full` | `onboarding.js:403/460/500/527` | 无桥、无 `App.js` 拦截、**无任何 TTY 守卫** |

**顺带推翻本文此前的 4 条论断**：① `appHostHelpers.js:212-215` 说 cloud/ai-owner/init 都走桥——`/cloud login|register` 是裸 `require('inquirer')` 没桥，`ai-owner` **全仓不存在**；② `/learn` 不是 inquirer 缺口（见上表）；③ R-5 称 `gatewayConfigEditor.js:197` 是真调 inquirer 处——那处只用于 `:782` 的 `new inquirer.Separator()`，全文零 `inquirer.prompt`；④ `uiPrompt.js:296-297` 的兜底路径**今天不可达**（src/cli 所有问题 type 都在 SUPPORTED_TYPES 内、零 when/filter/transformer），但它是**静默地雷**——将来任何人加一个 `when:` 就会在 TUI 下无声掀翻 Ink。

**工作量结论（比原方案估的小）**：5 族合计只有 12 个调用点，问题类型全是 input/password/list、无 when/filter/transformer ⇒ **接线到 `promptCompat` / `promptWithReplGuard` 即可原生渲染，不需要重写表单组件**。G3「/apikey 高级项」也已被 `App.js:3152-3155` 的文字劝退兜住。

**两个必须先补守卫的**：`/onboarding full` 与 `/forgot` **完全没有任何 TTY 守卫**，管道/CI 下会踩仓里记录过的 r199——inquirer 在非 TTY 下**无声挂起**（实测 rc=124 超时无输出）。补守卫先于谈交互形态。

**A3 判据必须改**：不能只测 `tuiUnsupportedReason()` 返回值（删一个 case 就能骗过），得加一条「TUI 可达 slash handler 内裸 `inquirer.prompt` 0 命中」的机械扫描；`uiPrompt.js:296-297` 的静默兜底也应加「TUI 存活期内落到真 inquirer 即告警」的探针。

### 6.3 本轮三项仲裁的裁决记录（2026-11-22，人授权「有你替代我仲裁」）

| # | 问题 | 裁决 | 落地 |
|---|---|---|---|
| **A-1** | 退出码不对称（经新 stdin 通路进来的 AI 失败请求 rc=0，同价 `khy -p` 是 exit 2） | **修**。一次性路径的失败必须让退出码说话 | `replSession.js` one-shot 失败分支设 `process.exitCode = 2`；`bin/khy.js:1862`/`:1897` 两处 `process.exit(0)` → `process.exit(process.exitCode \|\| 0)`。**只设 exitCode 不在此处 exit**，由调用方决定何时退，使三条一次性路（`khy ai "x"` / `khy ai run <m> "x"` / stdin 契约）一致 |
| **A-2** | `replSession.js:893-895` 陈旧注释 | **改对**。它是那场矛盾的源头，不改则每轮都要重裁 | 已改写：不再维护「未移植清单」，改为记录订正结论 + 指向本文 §6.2；并把经典 REPL 的定位从「功能面」改为「降级目标」 |
| **A-3** | `/init` 三个互相矛盾的定义 | **以实现为准**：`handlers/init.js` 的 khy OS 初始化向导是真源，另两处描述是错的 | ① `commandSchema.js:1498` desc 改为描述真实行为（DB/端口/.env/种子/khy.md/AI 网关，并注明无 issue 时需 `--force`）；② `skills/built-in/init-project/manifest.json` 的 `trigger` 由 `/init` 改为 `/init-project`（aliases 保留 `/scaffold`）——**路由已确认**：裸 `/init` 在 `router.js:1243` 就被 auto-registry 接走，`findSkillByTrigger` 在 `:3188`（switch 内）永不可达，故该 trigger 是**不可达的假声明**，改它不改变任何可达调用 |

**A-1 的测试锁死**：`tests/oneShotPathsNoInk.test.js` 新增 2 条退出码契约断言，并**补了一个此前漏掉的区域**——`khy ai run <model> "问题"`（startRepl oneShot 早退）本不在区域表里，正是第二处硬写 `process.exit(0)` 的地方。区域表漏一个出口，不变量就有一个缺口。

---

## 7 与既有设计的关系（防冲突）

| 既有设计 | 关系 |
|---|---|
| `[DESIGN-ARCH-117]` 多端入口矩阵 | 本文只管形态，不重开端清单；F1/F2/F3 是同批小改 |
| `[DESIGN-ARCH-221]` 终端清单与能力词表 | Q3 的落点即 221 的能力词表，**不得各写一份** |
| `[DESIGN-ARCH-219/220/222]` 一核心+多终端 | 本文是它的**终端侧界面唯一化**子集，与「多端编排」正交 |
| `[DESIGN-ARCH-122]` TUI 设计族总纲 / `[DESIGN-ARCH-102]` 统一规则手册 | 上位约束，冲突以其为准 |
| `[DESIGN-ARCH-110]` TUI-CLASSIC-SYNC | F5 的修补对象；其三层同步模型在**删除经典 REPL 后自然失效**，只剩共享层需维护。**§9 已按其第 1 层清单补入新共享叶子**（`processDisclosure.js` / `processLedgerNotice.js`），并补记了 `KHY_INK_TUI_ACTIVE` 让位机制——三层模型原本没覆盖它 |
| `[DESIGN-ARCH-224]` 实体卡片与渐进式披露输出系统 | §9 密度策略的房格真源（默认精简 + 可展开） |
| `[DESIGN-ARCH-225]` 桌面端过程显示与终端的区别和联系 | §9 的跨端口径纪律来源（`phase` 同源同值、不得把终端折叠账本推进 `ai.turn`）；其 **C5** 需按 §9.6 D-4 复审 |
| `[DESIGN-ARCH-079]` TUI 界面设计规范 | F7 / A7 的标注对象 |
| `[DESIGN-ARCH-081]` CC 复刻实施计划 | 第 3 步需回写其 scope（CC 从独立复刻改为视觉配置） |
| `tui/AGENTS.md` | 零破坏红线，第 3/4 步的硬约束 |

---

## 8 本稿未做的事（如实声明）

> 口径：**只覆盖 §1–§6 主体**。§9 子方案已落地生产代码，其自身的「未做」清单见 §9.7。

- **§1–§6 未改动任何生产代码**（只新增本文件 + 索引登记 + HTML 孪生件）。
- **未跑** `khy doctor`、未做真机 TUI 视觉走查、未实跑 G1–G3 的移植。
- 第 2–5 步的**文件落点与行号**未逐条实测（本文只对 §2 的事实基线逐条实测），
  动手前需按「先 Grep 符号定位 → 再 Read」重测。
- **对抗式复核已跑完**（2026-11-22 第二轮，44 条声明 / 29 确认 / 10 部分确认 / 5 推翻），
  结论与订正清单见 §2.7；本轮**只订正文档，未改任何源码**。
- **Q1–Q4 中只有 Q1（一次性退出）与 Q2（三栏退役）已获人裁决；Q3（形态词表落点）与 Q4（命令面板/手机联动归属）未裁**。
  第 3 步的 Q4 相关动作、第 5 步的词表入库不应在裁决前动手；第 1 步（纯文档）与第 2 步（补缺口）**不受裁决阻塞**。

---

## 9 信息密度对齐子方案（2026-11-23 落地中）

> **本节补的是本文原有的一个盲区**：§2.3 的缺口清单只覆盖**交互命令**（哪些 slash 命令
> 经典有、TUI 没有），**完全没有覆盖信息密度**——即「经典模式把每个中间事件打一行，
> Ink TUI 把它们压成一行」。用户 2026-11-23 的原始诉求正是后者。
>
> 落地状态：**第 1、2、3 阶段已全部提交**（`c92cbc1b` 叶子 / `8f52be06` 接线 /
> `aae53f9f` 右栏渲染 / `5407a5dc` 两条喂数据接线收口），第 4 阶段被 Q3/Q4 阻塞。
> **未改动经典 REPL 任何一行。**

### 9.1 事实基线：三套渲染层订阅的是同一份事件源

`cli/aiChatCore.js:412 chat(userMessage, opts)` 的回调契约
（`onChunk` / `onStatus` / `onControlRequest` / `onFallback` / `onWait`）是**唯一事件源**。
差距纯粹在渲染策略：

| 层 | 订阅点 | 渲染策略 |
|---|---|---|
| 经典 REPL | `replSession.js:10804 onStatus` | 每个事件打一独立 transcript 行（`cli/steps.js:187 printStepLine`）+ 就地覆写进度行（`:11137`） |
| 默认 Ink TUI | `tui/hooks/useQueryBridge.js:2306 onStatus` | **所有事件压成 spinner 的一行 detail**；且 `onStatus` **没有 `'init'` 分支** ⇒ 仪式链事件落不到转录区 |
| CC 模式 | **无订阅** | `CcApp.js:555 busyText` 是静态串 |

⇒ **信息层已经是同一份，本子方案不做「统一信息层」，只做「统一渲染策略」。**

**关键机制（为什么不能靠打开开关把经典的信息搬过来）**：`cli/steps.js:83-85 _isInkTuiActive()`
读 `KHY_INK_TUI_ACTIVE`（置点 `tui/app.js:136`、删点 `:462`），让经典渲染器**主动不渲染**；
同一 flag 还 gate 掉 `hookSystem.js:71` 的 `[Hooks] Loaded` 与 `bootstrap/prefetch.js:247`
的 residency 出口。⇒ 经典侧不是「渲染了但 TUI 看不到」，而是**主动不渲染**；
搬信息必须**在 TUI 侧新写渲染**，打开经典 gate 会双写。

### 9.2 已落地的三个文件与一处接线

| 提交 | 文件 | 职责 |
|---|---|---|
| `c92cbc1b` | `src/cli/processDisclosure.js`（新增，299 行） | 纯叶子：三档分类 + 爆发合并 + 摘要/展开行的唯一真源。零 IO、永不抛 |
| `c92cbc1b` | `tests/cli/tui/processDisclosure.test.js`（新增，14 例） | 事件串逐条抄自 `aiChatCore.js` 生产点；与经典词表对拍 |
| `8f52be06` | `src/cli/tui/processLedgerNotice.js`（新增） | 桥：账本 → `role:'notice'` 消息对象 / `noticeInbox` 扁平一行。**不自己画屏**（`tui/AGENTS.md` §0.9.7 单写者） |
| `8f52be06` | `tests/tui/processLedgerLive.test.js`（新增，3 例） | 真 App 子进程渲染守卫（抄 `busyRenderSpinTdz.test.js:53-178` 的 spawn 先例） |
| `8f52be06` | `src/cli/tui/hooks/useQueryBridge.js`（+36 行 / 6 处） | 接线：require 块、per-turn ref、回合头重置、`onStatus` 折叠分支、`setMessages` 同行替换、一行 `_plNotice` |

**折叠出口复用既有原语，不新造**：`tui/transcriptLines.js:629-645` 的 `case 'notice'` 已认
`{gateway:true, content, detail}` 形状（`ctx.showAll` 假时只画 `· <summary>  (+N 行)`），
展开走既有 `Ctrl+O` 视图 + `Ctrl+E`。⇒ **零新快捷键、零新 `KHY_*` env 门控**
（`check-tui-gates` 232/242 不变）。

### 9.3 三档规则（`processEventTier`）

| 档 | 判据 | 去向 |
|---|---|---|
| `key` | 失败信号（`isFailureSignalStatus`）、耗时心跳（`isDynamicProgressStatus`）、纯指标行（`isFailureMetricOnlyStatus`） | 默认视图，**走既有渲染路径，不动** |
| `detail` | `init` / `request` 且文本匹配仪式链前缀（`步骤 \d/5` / `任务自检` / `意图保护` / `代码库预取` / `轻量任务优化`），或 `phase === 'intent_assurance_debug'` | 折叠区，默认只贡献 `foldSummary` 一个计数 |
| （合并） | 同 reason+phase+归一化文本 30s 窗内重复 | 并进上一条记录的 `count`，展开行带 `×N` |

**判据刻意收窄**：只有仪式链叙述折叠；失败信号、耗时心跳、通道切换一律留 `key` 档
⇒ 折叠永不可能遮住问题。

### 9.4 复用的经典侧真源（不新造一本账）

| 规则 | 真源 |
|---|---|
| 归一化键 / 理由中文词表 / 记录上限 | `cli/repl/foldedErrorHelpers.js` |
| 失败信号 / 指标噪声 / 低价值网关 / 动态进度判据 | `cli/repl/statusLabels.js` |
| 明细行格式 `[HH:MM:SS] [phase] [reason] text ×N`、30s 合并窗、280 字截断 | `cli/repl/errorReporting.js:69-113` |
| 阶段文案 | `cli/renderTheme.js` `PHASE_LABELS`（未新增 phase code，与桌面 `ai.turn` 同源） |

**刻意不移植**：经典侧的启动静默窗（`replSession.js _statusStartSilentMs`）与 exact-dedup 窗。
那两个是**抑制渲染**的装置，而本账本「不渲染」是构造前提，移植只会给每条记录打一个
无意义标签（实测：账本按回合创建，仪式事件必然全落在头 2 秒内，标签会 100% 误标）。
已在源码注释记账。

### 9.5 明确不做（及原因）

| 不做 | 原因 |
|---|---|
| 接 `hudRenderer.js` / `contextPanelDetail.js` / `statusPanelExtras.js` / `envInfoLines.js` / `themePanelLines.js` 这五个零 Ink 消费者的纯叶子 | 它们服务经典的 `/hud`、`/context` 文本面板；Ink 侧对应物 `RightPanel.js` 只被 `ThreeColumnLayout.js` 引用，而 `KHY_THREE_COLUMN` 是 **NOT WIRED 死门控**（§2.2 实测）⇒ 接它们等于给死门控供电，属另一项工程 |
| 1:1 照搬经典每一行 | 人 2026-11-23 选定**渐进式披露**：默认只显示关键阶段，中间事件收进折叠区 |
| 往 `App.js` 加功能 | R2b 存量巨石只许减不许增；且 2026-11-23 实测该文件正被另一进程并发编辑 |
| 新增 env 门控 / 快捷键 | `check-tui-gates` MAX_GATES=242 只降不升；`Ctrl+O`/`Ctrl+E` 是既有肌肉记忆 |

### 9.6 已知代价与新增待裁项

**已知代价（人 2026-11-23 已确认）**：`onStatus` 折叠分支的 `return` 让 spinner
**不再闪现** ritual 明细（`步骤 3/5: RAG 检索 — …` 今天能看到一瞬），改为回合结束一条
折叠块 + `Ctrl+O`/`Ctrl+E` 展开。这是渐进式披露的必然代价，也是本子方案**唯一让用户
「少看到东西」的地方**。

**新增待裁项**（AI 不得自行决定）：

| # | 事项 | 状态 |
|---|---|---|
| **D-1** | 上述可见性搬迁是否可接受 | ✅ 人 2026-11-23 已确认 |
| **D-2** | 第 3 阶段（右栏折叠条）需往 `App.js` 的 `_sidebarProps` 加 **1 行**，使 R2b 从已红的位置再 +1 | ✅ 人 2026-11-23 授权「你帮我做」，已加（`5407a5dc`，实际 +4 行含注释）。R2b 基线本就已红且相对 HEAD 陈旧（§2.7 R-6），此行是在已红位置上加，不是新破线 |
| **D-3** | 工程版本递增（用户可见的行为变更，按 B7） | ✅ 人 2026-11-23 裁定 **MINOR**，批准人 `qiqiaoban`：1.2.2 → **1.3.0**（`5a5a6216`）。顺带修掉版本批准闸一直读不到本次消息的钩子 bug（`b8c5f945`） |
| **D-4** | 225 的 C5「终端 CC 模式过程显示为零」在默认 Ink TUI 补上折叠披露后是否撤销 | ✅ 已裁定（2026-11-23）：**改写为三档口径，不删除**。桌面端全量实时 / 终端默认 Ink TUI 折叠披露 / CC 模式仍为零。原判断对 CC 模式依然为真，且「全量实时 vs 折叠披露」正是两端最实质的差别，删掉会丢掉这个区分。已在 225 C5 落实 |
| **D-5** | 本文 Q3 / Q4（阻塞第 4 阶段的 CC 接线） | ⏳ 未裁 |

### 9.7 本子方案未做的（如实声明）

1. **未接 CC 模式**。`CcApp.js` 仍零过程显示——它三重阻塞：225 §7 **Q3**（CC 过程显示算不算
   本期）+ 本文 **Q4** + CC 未真接 `ai().chat`（`isCcPreview()` 恒 true）。且 `CcApp.js`
   本地 `check:arch-debt:changed` 会报 error（>800 行且非 exempt）。⇒ 第 4 阶段缺一不动。
2. **右栏折叠条（第 3 阶段）已落地**（`aae53f9f` 渲染侧 + `5407a5dc` 两条接线收口）。
   入库方式需要记录在案：那两条接线所在文件的工作区里压着另一条工作线未提交的
   T-048（约 742 行 / 49 行），为不裹进别人在飞的工作，用「从 HEAD blob 精确重建 +
   `hash-object -w --no-filters` + `update-index --cacheinfo`」只暂存自己那 7 行，
   工作区文件一个字节都没写。`--no-filters` 是必须的——`.gitattributes` 把 `App.js`
   标为 `text:auto`，plain `hash-object -w` 会静默把 CRLF 归一成 LF，暂存 diff 立刻
   变成 8221/8217 的整文件重写（实测踩到，已加字节级自校验）。
3. **未跑干净 HEAD 基线**。判责 3 个 jest 败套件（`ccOverlayFit` / `inkRenderSmoke` /
   `helpMenuSize`，共 14 测试）时，证据是「失败断言经 `bridgeToolFrame → ToolLines.js`
   直接渲染、完全绕过 `onStatus`」+「我的 diff 6 个 hunk 无一碰工具渲染」+「它们覆盖的
   `ProcessGroup.js`/`Transcript.js`/`TaskListPanel.js`/`cardClick.js` 在我动手前就已被
   并发编辑方改脏」——**但不是铁证**，因为另一进程仍在改同一棵树，无法取基线。
4. **未真机肉眼走查**。最强替代是 `processLedgerLive.test.js`：子进程挂真 `App`、经真 stdin
   提交、桩驱动 5 条真实 ritual `onStatus`。比肉眼严，不等同。
5. **观测到并修掉一次偶发**：live 测试的 `(+N 行)` 后缀断言原为一次性采样，并行跑多个
   重负载文件时偶发失配；改为与 `collapsed`/`expanded` 同构的轮询后，单独跑 4/4 绿、
   5 文件批次连跑 4 轮每轮 99/99 全绿（`c4cddfb7`）。
6. **`_menuHoverOn` 崩溃修复仍未入库**。它已在工作区生效（启动器从 `src/` 加载），但与
   T-048 决策行悬停特性是同一份代码拆不开，而并发编辑方的 `App.js` 批次（自我开工时
   +377/−37 涨到 +674/−68）至今未提交——该工作线自 `1488c10d` 后无新提交，TUI 目录
   已 90 分钟无修改。人 2026-11-23 选择「先只提交我的新文件」。
7. **未新建 CC 外观变体组件**（第 4 阶段剩余件）。刻意不做：它会是一个零引用组件，而
   本文 §2.7 **R-7** 已把「5 个零引用 Cc 组件」定为可直接删的死重（约 1400 行）。
   在 Q3/Q4 裁完、`CcApp.js` 真接 `ai().chat` 之前新建它，是往已知债务类别里添账。
   共享叶子（`processDisclosure.js` / `processLedgerNotice.js`）已在第 1、2 阶段落地，
   接缝本身是通的；届时接线是机械工作。

---

*2026-11-22 · 第一轮事实基线来自读盘实测（路径 + 行号见 §2）· 第二轮对抗式复核订正见 §2.7（C-1~C-17 / R-1~R-10 / 一条源码矛盾）· 状态：设计稿待评审*
