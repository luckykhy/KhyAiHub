# 阶段 4 报告 — 验证与截图

## 1. 截图

工具链（`core/works/record/ai/tui-command-palette/tools/`）：

```
ink 真渲染 → ANSI 帧 → SVG（像素级字符网格）→ Edge headless → PNG
```

- `render-frames.js`：**真 ink**（`inkRuntime` + `debug:true` 让 ink 每帧写「完整帧」），
  用假的 stdout 接住字节；画面 = 真的两块：`<CompletionMenu>` + `<PromptFrame>`（无边框形态）。
- `ansi2svg.js`：ANSI → SVG。**不用 HTML**：HTML 里等宽字体的字宽取决于本机装了什么字体，
  字符网格会漂（CJK 宽窄也不受控）；SVG 里每个字符自己带 x 坐标，格宽由我们定 ⇒ 跨机器可复现。
- `shots.js`：一次产完全部场景 + 每张图的账本/画面对照。

| 截图 | 场景 | 账本 | 画面 |
|---|---|---|---|
| `shots/01-home-80.png` | `/` 首页（分组 + 最近使用）· 80 列 | 18 | 19（含输入行） |
| `shots/02-filter-80.png` | `/mo` 过滤 · 80 列 | 15 | 16 |
| `shots/03-param-80.png` | `/mode ` 参数提示模式 · 80 列 | 7 | 8 |
| `shots/04-home-160.png` | `/` 首页 · 160 列 | 18 | 19 |
| `shots/05-filter-160.png` | `/mo` 过滤 · 160 列 | 15 | 16 |
| `shots/06-home-80-selected.png` | 首页选中第 6 条（浅灰底 + 加粗白字）· 80 列 | 18 | 19 |

> 账本 = `menuRowCount()`；画面 = 实际画出的行数（含输入行那一行，故比账本多 1）。
> **账本必须 == 画出的菜单行数** —— 少扣一行 = 主内容槽多报一行 = 备用缓冲区下整片转录被抹掉（BUG-59/60）。

每张图旁边有同名 `.md`（纯文本画面 + 账本/画面对照）与 `.svg`（可再编辑）。

## 2. 机器断言（`tools/assert-panel.js`）

**36/36 通过**（5 个场景 × 7 类判据）：

| 判据 | 内容 |
|---|---|
| A1 | 无分页字样（`第 N/M 页` / `匹配 N 条`） |
| A2 | 选中行不是蓝底反色（legacy 的 `\x1b[46m` 一律不出现） |
| A2b | 选中行**确实是**浅灰底（`\x1b[100m` 出现） |
| A3 | 命令列起始列固定（内容区第 6 列，逐行一致） |
| A3b | 说明列起始列固定（内容区第 44 列，逐行一致） |
| A4 | 说明列起始列在 80 与 160 列下**相同**（都是 44） |
| A5 | 输入行没有 `>/_` 残影（提示符 `› ` + 块状光标） |
| A6 | 账本 == 画出的菜单行数 |

> 列位置的量法不靠「猜哪一段是说明」：拿**行模型里的命令名与说明**去画面里定位，
> 定位到的列号处处一致 —— 猜错了会立刻暴露成 FAIL，不会静默通过。

## 3. 真 App 键盘流程（`tools/app-flow.js`）

挂载**真的 `<App>`**（假 stdin/stdout + 真 ink），从 ink 的字节流里读回屏上的事实。
**9/9 通过**（连跑 3 次稳定）：

| # | 断言 | 屏上事实 |
|---|---|---|
| ① | 敲 `/` → 面板出现 | 底栏「命令 · 260 条」 |
| ①b | 底栏有关闭提示 | 「Esc 关闭」 |
| ①c | 旧的分页字样消失 | 无「第 N/M 页」/「匹配 N 条」 |
| ② | 过滤生效 | 候选收敛且**前缀命中项排在关键字命中项之前** |
| ③ | Esc → 清过滤、退回首页 | 输入行回到 `› /`，面板仍在 |
| ④ | → → 分组跳转 | 底栏上方的完整说明行换成另一组的命令 |
| ⑤ | Enter → **补全**而不是执行 | 输入行变成 `› /model`，转录区没有命令执行痕迹 |
| ⑥ | `/mode ` → 参数提示模式 | 底栏「取值 · N 个」 |
| ⑥b | Tab → 循环枚举值 | 高亮行（浅灰底）从 show 移到 init |

