# 阶段 1 报告 — 数据与分组

> 任务：khy-os TUI 的 `/` 命令菜单从「模糊匹配候选列表」改造为「命令面板」。
> 本阶段只做**数据侧**：分组、最近使用、排序、说明清洗、弃用标记。
> 门控：`KHY_MENU_PANEL`（默认开；显式 `0/false/off/no` → 回退改造前的候选列表，逐字节不变）。

## 1. 命令注册表新增字段

真源：`runtime/node/backend/src/constants/commandSchema.js`（`getBuiltinSlashCommands()` 额外产出四个字段）。

| 字段 | 含义 | 取值 |
|---|---|---|
| `panelCategory` | 面板分组（与既有 `category` **并存**：`category` 供着色，`panelCategory` 供分组） | `session` / `model` / `gateway` / `security` / `tool` / `system` / `help` |
| `keywords` | 关键字（用户打中文也能命中，如「模型」「记忆」） | 字符串数组 |
| `shortcut` | 快捷键列（可选，如 `M-P`） | 字符串 |
| `deprecated` | 废弃命令标记（默认隐藏，输入全名才出现） | 布尔 |

配套导出：`getPanelCategory()` / `getPanelMeta()` / `PANEL_CATEGORY_GROUPS` / `PANEL_CATEGORY_HEADER` / `PANEL_COMMAND_META`。

**类目表（实测 260 条全覆盖，无重复、无遗漏）**：

| 类目 | 组头 | 条数 |
|---|---|---|
| `session` | 会话 | 41 |
| `model` | 模型与通道 | 22 |
| `gateway` | 网关 | 16 |
| `security` | 权限与模式 | 16 |
| `tool` | 工具与扩展 | 119 |
| `system` | 系统 | 43 |
| `help` | 帮助 | 3 |

> 刻意不动 `inferCategory()` 的语义 —— 那是既有的着色分类；面板分组另立一摊，避免外溢。

## 2. 分组与「最近使用」

纯模型落在 `runtime/node/backend/src/cli/tui/commandPanelModel.js`（零 IO、绝不抛）：

- `buildHomeRows(items, recents)` → 首页行：先「最近使用」段（最多 3 条），再按 `PANEL_CATEGORY_GROUPS` 的组头顺序铺类目段，每组预览 4 条，其余折叠成「…更多 n 条」。
- **最近使用的命令从它自己的类目里搬走**（同一屏不出现两条一样的 `/model`）。
- `buildFilteredRows(items, limit=12)` → 过滤后一条命令一行，超出折叠成「…还有 n 条，继续输入以缩小范围」。
- 行与条目**分离**：`rows` 里混着组头/更多/提示行，它们**不可选中**；`items` 只含可选项，且与行序 1:1 —— 否则 ↑↓ 会停在组头上。

实测：`/` → 27 个可选项 / 40 行；`/mo` → 11 项；`/s` → 12 项（到上限）。

## 3. 排序

`runtime/node/backend/src/cli/repl/slashCommandFilter.js` 拆出 `scoreSlashCommands()`（只给分不排序），
`rankSlashCommands()` 行为**逐字节不变**（经典 REPL 仍在用）。
面板侧排序在 `useCompletions.js::_panelRanked()`：**相关度优先 → 面板类目序 → 关键字命中**。

关键字命中排在相关度之后：用户打的是命令名片段就该先看到命令名，中文关键字（「模型」「记忆」）是补充而不是主力。
拉丁字母单字符噪声太大（沿用 `rankSlashCommands` 的低置信档门控），中文不受限。

## 4. 说明清洗

新叶子 `runtime/node/backend/src/cli/commandDescription.js`：

```js
splitDescription(desc) → { clean, note }   // note = 被剥下的开发者备注
cleanDescription(desc) → clean
```

规则：找到「Claude Code」标记 → 切掉它所在的括号组（或到下一个分隔符为止的那一段），
括号里若在标记之前还有正经内容（`（可按版本/数量，…）`）则保留那一截。

**实测（260 条全表）**：64 条带备注 → 清洗后 **0 条变空**；备注形态 60+ 种全被同一规则覆盖。
本阶段后补的两处修正：
- 备注在括号外时，只吃到**下一个分隔符**为止 —— `对齐 Claude Code /model：切换模型` 里的「：切换模型」是用户说明，不能被吞（否则该命令说明为空）。
- 真实表里有 8 条原文括号不成对 ⇒ 备注按配平截断（`/help` 详情里显示半个括号比不显示更糟）。

## 5. 最近使用的持久化

`runtime/node/backend/src/cli/tui/recentCommandsStore.js`，照搬 `services/gateway/recentModelsStore.js` 的先例：
落盘 `<dataHome>/recent_commands.json`，原子 temp→rename，存 5 条（面板显示 3 条），fail-soft。

- 位置随数据家走（`KHY_DATA_HOME` 可改数据家），**不另设文件级 env 开关** —— 门控 token 是稀缺资源
  （`scripts/ci/check-tui-gates.js` 棘轮只降不升），数据家已经是全局覆盖点。
- 测试隔离走函数入参（`readRecentCommands(file)` / `pushRecentCommand(cmd, file)`），不占门控额度。

## 6. 本阶段产出

| 文件 | 性质 |
|---|---|
| `src/constants/commandSchema.js` | 改：新增面板元数据段 |
| `src/cli/commandDescription.js` | 新增：说明清洗纯叶子 |
| `src/cli/tui/commandPanelModel.js` | 新增：面板纯模型 |
| `src/cli/tui/recentCommandsStore.js` | 新增：最近使用存储 |
| `src/cli/repl/slashCommandFilter.js` | 改：拆出 `scoreSlashCommands` |
| `src/cli/tui/slashMenuFilter.js` | 改：新增 `slashMenuCommandEntries`（记忆键带 `panel:` 前缀，不与旧路径 LRU 串味） |
| `src/cli/tui/hooks/useCompletions.js` | 改：数据侧分流（面板路 / 候选列表路） |
