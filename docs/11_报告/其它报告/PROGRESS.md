# 整治批次进度记录（improve/audit-batch-1）

> 本文件记录本轮一次性整治批次的执行状态、证据位置与恢复入口。
> 状态取值：未开始 / 进行中 / 完成 / 部分完成 / 阻塞 / 跳过。未实测的项写「未验证」，
> 不用计划中的期望替代结果。本文件只服务本批次，收口后冻结，不充当全项目状态真源。

## 1. 基线与执行边界

| 项 | 值 |
|---|---|
| 原工作区 | `D:/Portable/khy-os`（本轮不写入、不清理） |
| 隔离工作树 | `D:/Temp/khy-audit-batch-1` |
| 分支 | `improve/audit-batch-1` |
| 基线 SHA | `4424c00d8234ab953b8878345327c4a9b861dc02` |
| 基线工作树状态 | 干净（`git status --porcelain` 0 行） |
| 实际 hooksPath | `works/build/githooks` |
| 已入仓钩子 | `pre-commit`、`commit-msg`、`post-commit`（`pre-push` 未入仓） |
| 单次提交用钩子目录 | `D:/Temp/khy-hooks-audit`（仅转发 pre-commit / commit-msg，不含 post-commit） |
| 工具链 | node v22.18.0；npm 10.9.3（`D:/Portable/Tools/commandcode/npm-global`）；pnpm 未安装、corepack 不可用；Python 仅为 Windows Store 重定向器（不可执行）；git 2.52.0 |
| 依赖状态 | 隔离工作树无 `node_modules`；原工作区有（含 `highlight.js@11.12.0`） |

执行纪律：

- 只做本地提交，不 push、不打 tag、不发布、不触发远端工作流。
- 不改持久 Git 配置；每次提交用 `git -c core.hooksPath=D:/Temp/khy-hooks-audit commit`，
  pre-commit 与 commit-msg 的原有校验全部保留。
- `scripts/ci/check-commit-message.js:37` 拒绝 `phase-N:` 形式的标题，故采用
  `docs(phase-N): ...` / `test(phase-N): ...` 等合法标题，原 `phase-N: <任务名>` 保留在正文。
- 禁删禁移 `runtime/boot/kernel/`、`delivery/channel/khyquant/` 及任何 `kernel/`、`software/`
  载体；不改 `~/.khyquant` 的目录结构；不动 OS keychain。
- 清单外问题只记录到 [DISCOVERIES.md](DISCOVERIES.md)，不顺手修改。
- 每阶段先列改动清单，验证后整体提交；阶段间不混合改动。

## 2. 阶段状态

| 阶段 | 状态 | 主提交 | 说明 |
|---|---|---|---|
| Phase 0 侦察并记录基线 | 完成 | 见第 3 节 | 基线守卫有存量红，按 finding 身份记录 |
| Phase 1 元数据与许可草稿 | 部分完成 | 见第 4 节 | About 草稿已交付；LICENSE 因缺商业联系方式阻塞 |
| Phase 2 精简 AGENTS 并迁移真源 | 完成 | 见第 5 节 | AGENTS 140 行 / 9,272 字节；真源迁入既有规范，三条守卫与基线身份一致 |
| Phase 3 凭据调查与 README 安全说明 | 部分完成 | 见第 6 节 | HTTP/daemon 入口生产拒启已实测（RC=1 + 中文指引）；CLI deferred 步骤按既有 best-effort 契约不拦；OS keychain 未动 |
| Phase 4 真实路径测试与 CI | 完成 | 见第 7 节 | 新增 4 个 node:test 文件 33/33 通过；既有阻塞作业 `src-suite-baseline` 直接覆盖；完整 src 套件 red 集合不变（50 → 50） |
| Phase 5 双渠道归档校验脚本 | 完成 | 见第 8 节 | `verify-dual-channel.sh` 10 个用例（3 正 7 负）读数符合预期；只新增入口，未改发布流程 |
| Phase 6 三份 ADR | 完成 | 见第 9 节 | 三篇均「待评审」；设计分类索引 + DESIGN-ARCH 就近总目录各登记 3 篇（`docs-index-complete` 3 → 0）；零代码、零版本号、零目录改动 |

## 3. Phase 0 附录：完整只读侦察

### 3.1 阅读覆盖

已完整读取或经只读代理逐文件阅读后汇总：

- 根配置：`package.json`（388 行）、`pnpm-workspace.yaml`（29 行）、`pyproject.toml`（46 行）。
- AI 指令文件：`AGENTS.md`、`CLAUDE.md`、`.clinerules`、`.cursor/rules/khy-maintainability.mdc`、
  `.opencode/README.md`、`.opencode/config.json`、`.zcode/plans/plan-sess_ee2d7822-39ad-4bb9-92f9-57196682e483.md`。
- 维护种子文档：`works/record/ai/MAP.md`、`works/record/ai/CONTEXT.yaml`、`works/record/ai/GUARDS.md`。
- `scripts/ci/`：119 个脚本文件（49,000 行量级），逐文件头注释复核并按下表登记。
  规划阶段的「约 119 个脚本 / 39,506 行」口径成立，但 119 个文件不等于 119 条规则：
  其中包含 3 个 `*.test.js` 自证测试、多个生成/导出/迁移脚本，以及 2 个已知恒 exit 0 的观察器。
- `.github/workflows/`：12 个 workflow 全量读取。
- 凭据/JWT 链：`server.js`、`src/bootstrap/ensureAuthSecret.js`、`src/bootstrap/init.js`、
  `src/services/daemonEntry.js`、`docker-entrypoint.js`、`src/config/env.js`、
  `packages/shared/src/config/env.js`、`ai-backend/src/routes/auth.js`、
  `src/services/credentialGenerator.js`、`tests/ensureAuthSecret.test.js`。
- README 全文（227 行）；许可与生产说明的后续改动以此为准。

### 3.2 `scripts/ci/` 逐文件摘要

