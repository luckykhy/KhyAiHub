<!-- 文档分类: TEST-RPT-002 | 阶段: 测试 | 原路径: docs/指南/khy-os-测试指南.md -->
# KHY OS 测试文档（中文）

本文档说明 KHY OS 的测试分层、执行方式、依赖环境和排查思路。

## 为什么测试分四层

Khy-OS 的故障半径很大：一个模型适配器写错，用户的对话就全挂；一个打包裁剪漏了目录，用户装完就启动失败。所以测试按「故障半径」分层——越往外层越贴近用户真实路径，越内层跑得越快：

| 层 | 防的是什么业务问题 | 跑多快 | 什么时候跑 |
|---|---|---|---|
| 单元测试（jest） | 核心业务逻辑算错：任务编排、路由、服务层 | 快 | 每次改代码 |
| node:test | Node 原生契约：CLI 行为、叶子模块 | 快 | 每次改代码 |
| 静态检查（守卫） | 版本漂移、硬编码、密钥泄露、层级违规 | 极快（秒级） | 每次提交前 |
| 手工验收（doctor） | 真实使用路径：首次启动、管理页、移动端 | 慢 | 发布前 |

> 更新于 2026-12-29，对齐当前仓库结构（`core/runtime/node/backend/`）与 npm script 入口。

## 1. 测试分类

### 1.1 单元测试（jest）

目标：验证核心业务逻辑、任务编排、路由与服务层。

执行入口：

```bash
npm test --workspace core/runtime/node/backend          # jest 全量
npm run test:node --workspace core/runtime/node/backend  # node:test 全量
```

单文件跑法（不为每个场景登记入口）：

```bash
npm run test:one --workspace core/runtime/node/backend -- <测试文件路径>
```

### 1.2 静态质量检查

目标：在提交或发布前发现版本、语法和规则问题。

当前��查（由根 `package.json` 登记，`check:*` 入口超过 200 个）：

- 版本同步：`npm run check:version-sync`
- Node 语法：`npm run check:node-syntax`
- Python 语法：`npm run check:python-syntax`
- Agent 规则：`npm run check:agent-rules`
- 质量门禁总检：`npm run check:quality-gates`
- 三守卫：`npm run check:change-safety` / `check:agent-rules` / `check-repo-layout`（须在仓库根跑）

### 1.3 手工验收

目标：验证真实使用路径是否正常，尤其是 Windows 管理页和首次启动流程。

常见验收项：

- `khy doctor`
- `khy gateway status`
- `khy guanli`
- `khy db status`

## 2. 常用测试命令

### 2.1 全量测试

```bash
npm run test:all        # scripts + docs + backend（根 package.json 聚合入口）
```

### 2.2 后端 jest

```bash
npm test --workspace core/runtime/node/backend
```

### 2.3 后端 node:test

```bash
npm run test:node --workspace core/runtime/node/backend
```

### 2.4 守卫与静态检查

```bash
npm run check:version-sync
npm run check:node-syntax
npm run check:python-syntax
npm run check:agent-rules
npm run check:quality-gates
npm run rules:gate      # 规则门（pr 档；commit 档更快）
```

## 3. 测试环境要求

- Node.js ≥ 20.18.1（`core/runtime/node/backend/package.json` 的 engines 约束）
- Python ≥ 3.8（`pyproject.toml` 的 `requires-python`）
- pnpm 10.18.0（根 `package.json` 的 `packageManager`，经 corepack 启用）
- 首次跑测试前须执行 `npm run install:core`（只装运行时最小闭包）

如果失败，优先检查：

- Node 版本是否满足 engines 约束
- `npm run install:core` 是否成功（`--frozen-lockfile` 要求锁文件与 package.json 同步）
- Windows 上 PATH 是否含便携 Node（`khy.bat` 会自动探测 fnm/nvm/Volta/Program Files）

## 4. API 冒烟测试

后端启动后可直接验证：

```bash
curl -fsS http://127.0.0.1:13000/health    # Docker 部署；源码运行用 PORT 环境变量
```

检查两件事：

1. `GET /health` 返回 `200`
2. 不存在的路由返回 `404`

## 5. 推荐测试顺序

### 5.1 提交前

1. `node --check <改动文件>`（语法快检）
2. `npm run check:version-sync`
3. `npm run check:node-syntax`
4. `npm run check:python-syntax`
5. `npm run check:agent-rules --changed`
6. `npm run check:change-safety --changed`
7. `npm run check:repo-layout`

### 5.2 发布前

1. `npm run check:quality-gates`
2. `npm test --workspace core/runtime/node/backend`
3. `khy doctor`
4. Windows 上手工验证一次 `khy guanli`

## 6. 常见失败定位

### 6.1 单元测试失败

- 查看失败套件日志（jest 输出或 `node --test` TAP 输出）
- 检查 `node_modules` 是否完整（`npm run install:core` 是否成功）
- 检查测试是否依赖未启动服务（部分集成测试需后端在跑）

### 6.2 API 测试失败

- 检查后端是否已启动（`khy gateway status`）
- 检查端口是否被别的服务占用（`PORT` 环境变量或 `KHY_HTTP_PORT`）
- 检查 `/health` 返回体是否仍符合约定

### 6.3 静态检查失败

- 版本不一致时先修复：`pyproject.toml`、`core/works/ship/npm/package.json`、`core/runtime/node/backend/package.json`（G1 四源须一致）
- 语法检查失败时先修复对应文件语法
- 规则检查失败时先修复硬编码、模糊状态文本、超时逻辑等问题

## 7. 相关技术

测试中常用到的技术/工具包括：

- Jest（后端单元测试）
- node:test（Node.js 原生测试运行器）
- pnpm（workspace 包管理）
- curl（API 冒烟）
- GitHub Actions / CI 脚本（`.github/workflows/pr-gate.yml`）

## 8. 相关文档

- `docs/07_OPS_运维/OPS-MAN/[OPS-MAN-027] 快速开始.md`
- `docs/07_OPS_运维/OPS-MAN/[OPS-MAN-028] 环境要求.md`
- `docs/07_OPS_运维/OPS-MAN/[OPS-MAN-174] 任务入口总表.md`
- `docs/10_规范/registry/RULES-REGISTRY.json`（规则真源，门成员资格由此派生）
