<!-- 文档分类: DESIGN-ARCH | 阶段: 设计 | 编号: DESIGN-ARCH-250 -->
<!-- IMPL-STATUS: todo -->
# [DESIGN-ARCH-250] 千机阁多 AI 协作架构接入 KhyAiHub 方案

> 状态：设计草案 v0.1（2026-12-31），未实现；本文只定义接入方案，不改动既有运行链路。
> 来源：千机阁多 AI 协作架构源码分享包（PDF 3 页 + 44 个 Python 模块 + 33 项离线规则演示）。
> 相关：[DESIGN-TOOL-002] 拓展契约与核心边界规范、[DESIGN-SOURCING-001] 外部借鉴边界、
> [DESIGN-AGENT-002] 智能体工具授权矩阵、[DESIGN-A2A-001] A2A 协议规范。

## 1. 需求五问

1. **谁用**：希望把一单工程任务交给多个 AI 分工完成，并要求过程可追溯、结果可核验的 Khy-OS 用户与维护者。
2. **什么时候用**：用户说“帮我把这个功能做出来”并确认进入工程流程时，而不是只在对话里问“能不能做”时。
3. **现在替代做法**：`orchestrationService` + `AgentTool` 能做静态顺序/并行/阶段 DAG，`subAgentOrchestrator` 能做子代理，
   但缺少“资格矩阵决定谁可开发/谁可独审、按冻结版本收集证据、主控终裁交付/返工/等待”的规则层。
4. **成功长什么样**：一个工程任务从授权、主控分工、分区开发、合并联测、独立审核到最终交付，
   每一步有状态与证据；版本变化后旧审核自动失效；`khy qianjige status <runId>` 能查到当前状态与证据。
5. **不做会怎样**：多模型协作仍停留在“同时起几个子代理”的层面，无法证明谁有资格独审、
   无法证明交付确实可运行，也无法在中断后安全接续。

## 2. 目标与非目标

### 2.1 目标

- 在 Khy-OS 内提供千机阁风格的**多 AI 工程协作规则层**：主控出决定，平台把决定变成可执行、可接续、可验收的任务。
- 复用 Khy-OS 已有的网关、工具漏斗、任务板、DAG 编排、权限、轨迹与数据家；不另起炉灶。
- 所有关键动作可审计：授权、分工、派发、回执、审核、终裁、交付。

### 2.2 非目标

- 不移植千机阁的 44 个 Python 模块，不在 Khy-OS 引入 Python 运行时。
- 不复制其源码，按规则重写为 JS 纯函数与状态机（遵循 [DESIGN-SOURCING-001] 与软著就绪口径）。
- 第一版不接 Amoo 原生通道，复用 Khy-OS 现有 gateway 适配器与 CLI/Web/手机桥入口。
- 不改变模型网关、工具漏斗、任务板的核心语义，只做上层编排。
- 讨论/仲裁类可选路径（Claude 仲裁、群聊讨论）不进入首版范围。

## 3. 现状基线

| 千机阁能力 | KhyAiHub 已有底座 | 接入方式 |
| --- | --- | --- |
| 主控决定分工与终裁 | `services/gateway/aiGateway.js`、`services/modelRouter/` | 结构化 LLM 调用，产出受校验的 JSON 决策 |
| 通道/型号/档位分离 | 16 个 gateway 适配器、`modelRegistry`、`autoModelRouting` | 直接映射为 adapter + model + effort，不另建模型目录 |
| 资格校验、作者与独审分离 | `permissionPolicy`、`roleToolScope.js`、`toolProfile`、`agents/` | 扩展角色资格表，只读角色机制上移除写工具 |
| 决定变成依赖任务 | `services/domain/state/orchestrator/orchestrationService.js`、`orchestrationPlan.js` | `ASSIGN` 转为 DAG 步骤，仍落在 taskBoard 父子任务 |
| 分区并行与工作区隔离 | `subAgentOrchestrator.js`、`workspace/`、`sandbox/` | 每分区独立工作区，合并步骤依赖全部分区 |
| 中断恢复 | `coordinator/taskBoard.js`（WAL/CAS/租约）、`toolLoopJournal.js`、`orchestrationJournal.js` | 复用任务状态语义，只补“结果未知先回查”规则 |
| 独立审核与版本证据 | `orchestrationRoleLedger.js`、`services/artifact/` | 审核绑定冻结版本哈希，版本变化证据失效 |
| 交付与审计 | `auditTrajectory/`、`services/artifact/`、数据家 T0–T4 | 新增交付登记与版本校验，落数据家 |
| 入口 | `routes/`、CLI router、`bridge/bridgeServer.js` | 作为拓展命令/路由接入现有入口 |
| 可插拔 | `plugin-loader`、`core/delivery/extension/`、[DESIGN-TOOL-002] | 做成能力域拓展 `khy-qianjige` |