| 文件 | 行数 | 职责 |
|---|---:|---|
| annotate-patterns.js | 205 | 给源码补 `@pattern` 标注（Visitor / Command 等） |
| check-aesthetics.js | 531 | 美学执行器：令牌 schema、跨端必需项、WCAG 2.2 对比度 |
| check-agent-authz.js | 363 | 智能体工具授权一致性（RUNTIME-010，S1 观察者） |
| check-agent-docs.js | 1230 | AI 指令文件标准（DOCS-003）：预算、路径、锚点、根白名单 |
| check-agent-feedback.js | 816 | 三模态反馈存证判定（RUNTIME-007~009，S1） |
| check-agent-rules.js | 1142 | 工程红线静态体检（RUNTIME-001~004） |
| check-ai-gateway.js | 253 | 网关 / 提示词 / 开关三类门（GW-002、PROMPT-001、FF-001） |
| check-amoo-package-literals.cjs | 349 | amoo 包级字面量冻结表 |
| check-api-contracts.js | 216 | API 契约门（API-001~003） |
| check-atomic-capabilities.js | 280 | 原子能力注册表聚合守卫 |
| check-auth-session.js | 205 | 认证 / 会话 / CORS 门（AUTH-002、CORS-001） |
| check-board-lane-map.js | 711 | 任务看板 11 态到 6 列的泳道映射可达性 |
| check-build-artifacts.js | 92 | 构建产物落点与登记表一致性（LAYOUT-005） |
| check-build-root.js | 213 | 构建产物单一根守卫 |
| check-change-safety.js | 672 | 小模型改动安全：敏感路径、明文密钥、内置键 |
| check-code-standards.js | 338 | 命名 / 注释 / 复杂度门（NAM-001、COM-001、COMP-001） |
| check-commit-message.js | 127 | Conventional Commits 与 AI 作者署名拦截 |
| check-commit-timing.js | 508 | 提交时机判据（PROCESS-009 / DESIGN-GIT-004） |
| check-copyright-readiness.js | 945 | 软件著作权就绪（PROCESS-010，advisory） |
| check-core-layers.js | 1149 | 洋葱分层契约守卫 |
| check-core-safety.js | 292 | 核心安全模式探测 |
| check-data-layout.js | 510 | 三态数据目录立体分层（LAYOUT-007，S1） |
| check-data-lifecycle.js | 211 | 上传 / 审计 / 迁移 / 死信门（UPLOAD-001 等） |
| check-debt-ledger.js | 447 | 门禁债务台账棘轮 |
| check-delegation-boundary.js | 700 | 委派边界决策矩阵（PROCESS-004） |
| check-delivery-baseline.js | 848 | 可交付性 D1–D10 记分板（PROCESS-014，S1） |
| check-dependency-size.js | 539 | 依赖体积预算 |
| check-discoverability.js | 221 | 层级可发现性（LAYOUT-006） |
| check-doc-claims.js | 273 | 文档可执行主张（DOCS-006，S1） |
| check-doc-drift.js | 378 | 文档与源码漂移观察（DOCS-005，S1） |
| check-doc-numbers.js | 206 | 文档数值主张（DOCS-007，S1） |
| check-docker-context.js | 563 | Docker 构建上下文与镜像内容契约 |
| check-duplication.js | 194 | 重复代码检测门 |
| check-env-gateway-pin.js | 345 | 网关环境变量钉选（RUNTIME-006） |
| check-f2e-spec.js | 187 | 前端规格美化检查（PR 档） |
| check-f2e-wiring.js | 448 | 前后端三向接线审计 |
| check-feature-ownership.js | 183 | 能力域归属登记（SOURCING-004） |
| check-file-ratchet.js | 437 | 逐文件体积棘轮（改前到改后） |
| check-flag-registry.js | 62 | `KHY_*` 开关集中登记表结构 |
| check-frontend-design-tokens.js | 219 | 前端设计令牌与无障碍门（FE-004、A11Y-001） |
| check-frontend-size.js | 188 | 前端产物体积门 |
| check-frontend-tokens.js | 135 | ai-frontend 设计令牌漂移门 |
| check-golden-path.js | 590 | 端到端黄金路径（DESIGN-DELIV-001 D9） |
| check-gov-rules.js | 288 | 治理总纲可机判条款守卫 |
| check-gov-status.js | 271 | 治理状态看板一致性 |
| check-incident-dr.js | 110 | 事件响应与灾备门（IR-001、DR-001） |
| check-leaf-contract.js | 140 | 叶子模块契约 |
| check-license-tiers.js | 180 | 许可证分级硬门槛（SOURCING-002） |
| check-lifecycle-policy.js | 151 | 常驻与按需加载边界防漂移 |
| check-memory-schema.js | 233 | 记忆记录 schema（MEMORY-002 / MEMORY-003） |
| check-model-hardcoding.js | 155 | 模型名单一真源 |
| check-model-list-truth.js | 133 | 模型列表真源收口点 |
| check-moonbit-layout.js | 132 | MoonBit 模块布局（零依赖） |
| check-native-registry.js | 589 | 依赖来源原生（PROCESS-013，S1） |
| check-no-emoji.js | 618 | 终端与生成物禁彩色 emoji / 首字头像（S1） |
| check-node-syntax.js | 108 | Node 语法检查 |
| check-notify-webhook.js | 177 | 通知 webhook 契约（NOTIFY-001） |
| check-ops-health.js | 185 | 运维健康契约（OPS-002/003） |
| check-pattern-coverage.js | 244 | 模式标注覆盖率 |
| check-permission-invariants.js | 236 | 权限档 fail-closed 不变量（SECURITY-004） |
| check-prompt-taxonomy.js | 619 | 系统提示词静态 / 动态分层一致性 |
| check-proposal-index.js | 301 | 提案制品索引完整性（SOURCING-003/006） |
| check-protocol-conformance.js | 581 | MCP / A2A 协议一致性 |
| check-protocol-naming.js | 317 | 协议命名（A2A 与 ACP 区分） |
| check-provenance.js | 216 | 上游到本地溯源台账（SOURCING-001） |
| check-python-syntax.py | 116 | Python 语法检查 |
| check-release-triggers.js | 698 | 发布触发链路（PROCESS-005） |
| check-repo-hygiene.js | 156 | 垃圾文件名形态（按 git 跟踪面） |
| check-repo-layout.js | 2139 | 层级 / 根目录 / 文档索引 / 任务入口总守卫 |
| check-rollout-stage.js | 580 | 新机制落地阶段（PROCESS-006，S1） |
| check-roots-isomorphic.js | 45 | 根层同构观测器（S1，恒 exit 0） |
| check-rule-scaffold.js | 256 | 规则接线完整性（M1） |
| check-rules-registry.js | 299 | 规则登记表与真源双向可达（TOOLING-007） |
| check-runtime-footprint.js | 441 | 运行时重量预算 |
| check-runtime-placement.js | 171 | 运行时文件放置 |
| check-secrets-staged.js | 287 | 暂存区高置信密钥形态扫描（离线零依赖） |
| check-security-headers.js | 254 | 安全头与输入校验门（SEC-001 §8） |
| check-skill-evals.js | 499 | 技能评测 |
| check-skill-scenarios.js | 428 | 技能场景 |
| check-ssot-data.js | 387 | 数据事实单一真源（LAYOUT-008，S1） |
| check-staged-secrets.js | 151 | 暂存区敏感信息（含豁免表） |
| check-tool-contract.js | 194 | 工具注册表契约 |
| check-toplevel-side-effects.js | 283 | 模块顶层副作用（RUNTIME-012） |
| check-touch-cost.js | 202 | 「改一处的实际代价」守卫 |
| check-traffic-log.js | 137 | 流量日志模块结构与依赖 |
| check-tui-cadence.js | 286 | TUI 动画节拍三方一致（RUNTIME-011） |
| check-tui-gates.js | 136 | TUI 门控令牌预算 |
| check-unbypassable-gate.js | 173 | 关键门不可绕过（SECURITY-002） |
| check-upload-safety.js | 310 | 上传安全门（UPLOAD-001） |
| check-version-bump-approval.js | 149 | MINOR / MAJOR 版本递增批准闸 |
| check-version-freshness.js | 123 | 「该换版本号了」提示器 |
| check-version-sync.js | 250 | 三轨 10 处版本声明一致性 |
| check-weak-model-guard.js | 294 | 弱模型改动护栏（SECURITY-003） |
| check-wiring.js | 190 | 反孤儿检查器接线（TOOLING-005） |
| check-workflow-node-parity.js | 340 | 工作流节点目录与执行器 handler 对账 |
| check-workflow-sanity.js | 434 | workflow 结构 / 触发 / 权限合理性 |
| check-zcode-baseline.js | 557 | ZCode 级别客观代理指标记分 |
| codemod-f2e-bridge-mobile.js | 104 | 前端移动桥接 codemod |
| conformance-runner.mjs | 130 | 官方一致性套件运行器 |
| discoverability-demo.js | 163 | 可发现性反例矩阵 |
| export-dimension-health.js | 135 | 导出维度健康 |
| export-pyproject-dependencies.py | 78 | 导出 pyproject 依赖 |
| export-quality-dashboard.js | 85 | 导出质量看板 |
| gen-atomic-capabilities.js | 74 | 生成原子能力注册表 |
| generate-pattern-registry.js | 385 | 生成模式登记表 |
| lint-debt-tracker.js | 104 | Lint 债务追踪 |
| print-maintainer-map.js | 257 | 输出维护者地图 |
| route-cache-observability.js | 175 | 路由缓存可观测性探针 |
| route-cache-observability.test.js | 70 | 上述探针的自证测试 |
| route-overhead-probe.js | 186 | 路由自身开销判据 A3 |
| route-overhead-probe.test.js | 73 | 上述探针的自证测试 |
| route-replay.js | 568 | 路由记录离线重放 |
| route-replay.test.js | 418 | 上述重放器的自证测试 |
| run-python.js | 34 | Python 解释器发现与运行包装 |
| security-scan.js | 257 | 安全扫描器 |
| test-a2a-mcp-server-smoke.js | 120 | A2A 服务端与 MCP 2025-03-26 冒烟 |
| validate-json-schemas.js | 184 | `.khy/` JSON 与协议 schema 校验 |
| validate-protocol-contracts.js | 197 | 通信协议契约校验 |
| validate-reliability.js | 342 | 可靠性契约校验 |

### 3.3 `.github/workflows/` 清单

| 文件 | 触发 | job 数 | 要点 |
|---|---|---:|---|
| build-executables.yml | push | 5 | 独立可执行文件构建 |
| codeowners.yml | pull_request | 3 | CODEOWNERS 校验 |
| codeql-analysis.yml | push | 4 | CodeQL 扫描 |
| conformance.yml | release | 4 | 官方一致性套件（独立发布门） |
| deploy-staging.yml | workflow_dispatch | 3 | 预发布部署 |
| docker.yml | push | 4 | Docker 镜像 CI |
| dual-channel-release.yml | push / workflow_dispatch | 3 | pip + npm 发布；引用不存在的 `works/ship/build/esbuild-modules.js:97`，且 `publish-dual.sh` 恒带 `--rehearse:211` |
| frontend-ci.yml | push | 5 | 前端构建与测试 |
| labels-sync.yml | workflow_dispatch | 2 | 标签同步 |
| native-ci.yml | push | 6 | 原生模块 CI |
| pr-gate.yml | pull_request | 9 | PR 安全门；测试真实执行情况见 3.4 |
| sync-gitee.yml | push | 3 | Gitee 镜像同步 |

### 3.4 测试框架与 CI 的真实执行

- **Jest**：`runtime/node/backend` 的 `npm test` 即 `jest`；`test:one` 也是 jest。
- **node:test（tests/）**：`test:node` = `node --test tests/**/*.test.js`。
- **node:test（src/）**：`test:node:src` = `node --test "src/**/*.test.js"`；
  jest 配置把 `node:test` 套件排除，故必须有这个独立入口。接线时 383 套件 / 6087 断言全绿。
- **聚合**：backend `test:all` = `npm test && npm run test:node && npm run test:node:src`；
  根 `test:all` = `test:scripts && test:docs && test:backend`（不含 `scripts/ci` 下的 route 自证测试）。
