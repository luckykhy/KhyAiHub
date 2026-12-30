<!-- 文档分类: OPS-MAN-013 | 阶段: 运维 | 原路径: docs/指南/khy-os-开发者指南.md -->
# KHY OS 开发文档（中文）

本文档面向参与 Khy-OS 代码维护、功能开发、打包发布的开发者。

## 这份文档帮你做什么

Khy-OS 是一个**AI 平台操作系统**：模型调用被当作系统调用统一收口，**壳**（CLI/TUI）→ **漏斗**（工具唯一出口）→ **网关**（多供应商路由，支持级联故障转移与熔断，无供应商锁定）。内核、应用与拓展都是挂在运行时上的可增删单元——这是名字里「OS」的由来。

对开发者而言，这意味着三件事：

| 你要改的东西 | 它属于哪条业务线 | 先读哪节 |
|---|---|---|
| 加一个 CLI 命令 / 斜杠命令 | 用户面：让人能指挥 agent | §5 |
| 接一个新的 AI 供应商 / 适配器 | 网关面：让模型调用可路由 | §6 |
| 改打包 / 发布流程 | 交付面：让产物能装到用户机器 | §8–§10 |

> 更新于 2026-12-29：整篇对齐当前仓库结构（`core/runtime/` 章轴 + `core/delivery/` 交付轴）与 pnpm workspace。

## 1. 项目结构与职责

```text
Khy-OS/
├─ core/runtime/                  # L0–L2：平台怎么跑
│  ├─ boot/kernel/                #   L0 手写 C 内核（实验与教学资产，不在运行链路）
│  ├─ substrate/platform/         #   L1 Python 启动器 + @khy/shared/ui-shared/plugin-sdk
│  └─ node/                       #   L2 全部业务逻辑
│     ├─ backend/                 #     CLI / AI 网关 / 各类服务 / Web API
│     └─ ai-backend/              #     AI 管理后端（独立版本轨道 G2）
├─ apps/                          # L3 平台自带桌面端（Electron + TS）
├─ core/delivery/                 # L4–L6：东西怎么发
│  ├─ channel/                    #   khyquant（独立项目）/ web 管理 UI / mobile
│  └─ extension/                  #   随包拓展 + tools/
├─ core/works/                    # 工程产物：ship 打包清单 / data 数据家 / record 存证
├─ core/scripts/                  # CI 守卫与质量门
├─ core/entries/                  # 构建产物单一根
└─ docs/                          # 全套中文文档（01–19 编号轴）
```

核心调用链：

`khy` → `core/runtime/substrate/platform/khy_platform/cli.py`（Python 启动器）→ `core/runtime/node/backend/bin/khy.js`（Node CLI）→ `src/cli/router.js`

## 2. 本地开发环境要求

- Python `>= 3.8`（pip 安装门槛，`pyproject.toml` 的 `requires-python`）
- Node.js `>= 20.18.1`（`core/runtime/node/backend/package.json` 的 engines 约束；缺失时启动器自动下载便携版 Node 22.12.0）
- pnpm 10.18.0（根 `package.json` 的 `packageManager`，经 corepack 启用）

建议先执行：

```bash
python3 --version
node --version
corepack pnpm --version
```

## 3. 开发环境初始化

### 3.1 安装依赖

```bash
npm run install:core        # 运行时最小闭包（backend + ai-backend + @khy/shared）
npm run install:all         # 全量安装（corepack pnpm install --frozen-lockfile）
```

只想用 CLI 而不开 Web 界面时，不需要装前��——`install:core` 足够。

### 3.2 源码根进入 CLI

```bash
.\khy.bat                   # Windows（仓库根目录）
./khy.sh                    # Linux / macOS
```

各 workspace 可单独起服务：`core/runtime/node/backend` 下 `npm start` / `npm run dev` / `npm run cli`；`web/ai-frontend` 下 `npm run dev` / `npm run build`。

## 4. 常见开发启动方式

### 4.1 CLI 联调