### 3.1 这条探针抓出来的三个真缺陷（都已修）

前面几轮的单测与静态断言全绿，但**真 App 里按键盘，什么都没发生**——三处原因：

| # | 缺陷 | 症状 | 修法 |
|---|---|---|---|
| D1 | **面板键盘语义写进了死模块** | `appKeyHandler.js` 里有完整的「Enter 补全 / Esc 清过滤 / ←→ 跳组 / Tab 循环」实现，但**真 App 从未 import 它**（全仓只有它自己的测试引用）⇒ 规格里的键盘语义一条都没生效 | 抽成纯函数 `src/cli/tui/commandPanelKeys.js`，**App.js 的内联按键处理**与 `appKeyHandler.js` 共用同一份 |
| D2 | **Tab 被「切侧栏」分支吃掉** | App.js 里 `if (key.tab && !key.shift)`（展开/收起侧栏）**早于**菜单处理且无条件 ⇒ 面板里按 Tab 永远切侧栏，Tab 补全/循环形同虚设 | 加 `&& !completion.active`：菜单开着时 Tab 归菜单 |
| D3 | **提示符被 flex 压扁** | 输入行较长时（正文 + 右侧提示条占满宽度），提示符 `'› '` 的尾部空格被裁掉 ⇒ 屏幕上是挤在一起的「›/model」 | 提示符包一层 `flexShrink: 0` 的 Box，宽度钉死 |

> D1 是这次最值钱的发现：**单测覆盖了一个真 App 根本没走的模块，测得再绿也不算数。**
> 「决策（纯函数，可单测）」与「执行（React 侧句柄）」分开，正是为了让「决策」有单测、
> 而「执行」必须靠端到端探针兜底。

### 3.2 探针本身的两个坑（写下来免得下次再踩）

1. **取帧不能读「整个 stdout buffer」**：ink 是增量重画，buffer 里叠着所有历史帧，
   取出来是「第一帧 + 最后一帧」的拼接。正解是 `rt.setRenderStdout(stdout)` 登记
   **同一个对象**（ink 的实例 WeakMap 按对象身份查键），再读 `inst.lastOutput`。
2. **固定 sleep 不可靠**：ink 的 `lastOutput` 是**渲染完成后**才更新的，而 App 是个重组件，
   一次按键到落屏可以超过 350ms —— 固定 sleep 会抓到**上一帧**（实测同一探针有时拿到
   过滤态、有时拿到首页态，断言随机翻车）。正解是等「连续两帧相同且满足谓词」。

### 3.3 一个被探针纠正的「规格理解」

② 的断言原写「过滤后只剩匹配项」，实测发现面板的过滤是**前缀 + 关键字**：
`/daemon`、`/remote` 的**说明**里含 `mo`，也会被召回（相关度 1，排在相关度 3 的
前缀命中项之后）。这是既有 `rankSlashCommands` 的语义（`/help` 全文搜索也靠它），
面板继承之。断言因此改成断言**次序**（前缀命中项必须全部排在关键字命中项之前），
而不是「一条杂项都不许有」。

## 4. 单测

| 文件 | 条数 | 覆盖 |
|---|---|---|
| `src/cli/tui/commandPanel.test.js` | **22/22** | 分组排序 / 最近使用持久化 / 说明截断与 … / 参数模式枚举 / 窗口锚定与分组跳转 / 门控回退 / 全表体检 |
| `src/cli/tui/commandPanelKeys.test.js` | **17/17** | 键盘决策纯函数：←→/PageUp/Down 分组跳转、Enter 三种情形（首页执行 / 写全执行 / 写全但高亮不在它身上执行它自己 / 没写全补全 / 带尾随空格仍算写全）、Esc 两种、Tab 两种、门控关恒 null、非面板路不接管、命令名表判定 |
| `src/cli/tui/ink-components/appKeyHandler.test.js` | 3 | 既有 |

均为 node:test，**不加载 ink**（§0.9.6①）。

## 5. 既有测试

