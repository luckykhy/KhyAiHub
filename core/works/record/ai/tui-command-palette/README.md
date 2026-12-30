# khy-os TUI `/` 命令菜单改造（命令面板）

把 `/` 菜单从「模糊匹配候选列表」改造成「命令面板」。门控 `KHY_MENU_PANEL`（默认开，
显式 `0/false/off/no` → 回退改造前形态，逐字节不变）。

## 目录

| 文件 | 内容 |
|---|---|
| `stage0-locate.md` | 阶段 0：定位报告（grep 表 + 组件/数据源/账本链路） |
| `command-table.md` | 260 条命令全表（原分组 / 说明原文 / 是否含 CC 备注） |
| `stage1-data-and-groups.md` | 阶段 1：数据与分组 |
| `stage2-layout-and-highlight.md` | 阶段 2：布局与高亮 |
| `stage3-input-coordination.md` | 阶段 3：输入框与菜单协同 |
| `stage4-verification.md` | 阶段 4：验证与截图 |
| `shots/` | 6 张截图（PNG + SVG + 纯文本对照） |
| `tools/` | 截图与断言工具（ink → ANSI → SVG → Edge headless → PNG） |

## 一句话结论

输入 `/` 得到的是**分组 + 最近使用 + 四列固定布局 + 无分页**的面板；
输入框在菜单开着时退成一行安静的 `› 输入 + 块状光标`；`←/→` 跳组、`Enter` 先补全后执行、
`Esc` 先清空过滤、`Tab` 在参数提示模式下循环取值。

> ⚠ 阶段 4 的真机探针抓出：**这四条键盘语义原先写在一个真 App 从未 import 的模块里**
> （`appKeyHandler.js`），等于一条都没生效。现已抽成纯函数 `commandPanelKeys.js`，
> 由 App.js 的真实按键路径执行。详见 `stage4-verification.md` §3.1。

## 怎么复现

```bash
cd runtime/node/backend
node --require ./tests/nodeTestEnvPin.cjs --test src/cli/tui/commandPanel.test.js       # 单测 22/22
node --require ./tests/nodeTestEnvPin.cjs --test src/cli/tui/commandPanelKeys.test.js   # 决策单测 17/17
node ../../core/works/record/ai/tui-command-palette/tools/assert-panel.js                    # 断言 36/36
node ../../core/works/record/ai/tui-command-palette/tools/app-flow.js                        # 真 App 键盘流程 9/9
node ../../core/works/record/ai/tui-command-palette/tools/shots.js                          # 重新出图
```

## 关键纪律（改这个菜单前必读）

1. **账本 == 画面**：菜单占几行，`CompletionMenu.menuRowCount()` 就得扣几行。
   少扣一行 = 主内容槽多报一行 = 备用缓冲区下整片转录被抹掉（BUG-59/60 家族）。
2. **账本与 paint 共用同一份 props**：菜单开着时 hints/MIC 在 `App.js` 的 `_promptFrameProps` 里清空，
   不要在组件里偷改（否则 `reserveCols` 对不上 ⇒ 折行数漂移）。
3. **渲染路径不许做 IO**：最近使用的读盘在 `startInkApp` 里预热。
4. **Glyph 避开 ↑↓←→**：东亚宽度 Ambiguous，账本按 1 列记、中文终端可能画 2 列 ⇒ 页脚折行。
5. **门控额度稀缺**：`check-tui-gates` 棘轮只降不升，当前 242/242 顶格。
6. **键盘语义必须端到端验**：单测覆盖了一个真 App 根本没走的模块，测得再绿也不算数。
   纯函数决策 → 单测；React 侧执行 → 真 App 探针（`tools/app-flow.js`）。