- **CI 真实执行**：
  - `pr-gate.yml` 的 `test-baseline`（第 500 行）整体 `continue-on-error: true`，
    其内 Jest / node:test / TUI leak 步骤也各自 report-only；失败不阻断 PR，但日志与 artifact 留档。
  - `src-suite-baseline`（第 641 行）**阻断**，只跑 `src/**/*.test.js`。
  - `gift-guards`（第 709 行）阻断，逐条列出 `tests/**` 与 `scripts/tests/**` 的具体文件，
    未列入的测试不会因此执行。
  - `python-syntax` job 使用 CI 的 Python 3.x；本机无可用 Python，无法本地复跑该 job。
- 结论：「仓库没有测试」与事实不符；真实情况是测试入口多、PR 门只对 `src/` 全量阻断，
  `tests/` 与 Jest 仍是 report-only。

### 3.5 凭据 / JWT 链

1. `runtime/node/backend/server.js:60-63` 以 `KHY_ENV_FILE` 或 backend `.env` 加载 dotenv。
2. `server.js:92-106` 调用 `ensureJwtSecret()`；异常被 try/catch 吞掉，交给后续 env 校验。
3. `src/bootstrap/ensureAuthSecret.js:70-105` 解析顺序：`process.env`（≥32）→ 规范 `.env` 文件
   （≥32）→ 生成 32 字节随机 hex 并持久化。持久化失败只告警，内存密钥仍生效。
4. `server.js:123-126` 调用 `applyEnvDefaults()` 与 `validateRequiredEnv()`；
   后者在 `packages/shared/src/config/env.js:50-87`，production 下密钥缺失或短于 32 抛错。
5. `docker-entrypoint.js:11-22` 在一切 require 之前检查 production 密钥，缺失或过短 `exit 1`。
6. `ai-backend/src/routes/auth.js:23-33` 在模块加载时对 production 做同样检查并抛错；
   开发态回退到 38 字符固定字符串。
7. `credentialGenerator.js:245-294` 默认管理员：`KHY_ADMIN_PASSWORD` / `DEFAULT_ADMIN_PASSWORD`
   优先；否则读已有凭据文件；否则生成 16 位密码并写 `credentials/default-admin.json`（0600 尽力而为）。
   数据库只存 bcrypt 哈希；`ensureDefaultAdminPassword()` 会对已存在账号做哈希修复。
8. 既有测试 `tests/ensureAuthSecret.test.js` 覆盖 env / file / generated / 弱值替换 / 重启稳定五条路径。

关键差异（Phase 3 的证据基础）：容器入口与 ai-backend 会拒启，但直接 `node server.js`
在 production 下会先自生成密钥，从而使 `validateRequiredEnv()` 通过——
「全环境缺失 JWT 一律拒启」本轮未实施，Phase 3 只记录与验证现状。

### 3.6 指令文件实测

| 文件 | 行数 | UTF-8 字节 | KiB | 说明 |
|---|---:|---:|---:|---|
| AGENTS.md | 1299 | 81107 | 79.21 | compat 层，全量注入、无字符预算 |
| CLAUDE.md | 335 | 22039 | 21.52 | 项目章程，红线真源 |
| README.md | 227 | 12638 | 12.34 | 根级 .md，不生成 html 孪生 |
| .clinerules | 14 | 994 | 0.97 | 仅 metadata 指针块 |
| .cursor/rules/khy-maintainability.mdc | 18 | - | - | 同一指针块，`alwaysApply: true` |
| .opencode/README.md | 41 | - | - | 描述 opencode 配置 |
| .opencode/config.json | 24 | - | - | 一个 MCP 服务器 + 上下文文件清单 |
| .zcode/plans/plan-sess_ee2d7822....md | 100+ | - | - | 命令自注册迁移方案 |

### 3.7 基线命令与退出码

| 命令 | 退出码 | 结果 |
|---|---:|---|
| `node scripts/ci/check-repo-layout.js` | 1 | 2 个 error：`layer-registry`（顶层 `vibe_images` 未登记，已跟踪 9 个文件）；`extension-id-hardcode`（基线 0，实测 1，`amooToolContract.test.js:85`）。warning 计数：dangling-task 101、cross-layer-require 37、domain-direction 199、functional-unit 272、entry-buffer 2406 |
| `node scripts/ci/check-version-sync.js` | 0 | G1 1.2.2 / G2 1.6.5 / G3 0.1.0 全通过 |
| `node scripts/ci/check-agent-docs.js --files=AGENTS.md` | 1 | 0 error / 1 warning：`AGENTS.md:1296` 引用不存在的 `works/record/ai/SKELETON.auto.md`。全仓扫描 16 份指令文件时同类 warning 共 11 条（见 [DISCOVERIES](DISCOVERIES.md) D-0-10） |
| `node scripts/docs/verify_docs_site.js` | 1 | 49 个问题：1400 份 md、1374 份 html、15466 条本地链接；35 处缺 html、14 处断链 |
| JSON 解析（根 package.json、RULES-REGISTRY、modules.json、ship/npm、两个后端 package.json） | 0 | 全部可解析 |
| YAML 解析（`pnpm-workspace.yaml`，经原工作区 js-yaml） | 0 | 9 个 workspace |

存量红只记录、不修；Phase 2 验证时按 finding 身份集合比较，不只比较数量。

### 3.8 前提修正（相对任务书与 README）

1. 「仓库没有测试」不成立：存在 Jest、`tests/` node:test、`src/` node:test 三条入口，
   `src/` 入口已在 PR 门阻断。
2. 「9 个版本源」是旧口径：`scripts/ci/check-version-sync.js` 当前校验 3 轨共 10 处声明
   （G1 4 + G2 3 + G3 3），组内一致、组间刻意不同。
3. README 的仓库结构、配置路径、版本源数量仍是迁移前口径（`services/`、`platform/`、`apps/`、
   `kernel/`、`packaging/`、`9 个真源`），与 `runtime/`、`delivery/` 现状不符；
   CLAUDE.md §一 R3 表的当前版本号也停在 1.1.15。
4. AGENTS.md 实测 1299 行 / 81107 字节，远高于本阶段目标，精简前提成立。
5. 本机无可用 Python 与 pnpm；依赖只存在于原工作区。涉及 Python 的守卫与 pnpm 安装验证
   需另找路径或如实标注未验证。
6. 已入仓钩子只有 3 个，`pre-push` 不在版本控制内；计划中「四个钩子」的描述需按实际修正。
7. `phase-N:` 标题会被 `check-commit-message.js` 拒绝，已按合法类型前缀适配。

### 3.9 Phase 0 交付后的复测（2026-11-12）

| 命令 | 结果 |
|---|---|
| `node scripts/docs/verify_docs_site.js` | exit 1，问题数仍为 49（与基线相同）；源 md 1400→1402、html 1374→1376、链接 15466→15492。两份新报告均生成了孪生，未新增缺件或断链 |
| `node scripts/ci/check-agent-docs.js`（全仓） | exit 1，0 error / 11 warning，全部为同一 `D3d-path`（见 D-0-10）；AGENTS.md 未改动 |
| `node scripts/ci/check-repo-layout.js` | exit 1，finding 计数逐项与基线相同（`docs-index-complete` 0、`extension-id-hardcode` 1 等），未引入新 finding |
| 索引 | `00_INDEX_其它报告-总目录.md` 收录 7→9，两份新报告均已登记并生成 html |

孪生生成方式：在 `D:/Temp/docs-scoped/` 使用构建脚本的副本，仅允许写回上述三份
目标 html（`KHY_DOCS_ALLOW` 白名单），`NODE_PATH` 指向原工作区依赖以加载
`highlight.js@11.12.0`；`nav-data.js` 与 `dead-links.json` 未被写入（`git status` 可证）。
因此本轮没有批量重生其它 35 份缺失孪生，也没有产出降级高亮产物。
8. 基线不是全绿：布局与文档站守卫在 HEAD 即失败，验证时必须区分存量与新增。

## 4. Phase 1 记录（部分完成）

### 4.1 GitHub About 草稿（人工填写，未改远端仓库资料）

- **Description**（实测 100 字符，上限 120）：
  `Self-hostable AI agent platform OS: gateway failover, tool loop, trajectory replay, CLI and desktop.`
- **Topics**（8 个）：
  `ai-agents`、`agent-runtime`、`llm-gateway`、`tool-calling`、`trajectory-replay`、
  `self-hosted`、`cli`、`desktop-app`。
- **依据**：`runtime/node/backend/src/services/gateway/` 多供应商适配与切换、
  `runtime/node/backend/src/cli/router.js` 命令路由、`works/data/khy/trajectory_replay/`
  轨迹回放、`apps/khyos-desktop/` 桌面端、`pyproject.toml` + `works/ship/npm/` 双渠道分发。
- **边界**：GitHub About 只能由网页或 API 写入，本批次不触碰远端资料，故只交草稿。

### 4.2 README 现行许可与 PolyForm Noncommercial 1.0.0 的差异

README 的许可段在 `README.md:223-227`：允许免费下载、运行、学习与非商业使用；
**复制、修改、再分发源码及商业使用需作者书面许可**。