```bash
khy
# 或源码根直接：
.\khy.bat
```

### 4.2 后端服务

```bash
npm start --workspace core/runtime/node/backend
# 或
npm run dev --workspace core/runtime/node/backend
```

### 4.3 AI 管理页（推荐走 CLI 管理会话）

```bash
khy gateway manage open --daemon
khy gateway manage status
```

如果本地前端 dev 服务不稳定，建议直接使用静态构建目录：

```bash
khy gateway manage open --daemon --frontend-dist-dir <web/ai-frontend/dist 绝对路径>
```

## 5. CLI 命令开发规范（4 步）

新增命令时按以下顺序：

1. `core/runtime/node/backend/src/constants/commandSchema.js`：补充命令与子命令
2. `core/runtime/node/backend/src/cli/aliases.js`：补充中文/拼音/英文别名
3. `core/runtime/node/backend/src/cli/handlers/`：新增 handler
4. `core/runtime/node/backend/src/cli/router.js`：在 `route()` 中接入分发

新增命令后至少执行：

```bash
npm test --workspace core/runtime/node/backend
```

## 6. AI 适配器开发规范（2 步）

1. 在 `core/runtime/node/backend/src/services/gateway/adapters/` 新增 `yourAdapter.js`，实现统一 `generate(prompt, options)` 接口
2. 在 `core/runtime/node/backend/src/services/gateway/aiGateway.js` 注册适配器

## 7. 质量检查与测试

### 7.1 推荐最小检查集

```bash
npm run check:version-sync
npm run check:node-syntax
npm run check:python-syntax
npm run check:agent-rules
npm test --workspace core/runtime/node/backend
```

### 7.2 全量检查（仓库定义）

```bash
npm run check:quality-gates
npm run test:all
```

### 7.3 低级模型改动保护闸门（变更回归门禁）

`core/runtime/node/backend/src/services/changeRegressionGate.js` 实现了统一的变更回归门禁
（Change Regression Gate，兼容旧文件 `bugfixRegressionGate.js`）。

优先配置键（新命名空间）：

- `KHY_CHANGE_REGRESSION_GATE`
- `KHY_CHANGE_LOW_TIER_ONLY`
- `KHY_CHANGE_GATE_INCLUDE_FEATURE`
- `KHY_CHANGE_MIN_REQUIRED_STEPS`
- `KHY_CHANGE_GATE_BASELINE`
- `KHY_CHANGE_GATE_FAIL_OPEN`
- `KHY_CHANGE_FAIL_ON_MISSING_REQUIRED_STEPS`

兼容配置键（旧命名空间）：`KHY_BUGFIX_*`（仅作回退，建议逐步迁移到 `KHY_CHANGE_*`）。

建议最小验证：

```bash
npm test --workspace core/runtime/node/backend -- tests/services/changeRegressionGate.test.js
```

## 8. 版本与发布流程

版本号由 `core/scripts/ci/check-version-sync.js` 强制校验：**三条独立版本轨道、共 10 个真源**
（组内必须一致，组间刻意不同）。当前 G1 主包 = 1.3.3、G2 ai-backend 生态 = 1.6.5、G3 浏览器 UI = 0.1.0。
不要在 `core/runtime/substrate/platform/khy_platform/__init__.py` 中硬编码 `__version__`——它从
`pyproject.toml` / 已安装元数据动态解析，硬编码会导致版本同步检查失败。

发布前先校验：

```bash
npm run check:version-sync
```

双渠道发布（pip + npm 从单一 `--version` 输入同步 G1 前三处）：

```bash
bash core/scripts/release/publish-dual.sh <x.y.z> --tag --push -y
```

也可使用内置发布命令：

```bash
khy publish check
khy publish build
khy publish self-pypi --version <x.y.z>
```

## 9. pip 打包边界与目录约束

为控制体积与保证 Windows 可安装性，pip 包遵循以下边界：

- 不打包大模型与重型产物：`*.gguf`、`*.safetensors`、`*.iso` 等
- 不打包依赖大目录：`core/runtime/node/backend/node_modules`、`web/ai-frontend/node_modules` 等

