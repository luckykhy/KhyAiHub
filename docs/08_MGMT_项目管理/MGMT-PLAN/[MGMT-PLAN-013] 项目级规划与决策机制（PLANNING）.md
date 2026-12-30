# [MGMT-PLAN-013] 项目级规划与决策机制（PLANNING）

> 生效日期：2026-12-24　｜　复核节奏：每两周一次 + 每个里程碑收口时一次
> 定位：**当前两周可执行**的项目级规划入口，不是愿景文档；新增/修改功能前先读本文、再答 [`[MGMT-PLAN-014] 开发前自检清单模板`](<[MGMT-PLAN-014] 开发前自检清单模板.md>)。
> 冲突裁决：`PROGRESS.json` / `BUGS.json` > `docs/` 设计规范 > 本文。本文与真源冲突时，以真源为准并立即修订本文。

## 与既有真源的分工（不要重复造账本）

| 关心什么 | 真源 | 本文的角色 |
| --- | --- | --- |
| 任务状态、租约、下一步 | `core/works/record/ai/hq/PROGRESS.json`、`ROADMAP.md` | 只放两周切片，不重抄全部任务 |
| Bug 状态与验证备注 | `core/works/record/ai/hq/BUGS.json` | 只列本周期要关闭的 Bug |
| 能力唯一实现位置 | `docs/10_规范/registry/FEATURE-OWNERSHIP.json` | 架构约定的判据来源 |
| 规则与守卫 | `docs/10_规范/registry/RULES-REGISTRY.json`、`AGENTS.md` | 不复制规则正文 |
| 设计语义 | `docs/03_DESIGN_设计/`、`docs/10_规范/` | 模块边界与依赖以设计文档为准 |
| 技术决策 | `docs/03_DESIGN_设计/ADR/`（[ADR 总目录](../../03_DESIGN_设计/ADR/00_INDEX_ADR-总目录.md)） | 本文只定义机制与索引 |
| 本周期规划与复盘 | 本文 | 唯一入口 |

**维护方式**：任务状态变化走 `khy hq task set`，不要手改 `PROGRESS.json`；本文只在规划/复核节点改（里程碑起止、范围变化、复盘），不在每次提交后改。

---

## 1. 项目全景

### 1.1 一句话定位与核心用户

- **一句话**：Khy OS 是面向中文 AI 重度用户的本地优先「AI 主机」——一个终端接入多家 AI 订阅，自动容错与省钱，并可通过桌面、网页、手机与微信随时使唤（定位代码真源：`core/runtime/node/backend/src/constants/positioning.js`，语义真源 `[INIT-PRD-004]`）。
- **核心用户**：手里有 2~5 家 AI 订阅、成本敏感的超级个体与中文开发者；其次是自托管/团队部署者，以及接入平台的独立项目用户（khyquant）。
- **核心场景**：
  1. 终端/桌面里让 Agent 跑真实任务（工具循环、多模型网关、会话/记忆/时间线）。
  2. 手机扫码配对后远程对话、看任务、收通知、传文件、同步剪贴板（M1 跨端）。
  3. Web 管理端与 `ai-backend` 做配置、会话、插件/技能/工作流管理。
  4. `khyquant` 作为独立项目连接 Khy OS 使用（不在本仓内做平台服务副本）。
  5. 通过 PyPI/npm/便携包/容器分发，守卫与发布脚本保证一致交付。

### 1.2 功能模块清单（现有 / 待做 / 不做）