| 行为 | README 现行 | PolyForm Noncommercial 1.0.0 |
|---|---|---|
| 下载、运行、非商业使用 | 允许 | 允许 |
| 复制源码 | 需书面许可 | 非商业目的允许，须附许可条款 |
| 修改源码 | 需书面许可 | 非商业目的允许，须附许可条款 |
| 非商业再分发 | 需书面许可 | 允许，须附许可条款 |
| 商业使用 | 需书面许可 | 需另行取得商业授权 |

结论：现行条款在「复制 / 修改 / 再分发」三项上**严于** PolyForm Noncommercial 1.0.0，
不能直接替换为标准文本，只能保留自定义许可。按用户裁决（保持 README 限制），
本阶段不改 README 许可段。

### 4.3 LICENSE 子项：阻塞（未交付）

- 缺少的信息：**商业联系方式**（邮箱或合同入口 URL，须由权利人提供）、权利人/法律主体
  的正式名称确认、对「非商业再分发是否也需书面许可」的最终口径。
- 处理：不创建 `LICENSE` 文件，不写占位符或虚构邮箱；子项状态记为阻塞。
- GitHub 识别限制：自定义许可文本不保证被 GitHub 自动识别，仓库页通常显示
  `Other`/未识别；不在仓库内标注 `PolyForm-Noncommercial-1.0.0` 之类的标准 SPDX，
  现有 badge 继续保持 `Source-Available`。发现的相关缺口见
  [DISCOVERIES](DISCOVERIES.md) D-1-1。

### 4.4 验证

- Description 字符数：`node -e "console.log('…'.length)"` → **100**（≤120）。
- Topics 数量：**8**（在 5–8 区间内）。
- 与 README 限制一致性：4.2 表逐项对照 `README.md:223-227`，无放宽。
- 文档链接：本文件与 DISCOVERIES 的 html 孪生均存在，`docs:verify` 问题数不增加。

## 5. Phase 2 记录（完成）

### 5.1 迁移对账表

| 原 AGENTS 节（旧锚点 / 规则 ID） | 目标文档（节） | 消费者 |
|---|---|---|
| 工程规则 1–4 正文（含子规则 2.1–2.6、智能体工作流强制、本地检查脚本）（`RUNTIME-001`–`004`） | **新建** `docs/10_规范/其它规范/[DESIGN-RUNTIME-001] 工程红线规范.md` §1–§6 | `check-agent-rules.js`；`RULES-REGISTRY.json` ssot；`docs/10_规范/规则卡/` |
| 规则 5–7（修复先复现 / 新增先提问 / 删除先报部位）（`RUNTIME-007`–`009`） | 既有 `[DESIGN-ARCH-113]` | `check-agent-feedback.js`（S1 只记录） |
| 规则 8 / 9 / 10 / 11 / 12 | 既有 `[DESIGN-PROCESS-002]`、`[DESIGN-IP-001]`+`[DESIGN-IP-002]`、`[DESIGN-AGENT-002]`、`[DESIGN-DEP-001]`+`[DESIGN-DEPLOY-001]`、`[DESIGN-DELIV-001]`+`[DESIGN-DELIV-002]` | `check-rollout-stage.js`、`check-copyright-readiness.js`、`check-agent-authz.js`、`check-native-registry.js`、`check-delivery-baseline.js` |
| 版本同步（`PROCESS-002`） | `[DESIGN-SEMVER-001]` §5–§6（改写为 3 轨道 10 源） | `check-version-sync.js` |
| 版本触发、R-2a、bump 提示、分发仓与分支备份（`PROCESS-005`） | `[DESIGN-SEMVER-002]`；`[DESIGN-ARCH-118]` **新增 §3.7** | `version-mode.js`、`check-version-bump-approval.js`、`check-version-freshness.js`、`sync-gitee.yml` |
| 多机协作自举 | `[DESIGN-ARCH-118]` §3.4（陈旧 `.ai/hq` 六步改写为 `works/record/ai/hq/` + 租约） | `khy hq verify`、`works/record/ai/hq/` |
| 手搓风格、代码评审清单、CLI/适配器 HOW-TO、代码风格 | `[OPS-MAN-013]` **新增 §13 / §14**；§5 / §6 | 人工评审；`check-agent-rules.js --changed` |
| 治理总纲、规则遵守保障、产物落盘、数据落点 | 既有 `[DESIGN-GOV-001]`、`[DESIGN-ARCH-111]`、`[DESIGN-LAY-004]`/`[DESIGN-LAY-003]`、`DATA-LOCATIONS.json`、`DATA-SSOT.json`（AGENTS 只留指针） | `check-gov-rules.js`、`rules:gate`、`check:build-root`、`check:layout`、`check:data-layout`、`check:ssot-data` |
| 语言策略 | **保留在 AGENTS.md（唯一真源）** | `check-agent-docs.js` D7 |
| 项目概览、架构速查、关键入口、数据目录、维护参考 | 保留在 AGENTS.md（速查，非真源） | — |

### 5.2 关键改写（不只是搬家）

- `[DESIGN-RUNTIME-001]`：新建语义载体并写入 `<!-- RULES-REGISTRY -->` 标记行；
  `RULES-REGISTRY.json` 中四条 ssot 由 `AGENTS.md#工程规则-…` 锚点改为新文档标题锚点。
- `[DESIGN-SEMVER-001]`：版本真源由「G1 4 源」改写为「G1 4 + G2 3 + G3 3 = 10 个声明」，
  补入 `plugin-sdk/package.json`，并写明 G1/G2 刻意不同与 `__version__` 动态解析的理由；
  `PROCESS-002` 的 scope / constraint / ssot 同步改口。
- `[DESIGN-SEMVER-002]`、`[DESIGN-GOV-001]`：源数口径统一为「3 轨道 10 源」。
- `[DESIGN-ARCH-118]`：§3.4 的 `.ai/hq` 六步为陈旧内容，改写为现值（入仓位置、
  `hq verify`、租约、动态取上游）；新增 §3.7 分发仓 `KhyAiHub` 与分支备份现状。
- `[OPS-MAN-013]`：新增 §13 手搓风格、§14 代码评审清单；§5/§6 的 `services/backend`
  路径改为 `runtime/node/backend`；原「相关文档」顺延为 §15。
- `scripts/docs/gen-rules-cards.js`：`PROCESS-002` 的 ENRICH 计数改为 10 源口径，
  重生成受影响规则卡。
- `AGENTS.md`：140 行 / 9,272 字节，为「速查 + 真源入口」，保留语言策略与元数据指针块。

### 5.3 验证

| 命令 | 结果 |
|---|---|
| `node scripts/ci/check-agent-docs.js --files=AGENTS.md` | RC=1，0 error / 1 warning（第 137 行 `works/record/ai/SKELETON.auto.md` 不存在），与 Phase 0 基线同一 finding |
| `node scripts/ci/check-rules-registry.js` | RC=0；TOOLING-007 / TOOLING-008 通过；36 条 `paths` 首段悬空为存量 S1 观察项 |
| `node scripts/ci/check-repo-layout.js` | RC=1；`counts` 与 Phase 0 基线逐字段一致，唯一 error 仍是未改动文件里的 `extension-id-hardcode` |
| `node scripts/docs/verify_docs_site.js` | RC=1，49 个问题；与 Phase 0 基线逐行 diff 仅少一条 highlight.js 降级提示；源 md 1402→1403、html 1376→1377 |
| `git diff --numstat` | 真实内容变化 25 个已跟踪文件 + 2 个新增（新规范与其孪生）；其余 ` M` 规则卡内容 diff 为 0（EOL/过滤器噪声） |
| `git status --porcelain -- CLAUDE.md .cursorrules .clinerules .opencode .zcode` | 无输出（其他 AI 配置文件字节未变） |

孪生生成用 `scripts/docs/build_docs_site.js` 的 scoped 副本（`KHY_DOCS_ROOT` +
`KHY_DOCS_ALLOW` 白名单），只写 12 个允许路径，`docs/19_资产/site/nav-data.js` 与
`dead-links.json` 未被改写；`NODE_PATH` 指向原工作区的 `node_modules` 以获得
`highlight.js`，避免产出降级 html。

### 5.4 主提交

本阶段拆为两笔同阶段提交（不含跨阶段改动）：

| 提交 | 内容 | 文件数 |
|---|---|---|
| `270ba2d4` `docs(phase-2): 精简 AGENTS 并迁移规范正文`（正文保留原任务名 `phase-2: 精简 AGENTS.md，迁移真源到既有规范`） | AGENTS、新建规范、登记表、五份规范正文、五张规则卡、生成器 | 15 |
| `d46622aa` `docs(phase-2): 同步生成 12 份受影响文档孪生` | `docs/html/` 镜像树产物 | 12 |

拆分原因：单笔 27 个改动集触发 `SECURITY-001`（`check-change-safety.js` 的
`ERROR_CHANGED_FILE_COUNT=20`，无 env 覆盖）阻断 pre-commit；按该守卫自身的建议
「reduce the blast radius or split」，把语义文件与派生孪生分两笔，均在 Phase 2 内。

## 6. Phase 3 记录（部分完成）

### 6.1 改动前的事实（只读调查）