## 4. 总体架构

```text
入口层    CLI (khy qianjige ...) / HTTP routes / 手机桥 / 工具调用
            │
规则层    ┌────────────────────────────────────────────────────┐
│ chair      主控：生成结构化分工与终裁                      │
│ routing    资格矩阵：谁可开发 / 谁可独审 / 候选排序          │
│ plan       ASSIGN → orchestration DAG 步骤                 │
│ evidence   冻结版本哈希、测试/审核证据有效性               │
│ delivery   DELIVER / REWORK / WAIT_USER 校验与登记         │
└────────────────────────────────────────────────────────────┘
            │ 调用（不绕过核心）
底座层    gateway(ctx.ai) │ tool 漏斗(AgentTool/权限) │
          orchestrationService + taskBoard │ 工作区隔离 │
          orchestrationJournal / auditTrajectory │ dataHome
```

**核心决定**：Khy-OS 的“核”只提供保证机制（壳、漏斗、网关）；千机阁规则属于拓展实现。
拓展不自持密钥、不绕过 `executeTool`、不另建状态目录；模型调用一律走 `ctx.ai`。

## 5. 模块设计

拓展落点：`core/delivery/extension/tools/khy-qianjige/`（按 [DESIGN-TOOL-002] 能力域打包）。

```text
core/delivery/extension/tools/khy-qianjige/
  khy.extension.json           # name/namespace/engines.khy/main/capabilities
  extension.js                 # 注册工具/路由/命令；读 ctx.ai
  src/
    chair.js                   # 主控 prompt 组装、ASSIGN/终裁 JSON 解析与校验
    routing.js                 # 资格矩阵、候选生成与排序、作者/独审排除
    plan.js                    # 主控分工 → 规范 DAG steps（纯函数）
    evidence.js                # 版本冻结、证据绑定与失效判定（纯函数）
    delivery.js                # 终裁三动作合法性校验（纯函数）
    rules/                     # 从千机阁规则重写的纯函数（无 IO）
    store.js                   # 授权/任务/回执持久化（经 dataHome）
    service.js                 # 编排执行：建单、调度、恢复、状态查询
    routes.js                  # HTTP API 注册
    tools.js                   # 暴露给 Agent 的工具
```

约束：

- 不写 IO 的规则全部做纯函数，便于逐条单测；
- 用户可见文案用中文，代码标识符与注释用英文；
- 新增 flag `KHY_QIANJIGE` 注册进 `flagRegistry`，默认关，灰度开启；
- 数据落点通过 `utils/dataHome` 的 `DATA_PATHS` 解析，并登记 `DATA-LOCATIONS.json`；
- 只读审核角色经 `roleToolScope` / `permissionPolicy` 强制无写通道（含 Bash），符合 `RUNTIME-010`。

## 6. 数据模型

### 6.1 工程授权（grant）