| 模块 | 真源 / 入口落点 | 状态 | 上游依赖 | 被谁依赖 | 本周期边界 |
| --- | --- | --- | --- | --- | --- |
| 核心运行时 / CLI / TUI | `core/runtime/node/backend/bin/khy.js`、`src/cli/`、`src/cli/tui/` | 现有 | services、constants | 全部端与用户 | 只修缺陷与已有任务；不新增命令面（棘轮已满） |
| AI 网关 | `src/services/gateway/aiGateway.js` + `adapters/` | 现有 | `serviceDefaults.js`、供应商适配器 | CLI/TUI、桌面、Web、手机 | 正本唯一；`ai-backend` 同名文件为 `forbidden` |
| Agent 工具循环 / 上下文 | `src/services/tool/`、`toolUseLoopCore.js`、`context*`、`prompt*` | 现有（拆分中 T-020/T-021） | 网关、记忆、时间线 | CLI/TUI、桌面 | 只做分批拆分，不做大爆炸重构 |
| 时间线 / 会话 / 消息中心 | `src/services/timeline/timelineStore.js`、`src/services/messageCenter/`、`conversationStore.js` | 现有且活跃 | SQLite、dataHome、`processWorkflow.js` | TUI、桌面、手机、跨端链路 | 单一状态源；两端只做投影（ADR-0004） |
| 跨端设备链路 | `src/services/crossPlatform/ws/`、`webRemoteControl/`、`bridge/`、`src/cli/handlers/mobile.js` | 进行中（M1 F-01..F-06） | 时间线、消息中心、`serviceDefaults.js`、设备签名 | 桌面 host/renderer、手机 APK | 只收口 M1；F-07 及以后不做 |
| 记忆 / RAG | `memoryBridge.js`、`memdir/`、`memoryEngine/`、`ragRetrievalService.js` | 现有 | dataHome、SQLite | Agent 循环 | 只修缺陷与既有任务 |
| Web API / 管理 daemon | `core/runtime/node/backend/src/routes/`、`server.js`；`core/runtime/node/ai-backend/` | 现有 | services、独立版本轨 G2 | Web 前端、桌面、Docker 部署 | 不新增并行入口；跨入口复用服务 |
| 桌面端 | `desktop/`（`src/main`、`src/preload`、`src/renderer`、`src/host`、`src/shared`） | 现有且活跃（有未提交批次） | 后端服务/IPC、时间线契约 | 终端用户 | M1 UI 收口；渲染层不直读数据库 |
| Web 管理前端 | `web/ai-frontend/`（Vue 3 + Vite） | 现有 | Web API / `ai-backend`、`@khy/ui-shared` | 浏览器用户 | 不承载业务状态机；改 UI 走既有 API |
| 手机端 APK | `apk/khy-os-client-app/`（Flutter + Android 原生） | 进行中（M1） | 设备链路、消息中心、配对接口 | 手机用户 | F-01..F-06；不做串流/反向控制/Relay |
| khyquant | `core/delivery/channel/khyquant/` | 独立项目 / 随包分发 | 通过 API/CLI 接入 Khy OS | 量化用户 | 本周期不动；禁止复制平台服务进其目录 |
| 平台启动器 / 共享包 | `core/runtime/substrate/platform/khy_platform/`、`packages/{shared,ui-shared,plugin-sdk,core}` | 现有 | — | 启动链、两个前端、插件 | 版本轨道 G2/G3 保持一致；不手改 `__init__.py` 版本 |
| 内核 | `core/runtime/boot/kernel/` | 现有 / 孵化 | — | 无（非关键路径） | 本周期不做 |
| 打包 / 发布 / 守卫 | `core/works/ship/`、`core/scripts/release/`、`core/scripts/ci/`、`core/scripts/ruleguard/` | 现有 | 所有模块 | 所有交付 | 只修使能项；不改门强度、不做绕过 |
| 文档 / 任务面 | `docs/`、`core/works/record/ai/hq/`、`core/scripts/docs/` | 现有 | — | 所有协作者 | 本机制落点；新增 docs 同步索引 |

**依赖方向（只允许箭头方向）**：

```text
TUI / 桌面 renderer / Web 前端 / 手机 UI（渲染层）
        │ 只消费数据契约与投影
        ▼
desktop main/host · Web API · CLI handler · ai-backend（适配/入口层）
        ▼
backend services（逻辑层：gateway / timeline / messageCenter / tool loop / crossPlatform）
        ▼
utils · constants/serviceDefaults.js · contracts · 数据目录（数据层：SQLite / dataHome / 文件）

core/delivery/channel/khyquant（独立项目）── 仅经 API / CLI / 契约接入，不反向依赖平台内部副本
core/scripts/ci · core/scripts/release · core/scripts/ruleguard ── 横切所有模块（只校验，不承载业务逻辑）
```

**待做（本周期仅这些）**：M1 跨端 F-01..F-06 收口与验收；`BUG-029` 复验关闭；规划/ADR 基线落盘；重复实现盘点；monorepo 阶段 2 规划文档；交付基线缺口核对。
**不做（本周期明确不做）**：