- `ensureJwtSecret` 的解析顺序是 env → canonical `.env` → 生成并写回；**生成从不失败**。
- 生产模式此前**永远不因缺 `JWT_SECRET` 拒启**：`server.js:95` 先自生成密钥，
  `server.js:123-126` 的 `validateRequiredEnv` 这时只看到一个已生成的值。
  三个调用点（`server.js:104`、`src/services/daemonEntry.js`、
  `scripts/ai-manage-daemon.js`）都用 `catch` 吞掉异常，异常也传不出去。
- 默认管理员由 `src/services/credentialGenerator.js` 在首启时幂等创建：
  用户名 env `KHY_ADMIN_USERNAME` > 首登自定义 > OS 用户名；口令 = 机器指纹 + 随机熵；
  明文只写一次到 `<数据目录>/T1-domains/secrets/credentials/default-admin.json`
  （`dataHome.js:91` 把 `credentials` 映射到 T1 档；实测路径见 6.3 启动探针），
  数据库只存 bcrypt 哈希；`KHY_ADMIN_PASSWORD` 设置时纯 env 模式，不写凭据文件。
- 同一条链上另有硬编码口令回退（`adminService.js:21`），不属本阶段改动，记 D-3-1。

### 6.2 改动清单

| 文件 | 改动 |
|---|---|
| `runtime/node/backend/src/bootstrap/ensureAuthSecret.js` | 新增 `_isProductionMode()`（`NODE_ENV=production` 或 `KHY_OS_MODE=true`）与带 `code='JWT_SECRET_MISSING'` 的 `_refusal()`；生产模式下 env/文件缺失或过短直接抛出，不再自生成；开发模式行为不变 |
| `runtime/node/backend/server.js` | `catch` 只重抛 `JWT_SECRET_MISSING`，其余仍走 `validateRequiredEnv` 兜底 |
| `runtime/node/backend/src/services/daemonEntry.js` | 同上，拒启错误不再被 `skipped` 日志吞掉 |
| `runtime/node/backend/scripts/ai-manage-daemon.js` | 同上 |
| `runtime/node/backend/tests/ensureAuthSecret.test.js` | 环境保存/恢复扩展到 `NODE_ENV`、`KHY_OS_MODE`；新增 4 条生产边界用例 |
| `README.md` | 新增「生产环境必改的 3 个变量」（`NODE_ENV` / `JWT_SECRET` / `KHY_ADMIN_PASSWORD`）、拒启边界与默认管理员落点；「管理页登录」的凭据路径改为实测落点 |

未动：OS keychain、`~/.khyquant` 目录结构、`publish-dual.sh`、任何真实 `.env`/凭据文件。

### 6.3 验证

复现前（`D:/Temp/probe-jwt-before.js`：生产 + 无密钥，临时 `KHY_ENV_FILE`）：

```
[log] JWT_SECRET 缺失，已自动生成强随机密钥并写入 …\khy-jwt-probe-lDonBE\.env（重启后保持，登录态不失效）
OUTCOME: resolved, source=generated, len=64
ENV_FILE_WRITTEN: true
```

改后同一模块的四场景（`D:/Temp/probe-jwt-after.js`）：

| 场景 | 结果 |
|---|---|
| `NODE_ENV=production` 且无密钥 | `threw code=JWT_SECRET_MISSING envFileWritten=false` |
| `KHY_OS_MODE=true` 且无密钥 | 同上 |
| 生产 + 注入 64 位密钥 | `resolved source=env len=64 envFileWritten=false` |
| 开发模式且无密钥 | `resolved source=generated len=64 envFileWritten=true`（自愈保留） |

| 命令 | 结果 |
|---|---|
| jest `tests/ensureAuthSecret.test.js`（NODE_PATH 指向原工作区 `node_modules`） | 9/9 通过（原 5 + 新 4） |
| `NODE_ENV=production node server.js`（无密钥，PORT=44991，临时 env/data 目录） | RC=1；stderr 为中文拒启消息 + `code: 'JWT_SECRET_MISSING'`，调用栈指向 `server.js:95` |
| `NODE_ENV=production node -e "require('./src/services/daemonEntry.js')"`（无密钥） | RC=1；同一错误，未开始监听 |
| `NODE_ENV=production node server.js` + 注入 64 位密钥（PORT=44993） | 2s 后 `GET /health` → `{"status":"ok",...}`；随后 SIGTERM 停止（RC=143） |
| `node scripts/ci/check-agent-rules.js --changed` | RC=0，5 个文件无违规 |

所有探针/启动都用临时 `KHY_ENV_FILE`、`KHY_DATA_HOME`、`KHY_APP_HOME`，未读写真实
`.env` 或凭据；启动时自动创建的管理员凭据落在临时目录内，随目录清理。

### 6.4 未覆盖（如实记录）

- CLI 走 `bootstrap/init.js` 的 deferred best-effort 步骤：该步骤契约是「失败不得拒绝」
  （`init.js:63-68`），所以生产缺密钥时 **CLI 不拒启**。CLI 不对外发 token，本阶段
  按「HTTP/daemon 入口拒启」收口；是否扩展到 CLI 见 D-3-4。
- `khy web` 拉起 `server.js` 子进程后，是否把非零退出如实回报给用户，未实测。
- `validateRequiredEnv` 保留原样（生产同一缺失会再报一条通用消息）；没有删除，
  避免影响其它环境检查项。

### 6.5 主提交

`bdb7e38c` `fix(phase-3): 生产缺 JWT_SECRET 时拒绝启动`（正文保留原任务名
`phase-3: fail-fast on missing JWT_SECRET, credential security docs`），6 个文件，
`SECURITY-001` 未触发（<8）。


## 7. Phase 4 记录（真实路径测试与 CI）

### 7.1 选点：为什么落在 `src/**` 而不是原计划的 `tests/**`

`runtime/node/backend/package.json` 有两条 node:test 入口：

| 脚本 | 命令 | CI 覆盖 |
|---|---|---|
| `test:node:src` | `node --test "src/**/*.test.js"` | `pr-gate.yml:641` 的 `src-suite-baseline`（blocking） |
| `test:node` | `node --test tests/**/*.test.js` | 无独立阻塞作业 |

原计划写 `tests/...`，实测后改落在 `src/**/*.test.js`：只有这条路径被现有阻塞作业
直接发现（`node -e fs.globSync` 已确认四个文件全部命中 glob），无需改 workflow。
jest 侧不会误收：`jest.config.js` 会忽略含 `require('node:test')` 的文件
（既有 `src/services/modelPricing.test.js` 是同样形态）。

### 7.2 新增文件与钉住的契约

| 文件 | 条数 | 钉住的行为 |
|---|---|---|
| `src/services/circuitBreaker.test.js` | 6 | OPEN 期间零下游调用 + `retryAfterMs`；半开探测成功回 CLOSED；探测失败退避翻倍并封顶；滑动窗口剔除旧失败；观察者回调与 `reset()`；`computeBackoffMs` 指数/封顶/步数上界 |
| `src/services/gateway/failover.contract.test.js` | 10 | 正常一次成功；5xx 退避序列；429 尊重 `Retry-After`；超时/网络码归类；401 一次即抛；换到下一个 provider；熔断零调用与半开恢复；`attempts: 999` 收敛到 `MAX_RETRY_ROUNDS`；abort 不调用下游 |
| `src/cli/router.parseInput.boundaries.test.js` | 8 | 空输入/裸 `khy`；双引号与单引号、未闭合引号；argv 数组与字符串同构；`--k=v` 与 `--k v`；`--` 终止符；短旗标取值/布尔；负数位置参数；中文别名；斜杠命令与 `flag` |
| `src/services/modelPricing.edges.test.js` | 9 | 精确条目优先；坏家族声明续查；flat/free 语义；负数 token 不夹取；非有限 token 归零；汇率注入；provider 精确键大小写不敏感；`priceCoverage` 逐态；非字符串入参收敛 |

### 7.3 验证记录（命令 + 原始读数）

1. 四个文件单独跑：

   ```
   node --test src/services/circuitBreaker.test.js \
     src/services/gateway/failover.contract.test.js \
     src/cli/router.parseInput.boundaries.test.js \
     src/services/modelPricing.edges.test.js
   # tests 33 / pass 33 / fail 0
   ```

2. glob 发现（CI 作业用的同一条 glob）：

   ```
   node -e "fs.globSync('src/**/*.test.js').filter(...)"
   → src/services/circuitBreaker.test.js
     src/services/modelPricing.edges.test.js
     src/services/gateway/failover.contract.test.js
     src/cli/router.parseInput.boundaries.test.js
   ```

3. 完整套件对照（同一台机器、同一 Node v22.18.0）：

   | 运行 | tests | pass | fail |
   |---|---|---|---|
   | 去掉四个新文件（基线） | 7146 | 7096 | 50 |
   | 含四个新文件 | 7179 | 7129 | 50 |

   增量恰为新增的 33 条，red 数不变；50 条 red 分布于 16 个既有文件
   （`vision.test.js`、`ToolExecutionPanel.test.js`、`clientApps/*`、`deepseekHarness.test.js` 等），
   与本阶段新增文件无关。注意：本机 `RC=1`，说明这个「blocking 基线」在本机不可复现为绿；
   CI 为 `ubuntu-latest`，未在 CI 环境复测，见 D-4-3。