```json
{
  "grantId": "qjg_...",
  "goal": "做一个离线资料浏览器",
  "authorized": true,
  "roleBindings": {
    "chair": { "adapter": "claude", "model": "...", "effort": "..." },
    "workers": [{ "role": "parser", "adapter": "codex", "model": "..." }],
    "reviewer": { "adapter": "opencode", "model": "...", "readonly": true }
  },
  "workspace": "<run 工作区根>",
  "limits": { "deadline": null, "maxRounds": 3 },
  "createdAt": "...",
  "createdBy": "..."
}
```

没有有效 grant 不产生执行权；聊天内容不产生授权，需显式确认进入工程。

### 6.2 主控分工（ASSIGN）

```json
{
  "action": "ASSIGN",
  "owners": { "parser": "codex", "viewer": "antigravity" },
  "merge": "codex",
  "reviewer": "grok",
  "design": "接口与数据字段约定",
  "deliverable": "两个功能模块 + 整包入口 + 测试",
  "tests": "分区自测 + 合并联测",
  "why": "功能可拆且存在第三位合格独审人"
}
```

平台校验：字段合法、通道/型号资格、作者 ≠ 独审人、授权范围，再生成 DAG。

### 6.3 任务步骤（step）

在 `orchestrationService` 规范形状（`id / prompt / role / dependsOn`）上附加：

- `kind`: `develop | merge | review | acceptance | repair`
- `owner`: `{ adapter, model, effort }`
- `readonly`: boolean
- `workspace`: 分区工作区引用

DAG 实例仍落在 taskBoard 父任务 + 子任务依赖中，不新造任务库。

### 6.4 证据（evidence）

```json
{
  "stepId": "review",
  "kind": "review",
  "version": "<冻结源码树 sha256>",
  "result": { "classification": "VALID_PASS|REJECT", "summary": "..." },
  "artifactRefs": ["..."],
  "createdAt": "..."
}
```

`evidence.validFor(version)`：版本不等即失效，旧审核不得沿用。

### 6.5 终裁

```json
{
  "action": "DELIVER|REWORK|WAIT_USER",
  "version": "<sha256>",
  "blocking_issues": [],
  "reason": "..."
}
```

约束：`DELIVER` 禁止带阻断项；`REWORK` 必须至少一项阻断；`WAIT_USER` 保留原任务与原始决定。

## 7. 状态机与关键流程

**工程状态**：

```text
DRAFT → PREVIEW/AUTHORIZED → RUNNING → (WAIT_USER | REWORK ↔ RUNNING) → DELIVERED | CANCELLED | FAILED
```

**步骤状态**：沿用 taskBoard `ready → running → done | blocked | failed`，配合
`orchestrationService` 的 `pause / resume / replay` 与 `orchestrationJournal`。

**主流程**：

1. `POST /api/qianjige/runs` 或 `khy qianjige run "<目标>"` 创建 grant 与 run；
2. `routing.js` 结合本单授权与网关模型目录，生成合格候选（开发集合 × 独审人）；
3. `chair.js` 调主控产出 `ASSIGN`；`plan.js` 校验并生成 DAG（分区开发 → 合并 → 联测 → 独审 → 业务验收）；
4. `service.js` 调 `orchestrationService.createRun / executeRun`，将 `role / owner` 映射到 `ctx.ai`
   的 adapter / model / effort，并分配隔离工作区；
5. 独审只读角色经 `roleToolScope` 移除写工具；审核结果绑定冻结版本；
6. 全部步骤完成后主控基于证据终裁；`delivery.js` 校验通过后登记交付，否则返工或等待用户；
7. 全过程写 `orchestrationJournal` 与审计轨迹，可从 CLI/Web 查询。

**恢复语义**：

- 任务未发出：核对范围后可接续；
- 已发出结果未知：保留原任务，先回查原回执，不重复写入；
- 分区部分完成：保留作者与版本，接手需校验范围与改动；
- 所有“成功”必须有完成证据，派发回执不算完成（沿用 `_defaultAgentRunner` 既有约束）。

## 8. 接口设计

### 8.1 CLI

