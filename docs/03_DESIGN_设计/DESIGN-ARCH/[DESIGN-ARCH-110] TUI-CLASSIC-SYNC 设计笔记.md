# [DESIGN-ARCH-110] TUI 与经典模式同步指南

> **隶属**：本文属 **TUI 设计族**（23 编号 / 24 文件），总纲与 scope 裁决见 `[DESIGN-ARCH-122] TUI 设计族总纲`；规则冲突一律以 `[DESIGN-ARCH-102] Khy TUI 统一规则手册` 为准。

**日期**：2026-09-05（更新）
**目的**：确保 TUI 模式和经典模式的修复同步，避免一个模式修复了另一个没修复。

---

## 统一 UI 架构（2026-09-05 新增）

### 核心原则
**命令处理器返回结构化响应，UI 适配器根据模式渲染。**

```
命令处理器 → 返回 { type: 'info'|'confirm'|'list'|'form', data: {} }
                    │
                    ▼
            uiFacade.renderResponse()
                    │
        ┌───────────┴───────────┐
        ▼                       ▼
   TUI 适配器              经典适配器
   (Ink/React)            (inquirer)
```

### 新增模块

| 模块 | 路径 | 职责 |
|------|------|------|
| **uiResponse** | `cli/uiResponse.js` | 统一响应协议 |
| **uiFacade** | `cli/uiFacade.js` | 统一入口点 |
| **uiAdapter** | `cli/uiAdapter.js` | 模式分发器 |
| **tui/uiAdapter** | `cli/tui/uiAdapter.js` | TUI 渲染器 |
| **classic/uiAdapter** | `classic/uiAdapter.js` | 经典渲染器 |
| **tui/uiBridge** | `cli/tui/uiBridge.js` | TUI 原生组件桥接 |
| **permissionService** | `cli/services/permissionService.js` | 权限逻辑 |
| **modelSelectService** | `cli/services/modelSelectService.js` | 模型选择逻辑 |
| **bannerDataService** | `cli/bannerDataService.js` | Banner 数据 |

### 使用方式

```js
// 在命令处理器中
const ui = require('../uiFacade');

// 显示信息（两种模式自动适配）
await ui.info('Operation complete');
await ui.success('File saved');
await ui.error('Failed to save', 'Error', 'E001');

// 询问确认
const ok = await ui.confirm('Delete this file?', { danger: true });
if (!ok) return;

// 列表选择
const model = await ui.list('Choose a model', [
  { id: 'claude', label: 'Claude Sonnet', description: 'Recommended' },
  { id: 'gpt', label: 'GPT-4', description: 'Powerful' },
]);

// 表单输入
const values = await ui.form('Login', [
  { name: 'username', label: 'Username', required: true },
  { name: 'password', label: 'Password', type: 'password' },
]);
```

### 已集成的命令处理器

| 处理器 | 文件 | 集成点 |
|--------|------|--------|
| /learn | `handlers/learn.js` | `_askChoice()` 使用 `ui.list()` |
| /plugin | `handlers/plugin-dev.js` | `askChoice()` 使用 `ui.list()` |
| /ide | `handlers/ide.js` | `promptModelSelection()` 使用 `ui.list()` |

### 新模式开发指南

当添加新的交互式命令时，遵循以下模式：

```js
'use strict';
const ui = require('../uiFacade');

async function handleCommand(args) {
  // 1. 显示信息
  await ui.info('Starting operation...');

  // 2. 询问确认（危险操作）
  const ok = await ui.confirm('Delete this file?', { danger: true });
  if (!ok) return;

  // 3. 列表选择
  const choice = await ui.list('Select an option:', [
    { id: 'opt1', label: 'Option 1', description: 'First option' },
    { id: 'opt2', label: 'Option 2', description: 'Second option' },
  ]);

  // 4. 表单输入
  const values = await ui.form('Enter details', [
    { name: 'name', label: 'Name', required: true },
    { name: 'email', label: 'Email', type: 'email' },
  ]);

  // 5. 显示结果
  await ui.success('Operation complete!');
}
```

**关键点**：
- 不需要检查 `isTuiActive()` - uiFacade 自动处理
- 不需要 `if/else` 分支 - 两种模式自动适配
- 命令处理器只负责业务逻辑，UI 渲染由适配器处理

### 添加新的 UI 类型

如果需要新的 UI 类型（如 `editor`、`progress`）：

1. 在 `uiResponse.js` 添加新的响应类型
2. 在 `tui/uiAdapter.js` 添加 TUI 渲染器
3. 在 `classic/uiAdapter.js` 添加经典渲染器
4. 在 `uiFacade.js` 添加入口函数
5. 在 `uiAdapter.js` 的 `renderResponse()` 和 `renderClassic()` 中添加分发逻辑