4. CI 覆盖：`pr-gate.yml:641-671` 的 `src-suite-baseline` 在 `runtime/node/backend`
   执行 `npm run test:node:src`。本阶段**未改 workflow、未改锁文件**，YAML 无需重新校验。

### 7.4 未覆盖（如实记录）

- `src/services/gateway/ucbRouter.js` 仍无测试（本阶段未新增，属清单外）。
- 未在 Linux/CI 环境复跑；本机 50 条 red 与 CI 的关系未验证。
- 熔断器默认参数组合的锁定问题只做记录（D-4-2），未改实现。

### 7.5 主提交

`6e2f82ef` `test(phase-4): 补充网关切换与 CLI/计价边界测试`（正文保留原任务名
`phase-4: add unit tests for failover/circuit-breaker/CLI/pricing`），4 个文件、
+648 行；`SECURITY-001` 未触发（<8）。

## 8. Phase 5 记录（完成）

只新增 `scripts/release/verify-dual-channel.sh`；`publish-dual.sh` 一行未改。

### 8.1 侦察结论：两条渠道装的是同一份载荷

- npm 侧 `works/ship/npm/scripts/assemble.js:37-47` 与 pip 侧
  `scripts/release/assemble-pip-runtime.js:30-40` 都调用同一个
  `scripts/release/lib/runtimeStaging.js`，来源都是
  `entries/executables/modules/khy/bundle.mjs`，落点相对路径都是
  `runtime/khy/bundle.mjs`；差别只是 `bundledDir`：
  pip 为 `runtime/substrate/platform/khy_platform/bundled/`（wheel 内即
  `khy_platform/bundled/runtime/khy/bundle.mjs`），npm 为
  `works/ship/npm/bundled/`（tarball 内即 `package/bundled/runtime/khy/bundle.mjs`）。
  entries 数组各只有一条，故「共享载荷」当前就是**一个文件**。
- 两侧审计各看自己一半：`audit_pip_artifacts.py` 只审 pip 产物，
  `works/ship/npm/scripts/audit-purity.js:177` 只在自己包内要求
  `bundled/runtime/khy/bundle.mjs` 存在。没有任何一步把两个包放在一起比。
- 版本真源三处：pip 的 `dist-info/METADATA`（sdist 为 `PKG-INFO`）、
  npm 的 `package.json`、仓库 `pyproject.toml`。
- 真实产物路径：pip 在 `entries/pip/*.whl|*.tar.gz`
  （`BUILD-OUTPUTS.json` 的 `pip-dist`，`build-and-audit-pip-purity.sh:37`）；
  npm tarball 由 `build-executables.yml:195`
  （`npm pack works/ship/npm --pack-destination artifacts/package`）产出。
  默认自动发现按这两处走，找不到唯一候选才要求显式传参。

### 8.2 脚本行为

`bash scripts/release/verify-dual-channel.sh [--pip P] [--npm N] [--expect-version X.Y.Z]
[--no-repo-check] [--keep]`：

1. 解包到 `mktemp -d`（支持目录 / `.whl`/`.zip` / `.tgz`/`.tar.gz`），退出时清理；
2. 定位 pip 的 `*/khy_platform/bundled` 与 npm 含 `"@khy-os/khy-os"` 的
   `package.json`，取其同级 `bundled/`；
3. 版本三向核对 + 可选 `--expect-version`；
4. 两侧 `bundled/` 归一化到共同前缀后逐文件比清单与 sha256（缺 / 多 / 哈希不同）；
5. 关键入口 `runtime/khy/bundle.mjs` 两侧同哈希；npm `bin/khy.js`、
   pip `khy_platform/cli.py` 存在且非空；
6. 任何一项失败 → 逐条打印原因，`exit 1`；全部通过 → 「双渠道内容一致」`exit 0`。

只读：不写 `entries/`、`works/ship/npm`、`publish/`，不调用 `npm pack`、
不跑 `publish-dual.sh --dry-run`。

### 8.3 验证记录（模拟产物，原始读数）

夹具在仓库外 `/d/Temp/phase5-sim/`（pip 树 + npm `package/` 树，同一份
`bundle.mjs`，版本 1.2.2）。wheel 用 Windows bsdtar `--format=zip` 打包，
tgz/sdist 用 GNU tar 打包，均在本机可解。

| 用例 | 命令要点 | 结果 |
|---|---|---|
| A 正常（wheel+tgz） | `--pip khy_os-1.2.2-py3-none-any.whl --npm khy-os-1.2.2.tgz` | 5 条 `[OK]`，sha256 `8968a762…c999`，`RC=0` |
| B 正常（sdist+tgz） | `--pip khy_os-1.2.2.tar.gz` | 同上，`RC=0`（sdist 嵌套 `khy_os-1.2.2/` 与 `PKG-INFO` 被正确识别） |
| C 正常（目录模式） | `--pip piproot --npm npmroot/package` | `RC=0` |
| D 自动发现 | 模拟仓库根：`entries/pip/*.whl` + `artifacts/package/*.tgz`，无参数 | `RC=0`；两个候选同目录时 `RC=2` 且提示候选数 2 |
| E 哈希漂移 | npm bundle 追加一行 | `[FAIL] 共享载荷哈希不一致` + `[FAIL] 关键入口…哈希不同`（两个 sha256 全打），`RC=1` |
| F 版本漂移 | npm `version` 改 1.2.3 | `[FAIL] 两渠道版本不一致:pip=1.2.2 npm=1.2.3`，`RC=1` |
| G 多文件 | npm 侧加 `stray.txt` | `[FAIL] 共享载荷只在 npm 侧存在 1 个文件`，`RC=1` |
| H 缺关键入口 | 删 npm 侧 bundle.mjs | `[FAIL] 只在 pip 侧存在` + `[FAIL] 关键入口缺失:pip=有 npm=无`，`RC=1` |
| I 期望版本不符 | `--expect-version 9.9.9` | pip/npm 各一条 `≠ 期望`，`RC=1` |
| J 产物不存在 | `--pip …/nope.whl` | `[FAIL] 找不到 pip 产物`，`RC=1` |

另跑 `bash -n scripts/release/verify-dual-channel.sh`（通过）与
`--help`（打印头部说明，不再受行号漂移影响）。

### 8.4 发布附件落点（只说明，未改）

- `.github/workflows/dual-channel-release.yml:107` 生成
  `publish/payloads/`（`build-payload-assets.js`：源码快照 + markdown vendor，
  **不含 pip/npm 包体**）。
- 同文件 `:223-234`：`gh release view || gh release create`，然后
  `gh release upload "$TAG" publish/payloads/* --clobber`——这是唯一的附件上传点。
- npm 侧 `:143-149` 只用 `npm pack --dry-run` 得到一个**文件名**去签名，
  并不产出 tarball；`publish-dual.sh:338/348` 也只有 `npm publish`
  （`--dry-run` 与真实发布），全程不 `npm pack`。
- 因此「两渠道包体一致」目前**只在 PyPI/npm registry 上可见**，
  发布页附件里没有可对照的包体。若将来要把它接成门，最省事的挂点是在
  这两个包体都已存在时（`entries/pip/*` 与一次真实 `npm pack --pack-destination`
  之后、`gh release upload` 或 `npm publish` 之前）调用本脚本；
  本轮按要求只记录，未动 workflow。

### 8.5 主提交

`d06bf08c` `chore(phase-5): 新增双渠道归档内容校验`（正文保留原任务名
`phase-5: add dual-channel content verification script`），1 个文件、+291 行；
`SECURITY-001` 未触发。

## 9. Phase 6 记录（完成）

只读分析阶段：三篇 ADR 均已写入设计目录并登记索引，**没有改任何代码、版本号、
目录结构或凭据**。

### 9.1 三份 ADR

| 编号 | 文件 | 回答的问题 | 关键决策 | 待裁项 |
|---|---|---|---|---|
| `[DESIGN-ARCH-207]` | `docs/03_DESIGN_设计/DESIGN-ARCH/[DESIGN-ARCH-207] 版本单真源与构建期拷贝规范.md` | 三条版本轨道里谁是唯一源、谁是拷贝、拷贝发生在哪一步 | 每轨指定唯一真源；新增 `VERSION-REGISTRY` 登记 track/source/derived/guard/owner；未纳管版本先声明关系；构建期拷贝可复现、失败即红 | 3 |
| `[DESIGN-ARCH-208]` | `…[DESIGN-ARCH-208] 凭据密钥链迁移与主口令回退方案.md` | 五处凭据源的密钥从哪来、如何迁到 keychain、主口令忘了怎么办 | CMK 解析顺序 keychain → env → 主口令 → 拒绝（hostname 仅显式开关放行）；复用 v2 信封扩面；DPAPI 不引 keytar；迁移幂等可回滚；主口令 scrypt 包裹随机 CMK | 4 |
| `[DESIGN-ARCH-209]` | `…[DESIGN-ARCH-209] 产品范围裁剪与命名口径.md` | 谁算平台本体 / 独立项目载体 / 伴侣应用；同一实体叫什么；`~/.khyquant` 兼容多久 | 四档登记表；版本按档分层；命名三列固定（产品名 / kebab / snake）禁第四种；层级真源收敛到 `LAYERS`；`~/.khyquant` 三期兼容且**永不自动迁移** | 5 |

