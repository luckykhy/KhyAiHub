# 阶段 0：定位（只读）

> 任务：把 khy-os TUI 的 `/` 命令菜单从「模糊匹配候选列表」重构成「命令面板」。
> 本阶段只定位，不改任何文件。

## 0.1 grep 定位表

| 要找什么 | 文件 | 行号 | 说明 |
|---|---|---|---|
| **菜单组件** | `runtime/node/backend/src/cli/tui/ink-components/CompletionMenu.js` | 239 | `function CompletionMenu(` —— 组件本体（371 行） |
| 　几何计算 | 同上 | 144 | `menuGeom()` —— labelWidth / descMax / badgeWidth 三档横向预算 |
| 　**账本** | 同上 | 221 | `menuRowCount()` —— 帧高单一真源，扣行数必须 == 画出行数 |
| 　页大小 | 同上 | 114 | `perPageFor(maxRows)` —— 宽高双约束，每页几条 |
| 　帧放不放得下 | 同上 | 124 | `frameFits(maxRows)` —— 放不下就整框让位 |
| 　**头行** | 同上 | 198 | `headerLabel()` —— `匹配 ${total} 条 · 第 N/M 页`（问题 6 的来源） |
| 　**底栏** | 同上 | 41 | `footerLabel()` —— `斜杠命令 · 第 N 页 · 回车执行 · 左右键翻页 · Esc 取消 · 点击选中` |
| 　命中高亮区间 | 同上 | 63 | `matchRange(label, query)` —— 命中字符区间（切段加粗） |
| **渲染点（4 处）** | `App.js` | 36 / 9007 | require + 区域⑤ 渲染 |
|  | `appRender.js` | 256 | Preview 分支渲染 |
|  | `PreviewLayout.js` | 37 / 335 | require + 宽屏渲染（菜单在输入框正上方） |
|  | `ChatColumn.js` | 28 / 192 | require + CC 模式渲染 |
| **候选来源** | `src/cli/tui/hooks/useCompletions.js` | 88 | `computeSlash(value)` —— 一级/二级菜单分流 |
| 　条目装配 | 同上 | 144–151 | `items = names.map(cmd => ({value,label,desc,category}))` |
| 　说明取词 | 同上 | 38 | `slashDescription(cmd)` —— 从 `router.SLASH_COMMANDS` 建 `_slashMeta` |
| 　类目取词 | 同上 | 71 | `slashCategory(cmd)` —— 从 `commandSchema.getBuiltinSlashCommands()` |
| 　二级枚举 | 同上 | 105 | `getMenuSubCommands()[parentCmd]` —— 参数提示模式的数据源 |
| 　接受补全 | 同上 | 285 | `applyCompletion()` —— Tab/点击写回缓冲区 |
| **分页逻辑** | `App.js` | 8295–8306 | `_cmPerPage` / `_completionPage = floor(selectedIndex / perPage)` |
|  | `App.js` | 8392–8396 | `completionH = menuRowCount(_completionMenuProps)` —— 账本定稿 |
|  | `appViewportLayout.js` | 94–105 / 191–194 | **平行实现**（Preview 分支的同一套账本，必须同源改） |
| **命中高亮样式** | `CompletionMenu.js` | 324 | `backgroundColor: selected ? 'cyan' : undefined` —— **蓝底反色**（问题 2） |
|  | 同上 | 299–306 | 命中段 `bold: s.match` —— 加粗无底色 |
| **主题色定义** | 同上 | 80–89 | `CATEGORY_COLORS`：`model→magenta`（**紫色来源**）、`dev→green`、`workflow→blueBright`… |
|  | 同上 | 100–106 | `categoryColor(item)` —— 未选中行前景色 |
|  | `src/cli/tui/theme/tuiPalette.js` | 11–33 | `NORMAL`/`HIGH` 两档色板（fg/muted/dim/accent/border/sep） |
| **命令注册表** | `src/constants/commandSchema.js` | 928–1011 | `CATEGORY_BY_COMMAND` —— 现类目词表（model/data/security/dev/workflow/system/analysis） |
|  | 同上 | 1013+ | `BUILTIN_SLASH_COMMANDS` —— 213 条内建命令（`{cmd,label,desc,route}`） |
|  | 同上 | 2203 | `inferCategory(name)` |
|  | 同上 | 2304 | `getMenuSubCommands()` —— 133 条命令有子命令枚举 |
|  | 同上 | 2314 | `getBuiltinSlashCommands()` |
|  | `src/cli/commandRegistry.js` | 119 / 174 / 272 | `register()` / `getAll()` / `toSlashCommands()` —— 动态注册表 |
|  | `src/cli/router.js` | — | `SLASH_COMMANDS` —— 252 条 |
|  | `src/cli/slashExtraCommands.js` | 61 | `mergeExtraCommands()` —— 合并后 **260 条** |
| **排序内核** | `src/cli/repl/slashCommandFilter.js` | 52 | `rankSlashCommands()` —— prefix=3 / cmd-substring=2 / desc-substring=1 |
|  | `src/cli/tui/slashMenuFilter.js` | 58 | `slashMenuCommandNames()` —— 路由到上面那个 SSOT |
| **输入框 ↔ 菜单** | `PromptFrame.js` | 68 | `MARKER_W = 2`（`"❯ "` / `"  "`） |
|  | 同上 | 440–480 | `_renderPromptRow()` —— legacy 用 `'> '`，borderless 用 `'› '` |
|  | 同上 | 584–590 | `caretProps` —— borderless = 下划线光标，legacy = 反白块光标 |
|  | `App.js` | 8093+ | `_completionMarginLeft` —— 菜单横向对齐输入光标列（`KHY_COMPLETION_FOLLOW_CURSOR`） |
|  | `App.js` | 8342–8400 | `_completionMenuProps` / `completionH` —— 账本与 paint 的同一对象 |