1. F-07 串流、F-08 反向控制、F-09 Relay、F-11 桌面投手机、F-12 敏感权限、F-13 统一更新（M2/M3，先等 `FEATURE-CHECKLIST.md` §5 的待拍板项）。
2. 新增 CLI 命令 / 别名 / handler / 规则（交付面棘轮已满，先退役再新增）。
3. 新增常驻服务、端口、协议帧或存储 schema 而不补 ADR 与登记。
4. 大爆炸重构 `replSession.js` / `toolUseLoopCore.js`（只按 T-020/T-021 分批）。
5. 内核新功能、khyquant 新功能。
6. `khyquant` 目录内新增平台服务副本。
7. 仓库根新增说明文档或扩张根白名单（ADR-0005）。
8. 未经人批准的 MINOR/MAJOR 版本递增、push、force-push、直推 Gitee。

> **2026-12-29 漂移说明（不改写上文历史结论）**：工作树 `FEATURE-CHECKLIST.md` §6 已记录 F-07~F-12 在 M1 后续批次落地，与上文「F-07 及以后不做」不一致；以 `FEATURE-CHECKLIST.md` §6 的验收状态为准，待 M1 账本对齐时补录。另：新增方向「手机端 AI 开发与交付终端（Khy Mobile Studio）」见 [ADR-0006](../03_DESIGN_设计/ADR/ADR-0006-手机端项目工作区与双端连接契约.md)，已按用户 2026-12-29 指示实施 P1（本机项目工作台/隔离预览/项目工具，含 PZ261A 真机黄金路径验收）、P2（双向同步执行+UI、`dev:session.*` 租约/交接、`remoteApproval` 强制）与 P3 PC Capacitor 构建宿主+手机入口及安装校验（真机跨端同步/构建未实测）；不新增 CLI 命令/别名/handler/端口，新协议帧 `dev:*` 走既有设备链路并已登记 `FEATURE-OWNERSHIP.json`。

---

## 2. 架构约定

### 2.1 目录结构与分层职责

顶层层级以 `core/scripts/ci/check-repo-layout.js` 的 `LAYERS` 名册为准（`[DESIGN-LAY-005]`）：

| 层 | 路径 | 只做什么 | 禁止什么 |
| --- | --- | --- | --- |
| L0 kernel | `core/runtime/boot/kernel/` | 手写 C 内核 | 业务逻辑 |
| L1 platform | `core/runtime/substrate/platform/` | Python 启动器；共享包 `@khy/shared`、`@khy/ui-shared`、`@khy/plugin-sdk`、`@khy/core` | 业务服务、端特定逻辑 |
| L2 backend | `core/runtime/node/backend/`、`core/runtime/node/ai-backend/` | CLI/TUI、Web API、服务、网关、跨端链路 | 渲染；重复实现已登记能力 |
| L3 desktop | `desktop/` | Electron main/preload/renderer/host | 渲染层直读数据库/状态文件；第二套状态机 |
| L4 delivery | `core/delivery/channel/{web,khyquant,mobile}`、`core/delivery/extension/` | 各端 UI、渠道打包载体、扩展 | 平台服务副本；跨层反向依赖 |
| 横切 | `docs/`、`core/scripts/`、`core/works/ship/`、`core/works/record/`、`works/data/` | 文档、守卫、发布、任务账本、本机数据 | 把 `works/data/` 提交；在根造临时目录 |

**三层职责（所有端同一口径）**：

| 层 | 职责 | 典型位置 | 约束 |
| --- | --- | --- | --- |
| 数据层 | 持久化、状态真源、协议事实 | `src/services/timeline/`、`messageCenter/`、`crossPlatform/ws/`、`dataHome`、SQLite | 写状态只走服务/CLI/API 正门；叶子失败返回 `{ok:false,error}` |
| 逻辑层 | 业务规则、推导、编排 | `src/services/**`、纯叶子模块、`src/shared/` 契约 | 无 IO 的纯函数优先；跨模块走契约或 port，不直接 require 渲染层 |
| 渲染层 | 展示、投影、输入收集 | `src/cli/tui/`、`desktop/src/renderer/`、`ai-frontend/src/{views,components}`、`mobile/lib/ui/` | 不重新推导后端状态；不直连数据库；不为同一事实建立第二份状态源 |