```
用户启动 khy
    │
    ├── KHY_FULL_TUI=0 或 非 TTY → 经典模式 (readline + inquirer)
    │
    ├── 带 prompt 的一次性 CLI（-p / khy ai -p / khy ai run <model> -p / khy ai "…"）
    │       └── 一律真正一次性：出结果即退出，不进 REPL、不碰 Ink
    │           （TTY 下亦然——2026-11-22 Q1=(a) 裁决后，`khy ai "…"` 不再被 TUI 分支抢先）
    │
    └── 默认 (TTY + 未 opt-out) → TUI 模式 (Ink + React)
```

一次性 CLI 的四个出口（均在 `bin/khy.js`，2026-11-22 实测）：

| 入口 | 落点 | 说明 |
|------|------|------|
| 顶层 `-p` / `--print` | `bin/khy.js:1941` 起 | `:1946` require `printOutputFormat`，输出 `text` / `json` / `stream-json`；**不经 `startRepl`**，直接 `process.exit` |
| `khy ai -p` | `bin/khy.js:1873-1886` | 裸 chat（require `src/cli/ai` 后 `process.exit`），不经 `printOutputFormat` 也不经 `startRepl` |
| `khy ai run <model> -p` | `bin/khy.js:1843-1853` | 同款裸 chat |
| `khy ai "…"` / `khy ai run <model> "…"` | `bin/khy.js:1890-1895` / `:1858` | `startRepl({ oneShot: true })` → `replSession.js:1126` 的 one-shot 分支（不碰 Ink；Ink 预加载门 `tuiPlanned` 在 `replSession.js:553-559` 显式排除 `oneShot`） |

⚠ 只有最后一行的两项**经过 `startRepl`**；前三行各有各的出口，从不进入 `startRepl`。
因此 `replSession.js` 里的 "one-shot" 专指 `ai` 系带 prompt 的调用，不涵盖 `-p`。

Q1=(a) 落地记录（2026-11-22，人已裁决）：`replSession.js:915` 的 TUI 分支判据由
`tuiRequested && process.stdout.isTTY` 改为 `tuiSession`（`:491` 定义为
`tuiRequested && process.stdout.isTTY && !oneShotPrompt`），使 `khy ai "问题"` 在 TTY 下
与 `-p` 同契约——出一次性结果即退出，不再拉起 Ink。非 one-shot 路径的 `tuiSession`
与原判据逐字等价，故启动帧/启动窗行为一个字节未动。

决策代码：`src/cli/replSession.js` 的 `startRepl()`（2026-11-22 重测：`:434`–`:14048`，整个
REPL 主体都在这一个函数里；TTY 分支 `:915`，one-shot 早返 `:1126`，形态谓词 `:490-491`）

---

## 代码分层与同步规则

### 第 1 层：共享代码（自动同步）

以下代码被 TUI 和经典模式共同使用，修复自动同步：

| 模块 | 路径 | 说明 |
|------|------|------|
| **Gateway** | `services/gateway/` | AI 网关、适配器、熔断器、冷却 |
| **Tools** | `tools/` | 所有工具实现（文件读写、Shell、搜索等） |
| **Services** | `services/` | 业务逻辑（会话、权限、内存、量化等） |
| **Utils** | `utils/` | 工具函数（格式化、路径、错误等） |
| **Permissions** | `permissions/` | 权限规则、bash 安全分类 |
| **Auth** | `services/cliAuthService.js` | 认证、会话管理 |
| **Router** | `cli/router.js` | 命令路由、分派 |
| **Shim** | `services/*/index.js` | domain 重导出（需排除 test） |
| **Banner 数据** | `cli/bannerDataService.js` | 横幅数据单一真源（`formatters.js:110` 与 `tui/ink-components/WelcomeBanner.js:58` 共用） |
| **阶段文案** | `cli/renderTheme.js` `PHASE_LABELS` | 经典 `spinner.js:12` / `steps.js:17` 与 Ink `appHostHelpers.js` 共用 |
| **live activity** | `cli/repl/statusLiveActivity.js` `deriveLiveActivity` | 「现在到底在干嘛」SSOT；经典 spinner 与 Ink `appHostHelpers.js:300` 共用 |
| **折叠状态判据** | `cli/repl/statusLabels.js` + `cli/repl/foldedErrorHelpers.js` | 失败信号 / 指标噪声 / 低价值网关 / 动态进度判据；归一化键 / 理由中文词表 / 记录上限 |
| **过程披露账本** | `cli/processDisclosure.js` + `cli/tui/processLedgerNotice.js` | 仪式链 `onStatus` 事件的三档分类与折叠（`[DESIGN-ARCH-223]` §9）。纯叶子，**两端都不直接画屏** |
| **时长/token 格式** | `cli/ccFormat.js` | `renderTheme.js:193` / `Spinner.js:52` / `FooterBar.js:22` 共用 |
| **spinner meta 阈值** | `cli/spinnerMeta.js` | 30s 阈值 + `KHY_SPINNER_META_GATE`；`spinner.js` 与 `Spinner.js` 共用 |
| **agent 树** | `cli/agentTreeView.js` | `agentRenderer.js` 与 `tui/ink-components/AgentTree.js` 共用 |
| **恢复提示** | `cli/resumeHint.js` | 经典 `printResumeRecoveryHints` 与 `tui/app.js:533` 共用 |
| **剪贴板** | `tui/utils/ccClipboard.js` | 文件头自述「legacy(ink TUI) 与 CC 共用」 |