## 0.2 命令表

完整 260 行见 [`command-table.md`](./command-table.md)（命令 | 现分组 | 说明原文 | 是否含 CC 备注）。

实测汇总：

| 指标 | 值 |
|---|---|
| `router.SLASH_COMMANDS` | 252 |
| `mergeExtraCommands` 后 | **260** |
| `getBuiltinSlashCommands()` | 213 |
| 有子命令枚举（`getMenuSubCommands`） | 133 |
| 说明含「对齐 Claude Code」 | **62** |
| 说明含「→ khy X」别名式备注 | 19 |
| 现类目分布 | dev 81 / workflow 72 / default 47 / model 23 / data 12 / security 11 / system 11 / analysis 3 |

`default`（47 条）全是**未登记**的命令 —— 设计/工程技能族（`/code-review-and-quality`、`/test-driven-development`、`/init-project`…）与运行时杂项（`/study`、`/role`、`/mind`、`/pool`…）。这些在菜单里以 `category: 'default'` 落灰。

## 0.3 阶段 1–4 的落点（先定，避免改到命令实现本身）

| 阶段 | 只动这些文件 |
|---|---|
| 1 数据与分组 | 新增 `src/cli/tui/commandPanelModel.js`（纯模型）+ `src/cli/tui/recentCommandsStore.js`（持久化）；`src/constants/commandSchema.js` 追加字段（**不改** `inferCategory` 等既有语义）；`useCompletions.js` 装配条目 |
| 2 布局与高亮 | `CompletionMenu.js`（四列 + 新底栏 + 浅灰选中行）；账本 `menuRowCount()` 同步 |
| 3 输入框与菜单协同 | `appKeyHandler.js`（Esc/Tab/Enter/←→）；`PromptFrame.js`（菜单开启时的 `› ` + 块状光标） |
| 4 验证 | `tests/tui/` 新增断言 + 截图脚本 |

**不碰**：`src/cli/handlers/`（命令实现）、`runtime/boot/kernel/`、`src/cli/router.js` 的路由语义。

## 0.4 截图工具链（阶段 4 用）

本机无 puppeteer/playwright/node-pty/ImageMagick。实测可行链路：

```
ink.render(真实组件树, {stdout: 假TTY})  →  ANSI 帧
      ↓ ANSI → HTML（自写 SGR 解析）
      ↓ msedge --headless --screenshot
   PNG
```

`msedge.exe` 位于 `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`（158/159 双版本）。ink 6.8.0 + react 19.3.0 已在 `runtime/node/backend/node_modules`。