### 2.2 命名规范

- JS：2 空格、单引号、分号；camelCase；CommonJS + `'use strict'`；Python：snake_case；面向用户字符串中文；代码注释英文（只写为什么）。
- 任务/Bug：`T-XXX` / `BUG-NNN`；文档：`[阶段-类型-序号]`（如 `[MGMT-PLAN-013]`）；决策：`ADR-NNNN-<slug>.md`。
- 新 CLI 命令：`aliases.js` + `handlers/` + `router.js` 三步；新 AI 适配器：`gateway/adapters/` + 注册进 `aiGateway.js`；新能力：先查并登记 `FEATURE-OWNERSHIP.json`。
- 跨端协议字段沿用既有帧类型（`auth / ping / session:join / command`）与既有时间线 kind，不发明同义新名。

### 2.3 禁止事项（红线清单）

1. 禁止绕过正门直写状态文件（状态变更走服务直调/CLI/API；只读才能直读）。
2. 禁止重复实现已登记能力：先查 `FEATURE-OWNERSHIP.json`；`forbidden` 路径不得再改，更不得新增副本。
3. 禁止硬编码 IP、端口、绝对路径、生产域名；一律走 `constants/serviceDefaults.js` 或 env。
4. 禁止渲染层直读数据库/数据文件，禁止状态栏/侧栏/主区各自推导同一状态（时间线见 ADR-0004）。
5. 禁止无 ADR 新增跨端协议、常驻服务、端口、存储 schema、破坏性接口变更。
6. 禁止私自扩张交付面：新增命令/别名/handler/规则/根条目先看棘轮与 `STRUCTURE-LOCK`，未获批准不做。
7. 禁止在根或子目录造 `.khy` / `.khyos` / `.khy-runtime` 影子目录，禁止 junction / symlink / 硬链接，禁止临时物落在 T4 之外。
8. 禁止无复现修 Bug、无需求五问做新功能、无回滚删代码（`RUNTIME-007/008/009` 的纪律仍然适用）。
9. 禁止提交密钥/凭据/`works/data/`/`node_modules`；禁止 AI 作者署名；禁止 force-push 与直推 Gitee。
10. 禁止把 `khyquant` 的平台依赖复制成内部副本；它是独立项目，只经契约/API 接入。
11. 禁止在 `renderer`/`views`/`lib/ui` 中复制后端校验、Fsm 或工具状态逻辑。
12. 禁止未答自检清单就开始写代码；答不清时先做调研或计划，不改生产代码。

---

## 3. 技术决策记录（ADR）机制

- **落点**：`docs/03_DESIGN_设计/ADR/`；总目录 [`00_INDEX_ADR-总目录.md`](../../03_DESIGN_设计/ADR/00_INDEX_ADR-总目录.md)；模板 [`ADR-TEMPLATE.md`](../../03_DESIGN_设计/ADR/ADR-TEMPLATE.md)。
- **命名**：`ADR-NNNN-<slug>.md`，标题 `# ADR-NNNN: <一句话结论>`。
- **必填四段**：**背景**（症状/约束/证据）→ **选项**（至少 2 个，含收益/代价）→ **结论**（选哪个、为什么、何时重评）→ **影响**（正/负、必须同步改的代码/测试/守卫/文档、回滚方式）。另附状态（Proposed/Accepted/Superseded/Deprecated）、日期、决策人、关联任务/规则。
- **什么时候必须写**：跨模块契约或协议帧；存储 schema/数据迁移；常驻服务/端口/依赖引入；能力归属或边界裁决；守卫/规则强度变化；同一问题已讨论第二次；难以回滚的改动。
- **什么时候不写**：局部修复、样式调整、单模块内部重构（记录进任务备注或 `BUGS.json` 即可）。
- **开工前必查**：① 读 ADR 总目录与相关 DESIGN/规范；② 查 `FEATURE-OWNERSHIP.json`；③ 有 Accepted 条目则照做；要违背它就先写新 ADR 取代；无相关条目但属于必须写 ADR 的场景，先写 Proposed 并评审。
- **变更规则**：Accepted ADR 不改写历史；结论变化用新 ADR 并在旧条目状态栏写 `Superseded by ADR-XXXX`。
- **当前种子决策**：ADR-0001 规划与决策记录落点；ADR-0002 能力唯一实现登记；ADR-0003 设备链路单轨鉴权；ADR-0004 统一时间线单一真源；ADR-0005 仓库根封闭白名单。