同时必须保留以下目录结构（目录存在即可，文件可为空）：

- `core/runtime/node/backend/models`
- `core/runtime/node/backend/ml/models`
- `web/ai-frontend/node_modules`
- `core/runtime/substrate/platform/packages/shared/logs`

这些目录用于运行时路径兼容、日志挂载和模型占位，不代表需要打包真实大文件。

## 10. 发布后验收清单（重点：Windows）

建议在干净环境执行一次：

1. `python -m pip install -U khy-os`
2. `khy --version`（应报告 1.3.3）
3. `khy` 启动后确认 first-run setup 完成
4. `khy gateway status`
5. `khy guanli`（确认管理页可正确打开）

## 11. 本地推理运行时按需拉取（ollama / llama.cpp）

为控制仓库与 wheel 体积，两套本地推理二进制**不再提交到 git，也不随 pip 包分发**，
改为首次使用时按平台从上游下载 + SHA256 校验 + 落到原路径。

### 11.1 清单（数据驱动，零硬编码）

URL / 文件名 / SHA256 / 解压格式 / 子目录 / chmod 列表全部存于：

```
core/runtime/node/backend/config/runtime-binaries.json
```

`platforms` 中某平台为 `null`，或 `sha256` 为空，表示该平台**未固定**：运行时会
**无声回退到系统已安装的二进制**，绝不报错中断。

### 11.2 触发方式

- 惰性（自动）：首次启动 ollama-runner 或导入 gguf 模型前自动调用 `runtimeProvisioner.ensureRuntime(name)`
- 显式（手动预拉取 / 查看状态）：

```bash
khy runtime status            # 查看 present/missing + 平台来源 + 是否已固定 SHA256
khy runtime install           # 拉取全部运行时
khy runtime install llama-cpp # 仅拉取指定运行时
```

中文/拼音别名：`运行时`/`yunhangshi` → status；`安装运行时`/`runtimeinstall` → install。

### 11.3 镜像与代理（国内 / 隔离网络）

- `KHY_RUNTIME_MIRROR_BASE`：设置后，最终下载地址改为 `${KHY_RUNTIME_MIRROR_BASE}/${filename}`
- `HTTPS_PROXY` / `HTTP_PROXY`：下载器自动识别，无需额外配置

### 11.4 固定 SHA256（维护者，需 GitHub 网络）

```bash
node core/scripts/release/pin-runtime-binaries.js                 # 固定全部
node core/scripts/release/pin-runtime-binaries.js ollama-runner   # 固定单个
node core/scripts/release/pin-runtime-binaries.js --check         # 仅校验现有 pin
node core/scripts/release/pin-runtime-binaries.js --verify-layout # 额外解压确认 sentinel 子目录
```

### 11.5 测试钩子

`runtimeProvisioner` 暴露 `KHY_RUNTIME_ROOT`（覆盖 backend 根）、`KHY_RUNTIME_MANIFEST`
（覆盖清单路径）两个环境变量，并支持注入 `downloader` 形参，便于单测在临时目录中
以真实 `tar` 解压、零网络验证（见 `core/runtime/node/backend/tests/services/runtimeProvisioner.test.js`）。

## 12. 相关文档

- `docs/07_OPS_运维/OPS-MAN/[OPS-MAN-015] khy-os-用户指南.md`
- `docs/05_TEST_测试/TEST-RPT/[TEST-RPT-002] khy-os-测试指南.md`
- `docs/07_OPS_运维/OPS-MAN/[OPS-MAN-027] 快速开始.md`
- `docs/07_OPS_运维/OPS-MAN/[OPS-MAN-003] ai-管理-访问与登录.md`
- `docs/07_OPS_运维/OPS-MAN/[OPS-MAN-042] 发布手册-pip与npm-无AI照做.md`
- `docs/06_DEPLOY_部署/DEPLOY-MAN/[DEPLOY-MAN-011] pip-docker-打包部署.md`