| 套件 | 改前 | 改后（门控开） | 说明 |
|---|---|---|---|
| `npm run test:tui` | 7 套件 / 16 用例红 | **6 套件 / 11 用例红** | 我改到的 `keyHandlerFreshClosure` 已修好；`ccOverlayFit` 在面板路下由红转绿 |
| `src/cli/**`（node:test） | — | 392 用例，3 红 | `terminalStructure` / `toolLinesHybrid` / `transcriptLinesHybrid` —— 与菜单无关 |

**归因方法**：用 `KHY_MENU_PANEL=0`（门控关 = 本次改动对渲染路径是 no-op）复跑同一批套件：

| 读数 | 套件 / 用例红 |
|---|---|
| 门控开（本次改动生效） | 6 套件 / 11 用例 |
| 门控关（改动 no-op） | **7 套件 / 14 用例** |

- 门控关时**多红**一个 `ccOverlayFit`（3 个用例）⇒ 面板路让它**由红转绿**，不是我的锅。
- `liveFrameGeometry` / `inkRenderSmoke` / `ccHelpMenuOverlay` / `transcriptLinesZones` /
  `taskListPanel` / `terminalStructure`：**门控开关都红**（失败用例集合一致）⇒ 既有失败，
  来自本仓其它在途改动（ProcessGroup 头行、FooterBar 进程内存段、TaskPanel 计划图标、
  转录用户标记 `❯→›`、CcHelpMenu 网格）。

## 6. `npm run check:*`

| 检查 | 结果 |
|---|---|
| `check:gov-rules` / `check:rules` / `check:cycle-deps` / `check:no-emoji` / `check:native-registry` / `check:delivery` / `check:tui-gates` | **PASS** |
| `check:layout` | FAIL — `entry-buffer` 2475 > 基线 2463。**我的 5 个新文件不在违规清单里**（已 grep 核对；`src/cli/tui/` 目录的 `khy.module.json` 已覆盖）；增量来自本仓其它在途新增文件 |
| `check:wiring` | FAIL — 6 条豁免过期（`security-scan.js` 等，2026-12-14 到期），与本次改动无关 |
| `check:scc-gate` | FAIL — 巨型环 225 > 棘轮 213。**我的新文件不在环里**（grep 核对为 0 命中）；破环杠杆在 `services/aiManagementChatHttp.js → cli/toolResultSummary.js` |

## 7. 门控与棘轮

- 新增门控 `KHY_MENU_PANEL`（默认开）已登记进 `runtime/node/backend/src/cli/tui/AGENTS.md` §1.2 子功能门控表。
- `check:tui-gates`：**242 unique tokens / limit 242 —— 刚好顶格，零余量**。
  为此把 `recentCommandsStore` 原本的 `KHY_RECENT_COMMANDS_FILE` 文件级 env 开关去掉了
  （数据家 `KHY_DATA_HOME` 已是全局覆盖点，测试隔离改走函数入参），把额度还回 1 个。
  ⚠ **后续再加 TUI 门控前先清一个死门控**（flag 债务台账 owns 的 ≤40 收敛）。

## 8. 清理

- 临时探针目录 `runtime/node/backend/.tmp-probe/`（4 个脚本）已删除。
- 截图工具留在 `core/works/record/ai/tui-command-palette/tools/`（工作记录区，不进 CI 链）。

## 9. 遗留（不在本次范围内）

1. **首页下半屏看不到**：面板一次最多 14 行内容，260 条命令分七组 ⇒ 首页只露 3 个组头。
   往下的组靠 ↓ 走（窗口锚组头）。要做「一屏看全组头」，得把分组预览从 4 条降到 2 条 —— 那是取舍，等反馈。
2. **`/help <cmd>` 的备注行**：备注已在卡上（`备注: 对齐 Claude Code /xxx`），但卡片是**打印**到转录的，
   不是浮层 —— 浮层化不在本次范围。
3. **门控额度零余量**（见 §7）。
4. **`appKeyHandler.js` 仍是死模块**：本次只是让它与真路径共用同一份决策，没有接线。
   谁将来把 App 的按键处理迁进它，行为不会变 —— 但「两份实现」的风险只剩一份了。