---

## 4. 里程碑计划（本周 / 本月 / 后续）

> 日期基准：2026-12-24（版本 1.3.3）。任务粒度以「一次会话可完成 + 有可执行验收」为准；任务状态回填 `khy hq`，不手改 JSON。

### 4.1 本周（2026-12-24 ~ 2026-12-27）

| ID | 任务 | 目标 | 验收标准 | 依赖项 | 风险 |
| --- | --- | --- | --- | --- | --- |
| W1 | 收口跨端 M1 在飞改动（F-01..F-06） | 把当前未提交的 `crossPlatform/ws/`、`messageCenter/`、桌面 `TimelineView`/`ToolCardMessage`/`deviceLinkNotifications`、手机端 `lib/core/services/*` 与 Android 原生改动，按功能分组整理成可评审状态 | 每组改动有文件清单与对应 F-01..F-06；后端相关测试通过（`core/runtime/node/backend` 下 jest 定向用例）；桌面 `npm --prefix desktop run typecheck` 为既有 4 条不变；手机端可用环境跑 `flutter analyze`/`flutter test`，不可用则记 no-baseline 并说明 | 当前工作树；`FEATURE-CHECKLIST.md` §2 底座清单；ADR-0003 | 改动横跨 desktop/mobile/backend，且与 `chore/monorepo-restructure` 分支的既有工作混在一起；本机 flutter ENOENT；并发会话可能在改同一批文件 |
| W2 | 复验关闭 `BUG-029`（TUI 鼠标/拖选） | 确认根因修复在真实终端生效，不把通过巡检当验收 | 按 `BUGS.json` 的验证备注跑复验命令并留输出；通过后用 `khy hq bug set BUG-029 closed --note ...` 回填 | 需要重启运行中的 khy 进程到最新 HEAD；Windows Terminal 环境 | 运行进程可能早于 HEAD；多终端尺寸/备用屏行为差异 |
| W3 | 落盘规划机制（MGMT-PLAN-013/014 + ADR 种子 + 指针） | 让「先规划再实现」有可查入口，不新建第二套账本 | 新增文档均在对应 `00_INDEX` 收录；`STRUCTURE-LOCK` 无新增 drift；`AGENTS.md`/`CLAUDE.md` 指针存在；根目录无新增条目 | 本文件、ADR 目录、`check-repo-layout` 索引规则 | 文档站镜像未生成（`docs:build` 会批量改写已有孪生，须单独批次处理）；索引漏链会触发 `docs-index-complete` |
| W4 | 重复实现盘点（只盘点不删除） | 找出「状态栏/侧栏/主区」与跨端服务中的重复推导/副本，形成可执行清单 | 每个候选给出：位置 A/B、调用方、建议正本、是否已在 `FEATURE-OWNERSHIP` 登记；产出更新到 `FEATURE-OWNERSHIP.json` 或任务备注；`npm run check:duplication` 基线前后读数记录（不得变差） | FEATURE-OWNERSHIP、ADR-0002/0004；相关源码 | 盘点容易扩散成大重构；只做清单与登记，不动生产逻辑 |
| W5 | 工作树与分支隔离 | M1 收口与 monorepo 整理不互相污染，避免把并行改动混提交 | `git status --porcelain` 中本次相关文件能按组列出；提交按组拆分；分叉/切换分支等动作先经人确认；不提交并行会话的文件 | 当前 `chore/monorepo-restructure` 分支与 tag `pre-restructure`；`docs/architecture/PROGRESS.md` | 并发提交会话与未跟踪文件（含根目录残留）；误提交他人改动 |

### 4.2 本月（2026-12-28 ~ 2026-12-31）

