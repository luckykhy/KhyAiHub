<!-- IMPL-STATUS: todo -->
# [DESIGN-ARCH-227] CC 模式定性 · 决策材料

> 受众：人（产品定性属「超出维护者可自行决定的粒度」，AI 只出材料，不拍板）
> 来源：整改任务卡-架构债 卡 P0-C。2026-11-25 实测基线。
> 相关：`[DESIGN-ARCH-081]`（复刻实施计划）、`[DESIGN-ARCH-079]`（界面规范）、
> `cli/tui/AGENTS.md`（工程约束）、CLAUDE.md §六。

## 一、现状（全部实测，非转述）

| 项 | 实测 |
|---|---|
| `isCcPreview()` | `cli/tui/utils/ccMode.js:15-19` 恒返回 `true`；注释自述「留给产品定性后改一个返回点」 |
| 助手回复 | `ink-components/CcApp.js:940` = `` `[预览] 未连接 AI 网关，无法回答。收到: ${text}` `` ——**回声桩** |
| slash 命令 | 默认路径 11 条（`CcViewStack.js:148-160`）**全部**落到 `CcApp.js:1034` 的 `addToast(ccPreviewNotice(cmd))`；回显「预览模式：未执行」 |
| 输入框 `/xxx` 回车 | **不分派**。`handleSubmit`（`CcApp.js:880-947`）无 slash 解析，只有 `isPhoneLinkCommand` 特判 |
| 真接线的 | 仅 `/copy`（且它不在默认清单里）、Ctrl+E、Ctrl+R、鼠标选择/复制、手机联动命令桥 |
| 投入规模 | `cli/tui/` **232 文件 / 218 js / 55,637 行**；`ink-components/` **94 文件**（91 js / 31,221 行） |
| 网关 adapter | `services/gateway/adapters/` 目录 70 个 .js，真名 `*Adapter.js` 的 **19 个**（`aiGateway.js:32-93` require 18 个） |

## 二、最关键的一条：**「真通路是现成的」不成立**

原整改卡依据 `App.js:796 / :1532 已 require aiGateway，照它抄`。字面对，推断错，三条证据：

1. `app.js:423-425`：`const App = isCc ? require('./ink-components/CcApp') : require('./ink-components/App')`。
   `KHY_CC_TUI=1` 走 **CcApp** 分支，`App.js` 根本不加载。
2. 那两处 require 只用于页脚模型解析与横幅适配器计数（`App.js:797/1543` `gateway.getActiveAdapter()`、
   `:1539` `warmBannerAdapterCount()`），**不在对话通路上**。
3. `CcApp.js` 的 require 清单（`:31-117`）里**没有 aiGateway**；整个 `ink-components/` 对
   `gateway.(chat|send|complete|stream|invoke)` / `sendChat` / `chatCompletion` / `ai-chat`
   的 Grep 命中为 **0**（唯一命中是 `App.js:562` 的一句注释）。

⇒ 选 A 不是「照抄接线」，是**从零接一条对话通路**。

## 三、三个候选定性

**定性 1 · 对外产品：Khy 品牌化的 Claude Code 风格终端**
接真网关，宣称是可用会话。代价：从零接对话通路 + slash 分派 + 工具调用渲染 + 失败信封，
四项在 CcApp 里**全是零**。另需处理品牌红线（`cli/tui/AGENTS.md` §0.4：CC 模式 UI 禁止出现
Claude Code / Claude 文本）与「真复刻 Claude Code 行为」之间的边界——哪些行为照搬、哪些必须改词。
按 B7，预览态转可用会话属用户可见功能新增，**MINOR 递增必须人点头**。

**定性 2 · 内部实验场：键盘/交互渲染实验室**
保留 ink-components 当渲染试验田，明确不宣称会话能力。代价：`isCcPreview()` 与回声文案改成
**诚实的实验态标注**（不再写「预览模式：未执行」这种像产品的措辞）；CLAUDE.md §六 与
`docs/00_INDEX` 同步改定位。已投入的 55,637 行**保留渲染与交互层**，废弃的是「自称会话」的表述。

**定性 3 · 降级为最小可用壳**
只留能真接线的部分，其余真删或真归档。代价最低，但 218 个 js 的处置需要逐块判据。

## 四、代价对比

| | 定性 1（接真网关） | 定性 2（内部实验场） | 定性 3（最小壳） |
|---|---|---|---|
| 回声桩 | 消除 | 改诚实标注 | 消除 |
| 工作量 | **大**：从零接 4 项，非「照抄」 | 小（文案 + 文档） | 中（判据 + 删/归档） |
| 用户可见承诺 | 变成真的 | 收回 | 变成真的（范围小） |
| B7 版本位 | MINOR，需人点头 | PATCH/AI 可自决 | MINOR，需人点头 |
| 55,637 行去留 | 全部保留并启用 | 保留渲染层，废弃「会话」表述 | 部分真删 |
| 残留欺骗面 | 无 | 无（标注诚实） | 无 |

## 五、AI 的建议（仅供参考，不构成决定）

倾向**定性 2**：理由是「治理纪律接近满级、旗舰产品面是回声桩」这轮回整的核心矛盾是
**宣称与实况不符**，而不一定是「缺一个功能」。定性 2 用最小代价消除欺骗面，
把 55,637 行从「假装是产品的资产」变成「明说是实验的资产」；
真接线（定性 1）应当作为独立项目排期，而不是塞进架构债整改批次——
它需要自己的验收标准（流式、失败信封、工具渲染），与拆环/瘦守卫不同类。

但这是工程判断，**产品定性归人**。

## 六、需要人回答的问题

1. CC 模式的**目标用户与场景**是什么：内部键盘/交互实验场，还是对外宣称的 Claude Code 复刻？
2. 若选定性 1：scope 边界在哪——只接 AI 网关对话，还是同时接 slash 分派 + 工具调用渲染 + 失败信封？
3. 三份 slash 清单（默认 11 / 回退 7 / 帮助菜单 12）以哪份为 canonical，其余两份是删是并？
   （`/copy` 不在默认清单里，却是唯一真接线的命令——这个错位本身就要定。）
4. 品牌红线与「真复刻 Claude Code 行为」的边界：哪些 CC 行为可照搬、哪些必须改词？
5. 版本递增位：转可用会话按 B7 是 MINOR，需人明确批准到几。
6. 是否并案修正 CLAUDE.md §六 的「163 个 *.js」（实测 218）与 App/CcApp 双路径表述？

## 七、附：原卡里已实测作废的论断

- 「cli/tui/ 共 230 文件 / 216 js / 54,431 行；ink-components/ 92 文件」→ 232 / 218 / 55,637；ink-components 94。
- 「adapters/ 下 40 个 adapter」→ 真名 `*Adapter.js` 19 个。
- 「真通路是现成的」→ 见 §二，不成立。
- 「slash 命令除 /copy 外只回显」→ 只在非默认回退路径成立；默认路径里没有 /copy。