- `khy qianjige run "<目标>" [--reviewer <member>]`
- `khy qianjige status <runId>`
- `khy qianjige approve <runId>`（确认授权/等待项）
- `khy qianjige list`

### 8.2 HTTP routes（前缀 `/api/qianjige`，挂现有鉴权）

- `POST /runs`：创建工程 run
- `GET /runs/:id`：状态与步骤
- `POST /runs/:id/approve`：确认授权或等待项
- `POST /runs/:id/cancel`：取消
- `GET /runs/:id/evidence`：证据清单

### 8.3 工具

`qianjige_start`、`qianjige_status`、`qianjige_decide`（仅受控场景开放）。

## 9. 权限、安全与治理

- **默认拒绝**：未明确授予角色的工具不可获得；授权解析不得 fail-open（`RUNTIME-010`）。
- **只读审核**：审核角色不得持有任何写通道（含 Bash）。
- **密钥**：只经网关 `ctx.ai`，不落盘、不硬编码（`RUNTIME-001` / `SECURITY-001`）。
- **门控**：`KHY_QIANJIGE` 默认关；关掉后回到现状，删除拓展目录即整体消失。
- **数据**：只经 `utils/dataHome`；不建影子状态树（B8）。
- **开发纪律**：分支开发不直推 `main`；新增功能先落需求五问；过三守卫、
  `rules:gate`、`arch:god`、`check-agent-authz`；MINOR/MAJOR 版本递增由人批准。

## 10. 分阶段实施与验收

| 阶段 | 内容 | 验收（跑过才算） |
| --- | --- | --- |
| **P0 规则层** | 33 项规则重写为 JS 纯函数 + 单测 | `node --test` 全绿；覆盖资格矩阵、终裁校验、证据失效 |
| **P1 单任务闭环** | grant/run 存储、主控 ASSIGN、建单任务 DAG、状态查询 | 一个低风险样例走完 开发→独审→终裁，journal 完整 |
| **P2 并行分区** | 多分区隔离工作区、合并依赖、只读独审、版本冻结 | 两分区并行 + 改版本后旧审核失效用例通过 |
| **P3 恢复与交付** | 未知状态回查、返工循环、三动作终裁、交付登记 | 故障注入：超时/重复派发/部分失败不误判、不重复写入 |
| **P4 入口与观测** | CLI/Web 路由、手机桥展示、审计面板 | CLI/Web 可查角色、版本、证据；守卫全绿 |

## 11. 测试策略

- 纯函数单测：`routing / plan / evidence / delivery` 全分支；
- 集成测试：mock `ctx.ai` 与 `AgentTool` 的完成/失败/未知回执，验证 DAG 与恢复；
- 端到端：在临时工作区的虚构项目跑完整交付，不真实改动用户项目；
- 守卫：`check:layout`、`check:agent-rules --changed`、`check-agent-authz`、`rules:gate`、`arch:god`；
- 回滚：关闭 flag 即回到现状。

## 12. 风险与取舍

1. **模型输出不稳定**：主控 JSON 解析失败必须 fail-closed 并保留原始输出，格式合格不等于交付合格。
2. **“并行”假象**：只认可验证的产物与证据，不以“两个会话同时在线”判并行。
3. **工作区隔离成本**：优先复用现有 workspace/worktree 能力，不另建沙箱体系。
4. **场景边界**：首版聚焦可验证的代码工程任务；讨论/仲裁类流程后续按需启用。
5. **借鉴合规**：只借鉴规则思想，不搬运源码；新增代码满足软著可解释性与无 AI 署名要求。

## 13. 待确认决策点

1. 首个场景是否确定为“代码工程任务（开发 → 独立审 → 验收）”？
2. 主控、开发者、独审人分别优先使用哪些已配置适配器/模型？
3. 是否确认做成 `core/delivery/extension/tools/khy-qianjige` 拓展 + 默认关闭 flag？
4. 是否立即按本文进入 P0 规则层实现？