| ID | 任务 | 目标 | 验收标准 | 依赖项 | 风险 |
| --- | --- | --- | --- | --- | --- |
| M1 | M1 跨端验收矩阵与账本对齐 | 逐项核对 F-01..F-06 的「验收」原文，给出 pass / 明确阻塞；同步 `FEATURE-CHECKLIST.md` 与 HQ 任务账本 | 每项附实际命令与输出摘要；阻塞项写明缺什么（人裁决/环境/代码）；`khy hq verify` 无新错；ROADMAP 中 T-013/T-014/T-015 与新清单的关系得到裁决 | W1 收口；FEATURE-CHECKLIST §5 待拍板项 | 验收标准里涉及真机/局域网/权限，可能缺设备；路线图旧条目与新清单并存 |
| M2 | monorepo 阶段 2 规划文档 | 按 `docs/architecture/PROGRESS.md` 的下一步，只写 `docs/architecture/PLAN.md`：目标树、旧→新映射、依赖顺序、每步验证与回滚、apps 边界约束 | 文档经人确认；本轮零文件移动；含回滚步骤 | 阶段 1 隔离完成（A–D）；用户确认进入阶段 2 | 目标树涉及全仓目录，容易写成空泛方案；需与 `check:layout` 层级名册对齐 |
| M3 | 交付基线 `check:layout` 缺口收敛（time-box） | 定位 `entry-buffer` 超基线 17 条（实测 2480 vs 基线 2463）并处理一批 | `npm run check:layout` 的 `entry-buffer` 计数下降或清零；每条处置有依据（补件或登记）；不通过新增豁免绕过 | `docs/architecture/BASELINE.md` 记录；`repo-layout-baseline.json` | 2480 条入口缓冲缺件量大，一周内可能只能定位；改基线须批准 |
| M4 | 发布前置核对（不推送） | 核对 1.3.3 本地发布准备是否仍成立，不动版本号 | `node core/scripts/ci/check-version-sync.js` 通过；`release-gate` 自动化项结果与手动项清单记录；不执行 push | 版本三轨、`core/scripts/release/` | GitHub 认证/网络可能阻断推送（外部阻塞，不重复尝试）；本周期不以发版为目标 |

### 4.3 后续（2027-01 起，每两周一个迭代）

| ID | 任务 | 目标 | 验收标准 | 依赖项 | 风险 |
| --- | --- | --- | --- | --- | --- |
| N1 | M2 串流与跨网（F-07 阶段 A / F-08 / F-09） | 先等 §5 待拍板：投屏编码选型、文件/画面通道、Relay 部署；再按 F-07 MJPEG → F-08 → F-09 推进 | 各 F 项按 `FEATURE-CHECKLIST.md` 的验收原文通过；新增协议/服务先有 ADR 与棘轮登记 | F-01 稳定；人拍板 Q1–Q6；ADR-0003 | 安全面与带宽要求高；新增常驻服务触碰交付面 |
| N2 | 重复逻辑治理（网关适配器/大文件拆分） | 按 T-018 抽适配器公共基类；T-020/T-021 继续分批拆分；重复盘点清单逐条收口 | 定向单测通过；`check:duplication` 基线只降不升；`check:file-ratchet` 不新增错误 | W4 清单；FEATURE-OWNERSHIP；god-file 门 | 反射式抽取易改行为；须按批验证 |
| N3 | 增长阶段 A 与四端同步 | 推进 T-022、T-025、T-026、T-027 等已有 P1 任务 | 按各任务 `acceptance` 执行并回填 HQ | 产品定位真源 `[INIT-PRD-004]`；前端/后端现状 | 任务多且跨域，需按两周只选 1–2 项 |
| N4 | 路线图与任务账本对齐 | 把 ROADMAP 中过期的手机端 Sprint 任务与 FEATURE-CHECKLIST 对齐，清理重复条目 | `khy hq verify` 0 error / 0 warning；ROADMAP 与 PROGRESS 同 ID 同步 | M1 验收结果 | 需人确认任务增删；不要手改 JSON |

---

## 5. 开发流程卡点（答不清不许写代码）

每次开工前，把 [`[MGMT-PLAN-014] 开发前自检清单模板`](<[MGMT-PLAN-014] 开发前自检清单模板.md>) 贴到对话开头，逐项回答：

1. **模块归属**：属于哪个模块？改动落点路径？明确不碰哪些模块？
2. **影响面**：影响哪些调用方/端/协议/存储/守卫（规则、棘轮、结构锁）？文档/ADR 是否要同步？
3. **既有决策**：查 ADR 总目录、`FEATURE-OWNERSHIP.json`、相关 DESIGN；是复用既有结论，还是需要新 ADR？
4. **验收标准**：执行什么命令、期望看到什么输出（含反例/不回归）？

