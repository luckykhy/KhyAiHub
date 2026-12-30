# 阶段 3 报告 — 输入框与菜单协同

> 范围：菜单开着时输入行长什么样、按什么键会发生什么。**不改命令实现本身**。
> 涉及：`ink-components/PromptFrame.js`、`ink-components/App.js`、`ink-components/PreviewLayout.js`、
> `ink-components/appKeyHandler.js`、`cli/tui/app.js`。

## 1. 输入行：菜单开着时退成一行安静的输入

用户截图里的病灶是菜单左下角那串 `>/_` 残影 —— 菜单正在占屏，输入行不该再跟它抢视线。

菜单开着（`menuOpen`）时：

| | 平时 | 菜单开着 |
|---|---|---|
| 提示符 | `> `（绿） | **`› `**（主题色，加粗） |
| 光标 | 反白块 / 无边框时下划线 | **反白块**（下划线在无边框路径上画出来就是那个 `_` 残影） |
| 框内提示（`[/] 命令 [Tab] 侧栏 …`） | 显示 | **隐藏** |
| MIC 徽标 | 显示 | **隐藏** |

**关键纪律**：提示与 MIC 是在 **props 层**清空的（`App.js` 的 `_promptFrameProps`），不是在组件里偷改。
`_promptFrameProps` 是账本（`PromptFrame.frameRowCount`）与 paint 共用的**唯一一份** ——
两边若看到不同的 hints/mic，`reserveCols` 就对不上 ⇒ 折行数漂移 ⇒ 帧高失真（BUG-59 家族）。
`PreviewLayout`（宽屏 ≥122 列）另有一份 `_previewPromptProps`，按同一口径清空 ⇒ 宽/窄两条布局分支不分叉。

## 2. 键盘语义（只在面板路生效；门控关 → 逐字节回退旧行为）

| 键 | 面板路 | 旧候选列表路 |
|---|---|---|
| ↑ / ↓ | 在可选项间移动（组头不可选中） | 不变 |
| **← / →** | **分组跳转**（上一组 / 下一组，组头随之高亮）。**键总是被面板接管** —— 面板没有页，放行就会落进旧路径的「翻页」；没有相邻组时高亮不动 | 不变（翻页） |
| **PageUp / PageDown** | **整组移动**（面板没有页） | 不变（翻页） |
| **Enter** | 命令名**没写全** → 先补全到高亮项（再按一次才执行）；名字已写全 → 直接执行 | 不变（立即执行） |
| **Tab** | 补全命令名；**参数提示模式下循环枚举值**（只移动高亮，菜单不关） | 不变 |
| **Esc** | **先清空过滤词**（退回首页分组视图），再按一次才关菜单 | 不变（直接关） |

**实现位置**：决策在纯函数 `src/cli/tui/commandPanelKeys.js::panelKeyAction`，
执行在 `ink-components/App.js` 的 `if (menu.active) { … }` 块。

> ⚠ **本节初版写的是「实现在 `appKeyHandler.js`」—— 那是错的。**
> `appKeyHandler.js` **真 App 从未 import 它**（全仓只有它自己的测试引用），
> 于是规格里的键盘语义**一条都没生效**（详见阶段 4 报告 §3.1 的 D1）。
> 现在的分工是：决策（纯函数，可单测）+ 执行（React 侧句柄，必须端到端验）。

### Enter 的两段式

判定用「命令表里逐字命中」而非「高亮项」：

- 输入的名字**已是**命令表里的命令 ⇒ 执行它（哪怕高亮不在它身上 —— 高亮是排序结果，不是用户意图）。
- 否则 ⇒ 补全到**高亮项**（默认就是第一条匹配），不执行。

补全后缓冲区变成 `/model `，菜单随之收起（或切成参数提示模式）；再按一次 Enter 才真正执行。

「写全」的判定用 `trim()` 过的输入 ⇒ `/model `（补全后带尾随空格）仍算写全 ⇒ 第二次 Enter 会执行，
不会掉进「补全 → 补全 → 补全」的循环。首页（只打了 `/`）不算「没写全」⇒ Enter 直接执行高亮项。

### Esc 的两段式

有过滤文字（`/mo`）⇒ 先把输入退回 `/`（首页分组视图），菜单仍开着；再按一次 Esc 才关。

## 3. 最近使用：什么时候记

命令**执行时**记（`App.js::acceptCompletionItem` 的 `kind === 'slash'` 分支），不是被选中时记。
门控关 ⇒ 不写盘（改造前没有任何持久化）。

## 4. 渲染路径零 IO

`recentCommandsStore` 的读盘发生在**渲染路径**里（面板首页要读最近使用）——
一次 `readFileSync` 就能卡住一帧（`cli/tui/AGENTS.md` §0.2 禁止渲染路径做 IO）。
故在 `cli/tui/app.js::startInkApp` 里**预热**进程内缓存，渲染时只读内存。

## 5. 参数提示模式也走面板样式

`/mode ` 弹出的取值列表原先走旧的「两列 + 蓝底反色 + 匹配 N 条」样式 ——
参数菜单是命令面板的一部分，不能一半新一半旧。现在它同样带 `panelRows` ⇒ 走面板渲染。

- 取值来源仍是单一真源 `commandSchema.getMenuSubCommands()`（133 个命令有枚举），
  别名命令（`/mode` → `persona`）经 `getCommandAliases()` 解析到**本名**再查枚举
  （`/mode ` 的真实取值是 `show` / `init` / `paths`，不是任务书里举例的 `plan/act/ask`）。
- 参数提示模式的说明列写「这些取值属于哪条命令」，详情行给父命令的完整说明。

## 6. 本阶段产出

| 文件 | 性质 |
|---|---|
| `ink-components/PromptFrame.js` | 改：`menuOpen` prop → 提示符 / 光标 / 提示行；提示符包 `flexShrink: 0`（否则长输入时尾部空格被裁成「›/model」） |
| `ink-components/App.js` | 改：`_promptFrameProps` 传 `menuOpen`、菜单开时清空 hints/MIC；执行命令时记最近使用；**接线面板键盘语义**（`panelKeyAction` → 执行）；Tab 在菜单开着时归菜单（不再切侧栏） |
| `ink-components/PreviewLayout.js` | 改：宽屏分支同一口径 |
| `ink-components/appKeyHandler.js` | 改：面板路改为调用 `commandPanelKeys.panelKeyAction`（与真 App 同一份决策，不再各写一份） |
| `cli/tui/commandPanelKeys.js` | **新**：面板键盘决策纯函数（零 IO、绝不抛、只决策不执行） |
| `cli/tui/commandPanelKeys.test.js` | **新**：17 条决策单测（不加载 ink） |
| `cli/tui/app.js` | 改：启动预热最近使用缓存 |
| `src/cli/helpCard.js` | 改：`/help <cmd>` 详情卡补一行「备注：…」—— 被剥下的 CC 备注没丢，只是不外露 |