### 9.2 支撑 ADR 的实测读数（2026-11-12）

- **版本**：`scripts/ci/check-version-sync.js:38-82`（`VERSION_SPECS`）与 `:91-120`
  （`VERSION_GROUPS`）是三条轨道、10 处声明；G1 当前 `1.2.2`。守卫之外的 6 个可交付版本：
  `ai-frontend` 1.6.5、`khy-provider-hub` 0.1.0、`apps/khyos-desktop` 0.1.1、
  `khyos-markdown` 1.0.0、Flutter `pubspec.yaml:4` 1.1.17+2、`runtime/boot/kernel/README.md:3`
  v0.1.0 "Genesis"。
- **凭据**：`channelApiCrypto.js:41-51`（三个 env 名）与 `:48`（AES-256-GCM）、
  `:120`（key ring）、`:311`（`needsRewrap`）、`:323`（`reEncryptApiKey`）；
  `configSyncService.js:33-40` 的 KDF 只吃 `userId + hostname`，无秘密参与；
  `oauthTokenStore.js` 走 `security` / `secret-tool`，win32 落文件；`cliAuthService.js` 用 PBKDF2。
- **范围与命名**：`check-repo-layout.js:111-121`（`LAYERS`）与物理树一致；
  `[DESIGN-LAY-005]` §一 L0–L6 表仍写 `software/`（目录已不存在）；
  `modules.json:48` 的 id 是 `khy-quant`；四种写法命中文件数 `khyquant` 823 /
  `khy-quant` 152 / `khy_quant` 44 / `khyQuant` 1（范围 runtime/delivery/works/ship/scripts/docs，
  排除 `node_modules`、`.git`、`docs/html`）。
- **数据家**：`~/.khyquant` 命中 `runtime/node/backend/src` + `runtime/substrate` 191 个代码文件、
  `docs/` 227 篇、`delivery/` + `apps/` 38 个文件；`utils/dataHome.js:1-32` 已承诺
  「只选择、绝不移动」，`:148-167` 是唯一合法旧数据读入口，`:720` `getAppHome`，
  `khy storage migrate`（`cli/handlers/storage.js:297` 起）只搬盘且可 `--rollback`。
- **发布链（D-6-1 的事实基础）**：`works/ship/build/` 在 `HEAD` 里 **0 个文件**，
  根 `.gitignore:10` 的 `build/` 把它忽略，`:12-17` 的 `!` 例外只写了旧路径 `packaging/build/`；
  而 `dual-channel-release.yml:97-98` 直接调 `works/ship/build/*.js`。

### 9.3 验证记录（命令 + 原始读数）

- **索引完整性**：`node scripts/ci/check-repo-layout.js --json`
  的 `docs-index-complete` 由 **3 → 0**（先在 `00_INDEX_设计-分类索引.md` 登记，再按守卫的
  「就近索引优先」规则在 `DESIGN-ARCH/00_INDEX_DESIGN-ARCH-总目录.md` 补齐）；
  `docs-index-delegated` 506 → 509。其余计数与基线同：`dangling-task` 101、
  `cross-layer-require` 37、`extension-id-hardcode` 1、`domain-direction` 199；
  `functional-unit` 272（基线 290）、`entry-buffer` 2405（基线 2470），均为下降。
  RC=1 的两个 error 是**工作树既有未跟踪物**：`root-shadow-dir`（`.khyos`）与
  `layer-registry`（`vibe_images`），非本阶段引入。
- **孪生生成**：scoped 构建器（`KHY_DOCS_ROOT` + 分号分隔 `KHY_DOCS_ALLOW` +
  `NODE_PATH` 指到原工作区 `highlight.js@11.12.0`）。读数：生成 1406 页、只写回 5 份
  （3 份 ADR + 2 份索引），未触碰 `nav-data.js` / `dead-links.json`。
- **`docs:verify`**：绝对读数 **50**（Phase 0 基线 49 = 35 缺孪生 + 14 断链）。
  本阶段新增失败**仅 1 条**：ADR-207 的自动「上一篇」指向 ADR-206，而 ADR-206 的孪生
  属基线缺件；新增三份孪生同时使缺件数下降 3。绝对值仍上升，是因为 Phase 0 之后
  其它工作流新增的文档（`LAY-009`、`RESEARCH-028`、若干 README）也缺孪生——非本阶段改动。
  未批量重生 `195–206` 共 12 份孪生：属「发现不执行」范围（D-6-5）。
- **Emoji 守卫**：`node scripts/ci/check-no-emoji.js --changed` 扫描 **0 个文件**
  （未跟踪新文件未被纳入），**不构成有效验证**，如实记录。

### 9.4 有意未做（边界）

- 未改 `works/ship/build` 入仓问题（D-6-1）、未收敛三份层级文档（D-6-2）、
  未把 `configSyncService` 的 KDF 换成真密钥（D-6-3）——三件都已记录，均越出本阶段。
- 未生成 `195–206` 的 12 份缺失孪生，未用 `--update-baseline` 压任何守卫。

### 9.5 主提交

`a5a58004` `docs(phase-6): 提交版本凭据与范围命名三份 ADR`，10 个文件、+890/−4；
pre-commit 通过（7 条软著 WARN 与既有 S1 观察者档一致），未触发 `SECURITY-001`。

### 9.6 清单外发现（[DISCOVERIES](DISCOVERIES.md)）

| 编号 | 一句话 | 优先级 | 与既有条目的关系 |
|---|---|---|---|
| D-6-1 | `works/ship/build/` 从未入仓，四处旁证（`.gitignore` 豁免旧路径、workflow 直调、`clean.js` 文案、`buildRootGuard` 注释） | P0 | 同 D-0-2，本条只补证，不另计 |
| D-6-2 | 三份「单一真源」层级文档互相冲突，`software/` 已不存在 | P1 | — |
| D-6-3 | `configSyncService` 的 KDF 只有 userId + hostname，无秘密参与 | P1 | 与 ADR-208 同一问题的另一面 |
| D-6-4 | AGENTS「数据存储位置」把 `~/.khyquant` 写成用户级落点，与 `dataHome.js` 默认不符 | P2 | 由 ADR-209 D5 定口 |
| D-6-5 | ADR 195–206 共 12 份缺孪生，自动 prev/next 变断链（解释 `docs:verify` +1） | P2 | — |

## 10. 第二轮：排名修复与 ADR 安全落地（2026-11-12）

第一轮（§3–§9）按阶段推进；第二轮按「收益 ÷ 代价」排序逐项修，先把排名清单做完，
再落 ADR-207/209 中不需要人造密钥与真实数据迁移的部分。下表只写实测读数，
没跑通的步骤如实标注。

### 10.1 提交清单

| # | 提交 | 标题 | 条目 | 规模 |
|---|---|---|---|---|
| 1 | `3bae0040` | fix(admin) 管理员口令回退改为仅 env 或已初始化凭据 | D-3-1 | 3 文件 +111/−9 |
| 2 | `8d8f7613` | fix(build) 入仓 works/ship/build 构建脚本并修正迁移后路径 | D-0-2 / D-6-1 | 8 文件 +923 |
| 3 | `c5124630` | fix(tooling) 规则卡校验忽略行尾差异，消除 97 份假红 | D-2-4 | 2 文件 +29/−1 |
| 4 | `d5bc977c` | fix(gateway) 熔断器半开探测成功后释放槽位，默认参数可达 CLOSED | D-4-2 | 2 文件 +48 |
| 5 | `70a0718a` | fix(release) 双渠道载荷校验接入上传前，pip 产物改读 entries/pip | D-5-1 | 1 文件 +40/−7 |
| 6 | `6b27a209` | fix(daemon) 两个守护入口补上与 server.js 同一条环境校验 | D-3-5 / D-3-4 | 3 文件 +71 |
| 7 | `8edefb83` | docs(repo) 订正文档漂移——10 个版本真源、方案 P 路径与镜像来源 | D-0-1 / D-0-4 / D-0-5 / D-2-1 / D-3-2 | 3 文件 +76/−67 |
| 8 | `1e3fd5a2` | fix(config-sync) 配置同步改用真实根密钥并迁移历史密文 | D-6-3 | 2 文件 +309/−26 |
| 9 | `e1be0faf` | docs(registry) 落地 ADR-207/209 的版本轨道与产品范围登记表 | ADR-207/209 §5 步骤 1 | 5 文件 +252/−36 |
| 10 | `3c8c028d` | test(flagregistry) 壳文件断言忽略行尾差异，CRLF 检出不误报 | D-4-3 复核 | 1 文件 +3/−1 |

**逐条验证读数**（与上表同序）：

1. `3bae0040` —— `adminService.auth.test.js` 3 例通过；既有惰性 data-home 用例改用测试口令后同绿；
   口令比较改用 `timingSafeEqual`。
2. `8d8f7613` —— `git ls-files works/ship/build` = 7 项；4 个脚本 `node --check` 通过；
   `pack-executable.js` 无参运行到达 `Specify --module <id> or --all`（证明 ROOT 与 modules.json 解析正确）。
3. `c5124630` —— `node --test scripts/tests/check-rules-registry.test.js` 16/16；
   `scripts/ci/check-rules-registry.js` RC=0（此前同一工作树报 97 份）。