**判定**：

- 任意一项「不清楚」→ 不写生产代码；先补调研/计划，或把任务降级为调研任务。
- 需要新增命令/别名/handler/规则/根条目/端口/schema → 先停下确认棘轮与批准链。
- 属于 Bug 修复 → 先留复现输出；属于新增功能 → 先答需求五问；属于删除 → 先报部位并留回滚。
- 答完后压成 3 行复述「我理解要改的是……影响……验收……」再动手。

**接入点**：`AGENTS.md` / `CLAUDE.md` 已指向本机制；`khy hq next` 选出的任务需先过本卡点；提交信息或任务备注中引用所用 ADR 编号。

---

## 6. 复盘机制

**时机**：每个里程碑收口（本周/本月结束）以及每次发版前；由当班人/主执行者整理，15–30 分钟，基于证据（`git log`、`PROGRESS.json`、`BUGS.json`、测试输出）。

**五问**：

1. 计划 vs 实际：计划任务完成/延期/取消各是什么？偏差原因是范围、估算还是外部阻塞？
2. 模块边界：有没有新增跨模块依赖或重复实现？需要更新 `FEATURE-OWNERSHIP.json` 吗？
3. 决策更新：哪些结论需要新增/修订/废弃 ADR？旧 ADR 是否要标 `Superseded`？
4. 卡点有效性：自检清单有没有提前拦住问题？有没有误拦？模板要不要改？
5. 下一周期：选 1–3 项最重要的，明确不做清单，写下最大风险。

**产出**（不新建报告文件，除非根因调查需要 `docs/11_报告/`）：

- 在本文件 §7 复盘记录追加一行；
- 新决策写入 `docs/03_DESIGN_设计/ADR/` 并更新总目录；
- 任务状态通过 `khy hq` 回填。

**轻量指标**：计划完成率、返工次数、跨模块改动数、本周期新增 ADR 数、绕过卡点次数（目标 0）。

---

## 7. 复盘记录

| 日期 | 周期 | 计划 vs 实际 | 偏离 / 发现 | ADR 变更 | 下一周期 |
| --- | --- | --- | --- | --- | --- |
| 2026-12-24 | 初始化基线 | 建立本文件、自检清单与 ADR 目录 | HQ `ROADMAP.md` 的手机端 T-013/014/015 与 `FEATURE-CHECKLIST.md` 并存且状态未对齐；M1 大量改动未提交且位于 `chore/monorepo-restructure` 分支；`check:layout` 的 `entry-buffer` 仍超基线 | 新建 ADR-0001..0005 | 本周 W1–W5 |
| 2026-12-29 | Khy Mobile Studio P1/P2 批次 | 按用户「按照上面的方案和你的建议实现」落地手机本机项目工作台（项目存储/沙箱/快照/隔离预览/项目工具接入 standalone 对话）与 `dev:project.sync.*` 契约/PC 镜像宿主 | ADR-0006 接受；`MGMT-PLAN-013` 与 `FEATURE-CHECKLIST.md` §6 漂移已加注记；`FEATURE-CHECKLIST.md` 设备签名口径由 Ed25519 订正为 EC P-256；P3 PC 构建/P4 本机 APK 按建议暂缓 | 新增 ADR-0006 | 真机验收 P1 黄金路径与 P2 断链/冲突；再评估 P3 |
| 2026-12-29 | Khy Mobile Studio P2/P3 补全 + 真机 P1 | P1 真机黄金路径通过（项目→AI 工具改→隔离预览→快照恢复→导出 ZIP，AI 用本机确定性兼容端点）；P2 双向同步/pull/commit/租约/交接/remoteApproval 与 P3 构建宿主+手机入口落地并有单测 | 手机端 Flutter 定向 53 pass/3 skipped；PC Node 21 pass/1 skipped；P4 本机 APK 打包仍未做；真机跨端同步与 PC 构建未实测 | ADR-0006 追加实施状态；FEATURE-OWNERSHIP 增 4 能力域 | 真机双端 P2/P3 联调；P4 另案评估 |