**同步规则**：修改共享代码时，无需额外操作，两个模式自动获得修复。

**注意**：shim 文件必须排除 `*.test.js`，否则测试代码会在生产环境执行。

### 让位机制：为什么共享层的信息不会自动流到 TUI

三层模型容易给人一个错误印象——「共享层修好了，两个模式自动都有」。对**逻辑**成立，
对**渲染**不成立。经典侧有一整套渲染器，TUI 活跃时它们**主动不渲染**：

| 静音点 | 判据 |
|---|---|
| `cli/steps.js:83-85 _isInkTuiActive()` | `process.env.KHY_INK_TUI_ACTIVE === '1'` 时 `:191`/`:256` 提前 return |
| `services/domain/extensions/hooks/hookSystem.js:71` | 同一 flag gate 掉 `[Hooks] Loaded N hook(s)` |
| `bootstrap/prefetch.js:247` | 同一 flag 决定 residency 通知走 `notificationPort` 还是直写 stdout |
| 标志置点 / 删点 | `tui/app.js:136` 置 `'1'`、`:462` 删 |

⇒ **经典侧不是「渲染了但 TUI 看不到」，而是主动不渲染。** 想把某条信息搬进 TUI，
不能去打开经典的 gate（会双写），**必须在 TUI 侧新写一个消费者**。

这条机制是 `[DESIGN-ARCH-223]` §9「信息密度对齐」的根因：默认 Ink TUI 与经典订阅的是
同一个 `onStatus`，但经典每个事件打一行、Ink 把所有事件压成 spinner 的一行 detail，
且 `useQueryBridge` 的 `onStatus` 没有 `'init'` 分支 ⇒ 仪式链事件落不到转录区。
解法见 `cli/processDisclosure.js` 头注。

### uiPrompt.js 兼容层（现有）

`cli/uiPrompt.js` 是一个成熟的兼容性层，用于桥接 inquirer 和 TUI FormFlow：

```js
// 在命令处理器中
const { isTuiActive, promptCompat } = require('../uiPrompt');

// 当 TUI 激活时，使用 FormFlow 原生组件
// 当经典模式时，使用 inquirer
const answers = await promptCompat(questions);
```

**已使用 uiPrompt.js 的处理器**：
- `handlers/gateway.js` - 模型选择、配置等
- 其他需要复杂表单的处理器

**选择指南**：
- 简单确认/列表/表单 → 使用 `uiFacade.js`（更简洁）
- 复杂表单（when/filter/transformer/editor/expand 等）→ 使用 `uiPrompt.js`（功能更完整）

---

### 第 2 层：入口代码（需手动同步）

以下代码有 TUI 和经典两条路径，修复需要手动同步：

| 功能 | TUI 路径 | 经典路径 | 同步要点 |
|------|----------|----------|----------|
| **Banner** | `tui/ink-components/WelcomeBanner.js` | `cli/formatters.js` `printBanner()` + `cli/repl/startupHeader.js` | 显示内容一致（版本、模型、认证、网关） |
| **权限提示** | `tui/ink-components/PermissionsPrompt.js` | `cli/permissionDialog.js` | 权限分类、提示文案、回调逻辑 |
| **模型选择** | `tui/ink-components/ModelPicker.js` | `cli/handlers/gateway.js` (inquirer) | 模型列表、探测、选择逻辑 |
| **登录/注册** | `tui/ink-components/FormFlow.js` | `cli/handlers/` (inquirer) | 表单字段、验证、API 调用 |
| **启动头** | `tui/ink-components/App.js` banner 逻辑 | `cli/repl/startupHeader.js` renderStartupHeader | 显示时机、内容、格式 |

**同步规则**：修改入口代码时，检查另一模式是否需要同步。

---

### 第 3 层：命令处理器（需逐命令同步）

部分命令在 TUI 中有原生实现，经典模式使用 inquirer：