4. `d5bc977c` —— 8/8 通过；变异对照（删成功分支的槽位释放行）新用例转红，恢复后全绿。
5. `70a0718a` —— `bash -n` 通过；`verify-dual-channel.sh` 目录模式三态：一致 RC=0、载荷漂移 RC=1、
   版本不符 RC=1；`npm pack` 段本机无 npm，未端到端跑，失败方向是中止发布。
6. `6b27a209` —— `daemonEntryEnv.test.js` 2/2；变异（去掉 `validateRequiredEnv` 调用）后
   子进程不再退出 1，用例转红。
7. `8edefb83` —— `check-version-sync` 三轨 10 源 exit 0；README 默认命令改回官方 PyPI，
   镜像降为显式 opt-in。
8. `1e3fd5a2` —— `configSyncServiceKdf.test.js` 11/11；变异（禁用读时迁移调用）1 红 10 skip，
   恢复字节一致后 11/11。
9. `e1be0faf` —— ruleguard commit 档 14/14 执行器、8 违规 0 阻断；软著 7 WARN 0 error。
10. `3c8c028d` —— 该文件 3/4 通过；余下 1 条是既存棘轮越界，见 10.5。

每次提交都经 `D:/Temp/khy-hooks-audit` 转发的 pre-commit / commit-msg，未改任何持久 Git 配置，
未 push、未打 tag、未发布。

### 10.2 D-0-3 是假阳性：`--rehearse` 不是「不发布」

原条目从 workflow 的一行推断「tag 发布恒带 `--rehearse`，所以正式包永不产出」。读被调脚本后实测相反：

- `scripts/release/publish-dual.sh:101-106`：`--rehearse` 的语义是「LIVE 发布时，对即将上传的同一批产物
  先跑一次渠道自检（`twine check` / `npm publish --dry-run`），失败即中止，通过再真发」。
- `:351-360`（pip）与 `:374-383`（npm）：两个渠道都是「rehearse 通过 → `twine upload` / `npm publish` 真发」。
- 真正「不上传」的是 `--dry-run`，而 workflow 没有用它。

结论：不改代码。教训记在此处——判发布链语义必须读脚本实现，不能只看调用行；
原条目缺的正是「先读被调脚本」这一步。

### 10.3 D-3-4 实测边界：为什么只统一 daemon 入口，不动 CLI

| 场景 | 实测 |
|---|---|
| 生产缺 `JWT_SECRET`，`khy --version` | RC=0，正常可用（离线命令不该被启动校验卡住） |
| 生产缺 `JWT_SECRET`，`node server.js` | RC=1，打印中文拒启原因 |
| 生产缺 `JWT_SECRET`，`khy server start` | 如实打印子进程 exit code 与错误首行，不假装成功 |

因此本轮只把 `daemonEntry.js` 与 `scripts/ai-manage-daemon.js` 拉到与 `server.js` 同一条校验线上，
CLI 的 deferred best-effort 契约不动。把「缺密钥也不许任何命令可用」当修法，会拿离线可用性换一致性。

### 10.4 configSync 根密钥：做到哪、没做到哪

已做（`1e3fd5a2`）：

- 密钥来源改为 `KHY_CONFIG_SYNC_SECRET`（主）+ `KHY_CONFIG_SYNC_SECRET_PREVIOUS`（退役环）；
  `KHY_REQUIRE_CONFIG_SYNC_SECRET=1` 时拒绝弱回退；仍无任何来源时按旧 hostname 派生，并打一次 WARN。
- 新信封 `v2:iv:tag:ct`，PBKDF2 迭代 100000，盐只含 userId（旧版把 hostname 掺进盐，
  同一用户换机后解不开）。
- 旧 `v1` 三段落仍可读（`decryptWithMeta` 返回 `legacy:true`），读到即逐行重包为 v2；
  重包失败不影响本次读取。

未做（属 ADR-208 的 CMK / 钥匙串 / 主口令，需在真实安装上批准一次密钥引入与数据迁移）：
统一 `credentialKeyService`、Windows DPAPI 适配、`api_keys.json` 纳信封、主口令包裹 CMK。
本轮也**没有**把默认路径改成「无密钥即拒启动」——那会让现有便携安装升级后读不到旧配置。

### 10.5 D-4-3 复核：本机 50 条基线红是「缺依赖树」，不是 50 个真缺陷

第一轮 §7.3 的 50 red / 16 文件，是在隔离工作树**没有 `node_modules`** 的条件下测的。
本轮为跑 jest 在工作树内建了指向便携安装 `node_modules` 的 junction（已被 gitignore，不入仓），
同一条 `node --test "src/**/*.test.js"` 读数变为：

| 运行 | tests | pass | fail |
|---|---|---|---|
| 第一轮（无依赖树） | 7146 | 7096 | 50 |
| 本轮（依赖树可解析） | 7394 | 7392 | 2 |

多出的 248 条是此前因加载失败而静默缺席的用例回来了。剩余 2 条已逐条判定：

1. **CRLF 假红**（`src/utils/flagRegistry/index.test.js:26`）：已按 10.1 第 10 条修复，
   该文件现为 3/4。
2. **D3→D1 反向边棘轮 36 > 35**：越界边是 `src/constants/prompts.js` 里
   `require('../services/unknownProblemHandler')`，`-S` 定位到 2026-10-04 的 `bc43302f`，
   已确认它是基线 `4424c00d` 的祖先；`git diff 4424c00d..HEAD -- src/utils src/constants`
   对 `.js` 为空。**不放宽上限、不删边**——由该文件维护者决定消边还是提请调整棘轮。

结论修正：§7.3 的「阻塞作业在本机不可复现为绿」应读作「本机缺依赖树时不可复现」。
现在本机（有依赖树）与 CI（装依赖后）只差这 1 条既存越界。

### 10.6 ADR-207/208/209 落地状态

**207 版本单真源 · 部分落地**

- 已落地：`docs/10_规范/registry/VERSION-TRACKS.json` —— G1/G2/G3 各标唯一 `source` 与 `derived` 副本，
  另登记 6 个未纳管可交付版本的**关系**（`independent` / `product-version`）。
  **不登记数值**，数值真源仍是各文件本身。
- 未落地：校验器未建——新增拦截型机制须先按 `PROCESS-008` 登记 S1，属人决定。

**208 凭据密钥链 · 仅一环**

- 已落地：D-6-3（配置同步根密钥与旧密文迁移，见 10.4）。
- 未落地：CMK、DPAPI、主口令、`api_keys.json` 纳信封——需先在真实安装上批准一次密钥引入与迁移。

**209 产品范围与命名 · 部分落地**

- 已落地：`docs/10_规范/registry/PRODUCT-SCOPE.json` —— A/B/C/D 四档 12 项
  （`tier` / `path` / `versionSource` / `owner`）、命名三列与禁用变体、
  `~/.khyquant` 三期兼容与三条硬约束。
- 未落地：范围校验器未建；`[DESIGN-LAY-005]` §一 表与 `[DESIGN-ARCH-068]` 的真源收敛属编辑裁决
  （ADR-209 §8 待裁 3）。

两份登记表只登记「位置与关系」，不复制任何值——避免制造第二真源（`LAYOUT-008`）。
ADR 正文的状态行没改：改状态会连带它们的孪生，而这两篇仍是「待评审」。

### 10.7 孪生处理（本轮提交里只有 4 份 html）

- 改 `PROGRESS.md` 与 `DISCOVERIES.md` 会连带它们的 html 孪生；本轮提交的孪生只有 4 份：
  登记表那次 2 份（`OPS-MAN-013`、registry 索引）+ 本记录 2 份，行尾统一为仓库的 CRLF。
- 全量重建生成器会把另外 1377 份**别的车道的陈旧孪生**写成新内容（`nav-data.js` /
  `dead-links.json` 随之变），这些不属于本批次，一律恢复为 HEAD、不纳入提交；
  26 份新生成的孤儿孪生（含 `[DESIGN-ARCH] 195–206`）移入临时目录，未提交。
- 因此 `docs:verify` 的基线缺件仍在（本次读取：源 Markdown 1406 / 生成 HTML 1381），属 D-6-5。

### 10.8 残余风险与待裁

- `works/ship/npm/bundled/runtime/khy/bundle.mjs` 是发布用快照，仍含**修复前**的管理员口令回退逻辑；
  下一次发布构建再生才生效（`3bae0040` 正文已注明，未手改生成物）。
- 本机仍有 1 条红（D3→D1 棘轮越界，见 10.5 第 2 点），所以「本机全绿」这个说法不成立。
- ADR-207/208/209 的待裁项原样保留：桌面/移动是否并入轨道、内核版本唯一位置、
  文档真源收敛、`~/.khyquant` 兼容期长度、主口令强度策略。

## 11. 恢复入口

1. 读本文件与 [DISCOVERIES.md](DISCOVERIES.md)；第二轮处置结论见 §10 与 DISCOVERIES 末节。
2. 在隔离工作树执行 `git status --porcelain`、`git log --oneline -5`，核实上次主提交 SHA。
3. 从「阶段状态」表中第一个未完成阶段继续；不重复主提交，不重放推送。