| 命令 | TUI 原生实现 | 经典实现 | 状态 |
|------|-------------|----------|------|
| `/model` | `tui/ink-components/ModelPicker.js` | `cli/handlers/gatewayModelChoices.js` | 需同步 |
| `/login` | `FormFlow.js` | `cli/handlers/login.js` | 需同步 |
| `/register` | `FormFlow.js` | `cli/handlers/register.js` | 需同步 |
| `/passwd` | `FormFlow.js` | `cli/handlers/passwd.js` | 需同步 |
| `/apikey` | `FormFlow.js` (基础) | `cli/handlers/apikey.js` (完整) | 经典更完整 |
| `/forgot` | 不支持 | `cli/handlers/forgot.js` | 仅经典 |
| `/hardware` | `tuiCommandReports.js` | `cli/handlers/hardware.js` | 需同步 |
| `/scan` | `tuiCommandReports.js` | `cli/handlers/scan.js` | 需同步 |
| `/checkpoint` | `tuiCommandReports.js` | `cli/handlers/backup.js` | 需同步 |

**同步规则**：修改命令处理器时，检查另一模式的实现是否需要同步。

---

## 已知同步点（2026-09-04 已修复）

### 1. shim 测试文件加载（已修复）

**问题**：`services/query/index.js` shim 错误加载 `.test.js` 文件
**影响**：两个模式都会执行测试代码，TAP 输出写入 stdout
**修复**：删除 shim 中对 `.test.js` 的导出
**同步状态**：✓ 自动同步（共享代码路径）

### 2. Gateway Pool Maps（已修复）

**问题**：`sensenova`/`stepfun` 在 gateway pool maps 中缺失
**影响**：两个模式都无法路由到这些 provider
**修复**：补齐 `DEFAULT_API_POOL_PROVIDER_ALIASES` 和 `DEFAULT_API_POOL_TO_SERVICE_PROVIDER`
**同步状态**：✓ 自动同步（共享代码路径）

### 3. Banner 重复显示（已修复）

**问题**：TUI 模式中 banner 重复显示两次
**影响**：TUI 模式
**修复**：
- 删除 shim 测试文件导出
- 还原 `railOn` 同步初始化
- banner 移至 `<Static>` 区域
- `staticItems[0]` 作为 banner item
**同步状态**：✓ TUI 已修复

### 4. 熔断器注释错误（已修复）

**问题**：注释说"5次/60s"，代码实际是"3次/30s"
**影响**：两个模式的文档可读性
**修复**：修正注释
**同步状态**：✓ 自动同步（共享代码路径）

---

## 同步检查清单

修改代码时，按以下清单检查：

### 修改共享代码（自动同步）
- [ ] Gateway / Services / Tools / Utils → 无需额外操作
- [ ] Shim 文件 → 确认排除 `*.test.js`
- [ ] 权限规则 → 确认 TUI 和经典使用同一份规则

### 修改入口代码（需手动同步）
- [ ] Banner → 检查 `printBanner()` 和 `WelcomeBanner.js` 内容一致
- [ ] 权限提示 → 检查 `PermissionsPrompt.js` 和 `permissionDialog.js`
- [ ] 模型选择 → 检查 `ModelPicker.js` 和 `gatewayModelChoices.js`
- [ ] 登录/注册 → 检查 `FormFlow.js` 和对应 handler

### 修改命令处理器（需逐命令同步）
- [ ] 确认命令在两种模式下的实现路径
- [ ] 修复需要同时应用到两个路径
- [ ] 测试两种模式下的行为一致

---

## Claude Code 风格 Banner 规范

Banner 应包含以下元素（参考 Claude Code v2.1.215）：

```
<ASCII Art>        Claude Code v2.1.215
                   claude-sonnet-4-20250514 · API Usage Billing
                   @workspace /path/to/project
```

**TUI 实现**：`WelcomeBanner.js`
- 左侧：四叶草 ASCII art（已有）
- 右侧：版本、模型、认证、网关、工作目录

**经典实现**：`formatters.js` `printBanner()` + `startupHeader.js`
- 需要同步显示相同信息

---

## 参考：Claude Code 权限提示

Claude Code 使用简洁的权限提示：

```
┌─────────────────────────────────────────────────┐
│  Do you want to proceed?                        │
│  ● Yes, and don't ask again for X               │
│  ○ Yes                                          │
│  ○ No                                           │
└─────────────────────────────────────────────────┘
```

khy 的权限提示应与此保持一致。

---

## 测试验证

每次同步后，需在两种模式下验证：

```powershell
<!-- IMPL-STATUS: todo -->
<!-- IMPL-DRIFT-AUDIT: 2026-10-18 · DOCS-005 范围补标，依据见下 -->
> **标记依据**：文中无根锚定路径主张，无从判定是否落码；保守标 todo 待人工复核。
# TUI 模式
khy

# 经典模式
$env:KHY_FULL_TUI = '0'
khy
```

验证点：
- [ ] Banner 显示正确且不重复
- [ ] 权限提示正常工作
- [ ] 模型选择正常工作
- [ ] 登录/注册流程正常
- [ ] 所有命令在两种模式下行为一致
