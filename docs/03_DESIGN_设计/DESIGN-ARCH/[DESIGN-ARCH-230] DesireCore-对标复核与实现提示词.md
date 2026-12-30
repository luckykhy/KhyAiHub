<!-- 文档分类: DESIGN-ARCH | 阶段: 设计 | 编号: DESIGN-ARCH-230 -->
# [DESIGN-ARCH-230] DesireCore 对标复核（2026-11）与五条实现提示词

> 复核对象：`desirecore/agent-os`（GitHub 开源仓）+ DesireCore v10 产品面（README / 官网 / 发布页）
> 复核日期：2026-11-26
> 上游对标件：**[MGMT-RPT-002] khy-对比-desirecore-借鉴分析**（2026-06-09）
> 规则真源：**[DESIGN-SOURCING-001] 借鉴与实现统一规则**（B-S / B-M / B-P / B-U / B-L / B-G 六组）
> 本文定位：**复核件 + 提示词包**。它不新增能力，只做两件事——(1) 把 2026-06 的对标结论逐条重测到 2026-11 的代码事实；(2) 把仍然为真的差距写成可直接执行的实现提示词。

---

## 0. 一句话结论

**DesireCore 的源码你学不到（仓库是空壳、许可私有），它的"一切皆文件"你也已经落地了七成——真正还欠的，是"可分享"的后半段、和 Swarm / Team / 条件触发 / 逐步重放这四块没人接线的运行时缺口。**

其中两块是**已经写了一半的半成品**（`agentCommunicationService.collaborativeQuery` 是空壳、`teammateBus` 是进程内 Map），一块是**补齐既有引擎的一行判据**（条件触发），一块是**把"文件可回滚"夸大成"任意操作可回滚"这个不该抄的营销话**。

---

## 1. 复核方法与证据边界

### 1.1 对标对象的真实形态（必须先说清，否则后面全是空谈）

| 核实项 | 实测结论 | 证据 |
|---|---|---|
| GitHub 仓内容 | **只有 3 类文件**：`README.md`、`README.zh-CN.md`、`core/scripts/{install-linux.sh, verify-checksum.sh, verify-checksum.ps1}` | `git clone --depth 1` 后根目录仅 4 项 + `.git` |
| 源码 | **闭源**。仓内无 `src/`、无构建配置、无包清单 | 同上 |
| 许可 | DesireCore License（分层私有许可，v10 起分档收费），非 MIT / BSD / Apache-2.0 / ISC | README「License」节 → 指向 `desirecore/desirecore` 仓的 LICENSE |
| 可借鉴档位 | **`idea`**（只取结论，本仓从零实现） | 按 [DESIGN-SOURCING-001] **B-S4**：非宽松许可 → 不得 `verbatim`；**B-S4.1** 进一步要求"许可证无法在仓库内确认即按最严格档" |
| 抄代码 | **禁止**。B-S3 红线：上游源码文件不得复制进本仓源码目录 | — |

> 换句话说：这份对标的**唯一合法形态**是"读它的产品面叙述，自己想实现"。本仓此前那份 MGMT-RPT-002 走的正是这条路，方法上没错，问题是**它停在 2026-06，没再复测**。

### 1.2 本次复核的三条方法论纪律

1. **不重做旧对标**：MGMT-RPT-002 已列 12 条并给出落地记录。本文只做**漂移审计**——把"✓已落地"的标记拿到今天的代码上重测，而不是再写一遍泛泛的"值得学习"。
2. **旧结论不等于事实**：MGMT-RPT-002 的落地记录写于 2026-06，其路径口径（`services/backend/…`）与今天（`core/runtime/node/backend/…`）已经不同，标记必须以**当前代码**为准。
3. **区分"文档说有"与"代码真跑"**：凡是标「已落地」但只见于文档注释、只见于 scaffold、或默认关闭的，一律降级为「半落地」。

---

## 2. MGMT-RPT-002 十二条结论的漂移复测（2026-11-26 实测）

| # | 旧结论（2026-06） | 2026-11 实测 | 判定 | 证据 |
|---|---|---|---|---|
| 1 | AgentFS（文件 + git 化智能体资产）✓ | 服务真实存在，931 行，每 agent 一个独立 git repo、写入自动 commit、`revertTo` 走 `git restore`；**但无导出/打包、无 remote/push/clone** | **半落地** | `core/runtime/node/backend/src/services/domain/agents/agentFs/agentFsService.js:39-46`（资产集）、`:323-327`（git init）、`:424`（auto-commit）、`:775-792`（revertTo） |
| 2 | 五类核心资产模型 ✓ | Persona / Principles / Memory / Tools / Receipts 五类均以文件或独立服务存在 | **在产** | persona `services/personaService.js:67-89`；memory `src/memdir/paths.js:84-124`（文件，非 SQLite）；rules `services/instructionFileService.js:44-53`；receipts `services/receiptService.js:1-35` |
| 3 | 三层可控性（可见/可控/可逆） | 可见：trace/回执/事件日志齐全；可控：三级审批矩阵在；可逆：**只到文件级** | **半落地** | 审批 `services/domain/system/syscallGateway/resourceClassifier.js:36-105` + `approvalRouter.js:1-40`；回滚 `services/rollbackService.js`（patch/turn/session/version 四级，全是文件内容）；`services/reversibility.js` **不是**回滚，是投机执行的安全闸 |
| 4 | 固化/灵活/人闸门 三类步骤 ✓ | `hardened / flexible / human-gate` 三态在 riskGate 与编排流里都在 | **在产** | `services/riskGate.js:27-31`；`services/orchestrationFlow.js:47`（`VALID_STEP_TYPES`）、`:258`（`runHardenedFlow`） |
| 5 | 六原语（教/演/问/立/做/复）✓ | **只有"教"落地**：`detectTeaching` + `captureTeaching` 写 persona/principles/memory。其余五原语散落或无载体 | **半落地** | `services/intentGate.js`、`services/teachingService.js`；`src/agents/built-in/coordinator.md` 只是提示词 |
| 6 | 四级风险 + 允许并记住 + AI 自主审批 ✓ | 四级风险、五级 riskOrder、pattern 权限、学习型审批账本全在；**"来源追溯"（确认框回溯到用户哪条指令）** 未见统一实现 | **半落地** | `constants/riskOrder.js:29,38`；`services/permissionStore.js:57,201-212`；`services/approvalLedger.js`（`KHY_AUTO_APPROVE` 默认关）；`services/domain/system/syscallGateway/preExecutionExplainer.js` 是最接近的，但非审批卡统一字段 |
| 7 | 三域记忆（核心/关系/共享） | 记忆系统与 memdir 都在，**无域划分与类型标签枚举** | **未落地** | `src/memdir/paths.js:84-124` 只有索引与条目，无 preference/fact/decision 类型标签与域权限 |
| 8 | Auto Dream 无损遗忘 | `autoDream.js` / `memoryKairos.js` / `dreamPromote.js` 均在 | **在产** | `src/assistant/autoDream.js`；`src/services/domain/memory/memoryEngine/dreamPromote.js` |
| 9 | 心跳监控 ✓ | 服务在、无真实探针、`run` 是 dry-run | **半落地** | `services/heartbeatService.js:266-269`（无 execute 能力）；`cli/handlers/companion.js:312-323`（"当前为 dry-run（未接入真实数据源探针）"） |
| 10 | 智能任务编排引擎 | 并行/串行依赖判定、汇总回执**都在**，但是**严格串行**（注释明写），且无并行依赖分析 | **半落地** | `services/orchestrationFlow.js:8-14`（"strictly-sequential SOP"）；`services/subAgentOrchestrator.js`；`tools/AgentTool/index.js:1898`（`aggregateResults`） |
| 11 | 命名与定位叙事 | 不影响代码 | **N/A** | — |
| 12 | BYOK 算力模型 | 自有多供应商适配器 + 密钥中心已覆盖 | **已具备** | `core/runtime/node/backend/src/services/gateway/`、`desktop/src/main/keyManager/` |

**复核净结论**：12 条里真正"在产"只有 4 条（#2 #4 #8 #12），**半落地 6 条**，未落地 1 条（#7），N/A 1 条。**没有任何一条是"完全没做"**——所以"DesireCore 有而 khyaihub 没有"这个命题在 2026-06 的 12 条范围内**已经基本不成立**。

真正的差距在**旧对标没有覆盖的 v10 新卖点**（下一节）。

---

## 3. DesireCore v10 新卖点 × khyaihub 现状（本次真正的增量）

DesireCore v10 README 比 2026-06 时多讲了七件事。逐条实测：

| DesireCore v10 卖点 | khyaihub 实测 | 差距性质 |
|---|---|---|
| **一切皆文件**：agent 可导出/分享/推到 git 仓 | AgentFS 已有 git 快照与 revert，**无导出/打包、无 remote/push/clone**；CLI 动词白名单封闭：`create,list,show,history,path,assets,receipts,use,unuse,active,heartbeat` | **缺"分享"后半段** |
| **Swarm 蜂群**：多 agent 并行攻同一问题、各自角度、最后收敛 | 有 fan-out/fan-in，但那是**分解**不是**收敛**；最接近的 `adversarialVerifyEnsemble` / `evidenceSufficiencyEnsemble` 默认 `n=1` 即退化为单验证者；`collaborativeQuery` 返回 `strategy:'consensus'`，函数体最后一行写着 `// Actual execution delegated to caller` —— **是空壳** | **原语缺失（半成品）** |
| **Team 团队**：角色分工固定的常设团队 | `teammateBus` 是**进程内 Map**，`createTeammate({name, task, tools})` **无角色字段**、无共享任务状态、不跨会话；而磁盘上的角色目录（`agents/loadAgents.js:205-234` 读 `~/.khy/agents/*.md`）**从未被绑进任何常设团队** | **半成品** |
| **灵活触发**：定时 / 事件 / 条件 | 定时**有**且真跑 agent turn（`jobs/cronScheduler.js:377-414`、`services/cronScheduler.js:206-233`）；事件仅硬编码 IM 通道（`routes/webhooks.js`）；**条件触发完全缺失** | **缺条件触发** |
| **可视化编排 + 决策树引擎** | 画布**有**（`WorkflowEditor.vue` + `@vue-flow/core`）、DAG 执行器**有**（`workflowExecutor.js`）；但 `ifElse` 只有 `branch-true` / `branch-false` **二分支**，无多路决策树 | **分支度不够** |
| **回放与调试**：逐步重放任意一次执行 | 每步日志**很全**（`workflowRunWorker.js:222-314` 的 `logJson`/`varsJson`、`traceAuditService.js` 的 JSONL、回执服务）；但 `khy workflow playback/replay` 重跑的是**保存的图定义**（`cli/handlers/workflow.js:595-625`），不是那次执行；只有 `askUserQuestion` 停点可续跑 | **只可观测，不可重执行** |
| **生而可控**：任何操作都可一键回退 | 四级回滚（patch/turn/session/version）**全部只还原文件内容**；shell 副作用、网络调用、git commit、部署、DB 写入**无逆操作** | **营销大于实质，别照抄** |

另有 **HostAgent**（远程操控 GUI + 心跳）：本仓已有 `desktop-computer-use` 能力域（`FEATURE-OWNERSHIP.json`），无新增价值，且跨端权限风险远大于收益。

**Agent Market**（发布/获取 agent、技能、工作流模板）：本仓 **[DESIGN-ARCH-203] §553 已明确裁决「不做智能体市场」**，分发归 `khy-market` / `ecoMarkets`。**不翻案**——除非人另有裁决，这属于既有决策的推翻，不属于借鉴。

---

## 4. 明确不借鉴的四项（写下来是为了省下一次重复讨论）

| 项 | 判定 | 理由 |
|---|---|---|
| 一键回退任意操作 | **不抄** | shell / 网络 / git / 部署 / DB 副作用没有通用逆操作。硬做只会产出一个"看起来能回滚、实际回滚不了"的假按钮，比没有更危险。已有的四级文件回滚（`rollbackService.js`）就是本仓该有的天花板 |
| 智能体市场 | **不抄** | [DESIGN-ARCH-203] §553 已裁决不做；`core/works/market/index.json` 是静态勘察目录（108 条外部生态），不是分发面 |
| HostAgent 远程 GUI | **不抄** | 已有 `desktop-computer-use` 域；新增跨设备远程输入是权限与安全面的净增负担 |
| DesireCore 的品牌 / 文案 / 文档 | **禁抄** | B-S2 黑名单第 4/5 项：上游治理文档与品牌素材一律不搬运 |

---

## 5. 统一实现提示词（一份，可整段复制执行）

> **用法**：把下面整块代码框内容原样粘进一个新会话即可。其中 §0 是不可协商的红线，§1 是五个工作项共享的合规前提，§2–§6 是五个工作项的六字段契约，§7 是执行顺序，§8 是全局完成定义。
>
> **不要一次做完五个**：W1 与 W2 是小面高价值，建议各开一个会话、各出一个 PR；W3 需先定 bundle 格式版本；W4 与 W5 依赖 W2 的形态先行。五个工作项共用同一份前置与检索纪律，但**各自仍须独立走 B-P2.1 先提案后编码**。

```
════════════════════════════════════════════════════════════════════════════
【任务书】Khy OS × DesireCore v10 借鉴落地 · 统一提示词（五个工作项）
上游对标件：docs/08_MGMT_项目管理/MGMT-RPT/[MGMT-RPT-002] khy-对比-desirecore-借鉴分析.md
本任务书真源：docs/03_DESIGN_设计/DESIGN-ARCH/[DESIGN-ARCH-230] DesireCore-对标复核与实现提示词.md
════════════════════════════════════════════════════════════════════════════

§0 执行前置（红线，不可协商）
─────────────────────────────
- 仓库根 = D:\Portable\1-code\Khyaihub。先在分支上干活（R1：禁止主干开发；
  禁止自动 commit / push，必须用户明确点头）。
- B-P2.1 先提案后编码：动手前先把六字段提案写进 PR 描述或看板卡片，评审通过再落码。
  事后补提案 = 违规，评审不得以"反正写好了"放行。
- 不得自行 bump MINOR / MAJOR 版本（B7：须人明示；PATCH 可自决）。
- 数据目录一律经 core/runtime/node/backend/src/utils/dataHome.js 解析
  （B8：禁止 path.join(process.cwd(), '.khy') / '.khyos' 之类 cwd 相对写者）。
- 新增文件不得使任一文件超 2500 行（R4 / arch:god）。
- 不得把上游目录布局、命名风格、错误码空间搬进来（B-S2 黑名单第 1 项）。
- 治理与品牌类内容（对方 README / 文档 / logo / 文案）一律不搬运（B-S2 第 4/5 项）。
- 完成后跑：
    node --check <改动文件>
    相关 jest / node:test 全绿（node:test 文件须 node --test）
    node core/scripts/ci/check-change-safety.js --changed
    node core/scripts/ci/check-agent-rules.js --changed
    node core/scripts/ci/check-repo-layout.js
    node core/scripts/ci/check-gov-rules.js

§1 五个工作项共享的合规前提
─────────────────────────────
1) 借鉴对象与许可档位（全部五个工作项一致）
   对象：desirecore/agent-os（README v10 产品面）
   许可：DesireCore License —— 分层私有许可（v10 起分档收费），非 MIT / BSD-2 / BSD-3 /
         Apache-2.0 / ISC。核实位置 = 仓库 README「License」节指向的
         desirecore/desirecore/LICENSE。
   判定：[DESIGN-SOURCING-001] B-S4 —— 非宽松许可不得 verbatim；B-S4.1 进一步要求
         "许可证无法在仓库内确认即按最严格档处理"。故五个工作项的借鉴方式一律 = idea。
   含义：只取"结论"（它解决了什么问题 + 形态如何组织），本仓从零实现；
         不引用其代码、不搬其文档段落、不改其目录布局。唯一例外是明确写为"扩展既有
         canonical"时对既有函数的**薄转发**（属行为修正，豁免 B-P1 提案）。

2) 上游仓的真实形态（决定你能学到什么）
   github.com/desirecore/agent-os 全仓只有 README.md、README.zh-CN.md 与三个脚本
   （install-linux.sh / verify-checksum.sh / verify-checksum.ps1），**无 src/、无包清单、
   源码闭源**。所以本任务书不存在"抄代码"选项，全部价值在形态与契约。

3) 实现唯一性纪律（B-U）
   - 每个工作项落点前，必须按 B-U2 四步检索并把结论写进提案第 ⑥b 字段：
       ① 查 FEATURE-OWNERSHIP.json 的 aliases / summary / domain（中文词也要查）
       ② grep 候选符号名与相近命名
       ③ 查 docs/16_设计模式/registry/模式注册表.json 的 pattern 是否已登记
       ④ 按 [DESIGN-LAY-005] 判断应落哪一层
   - 命中既有 canonical 时一律**扩展它**，不得新开并行实现（B-U5.1）。
   - 每个工作项完成后必须在 docs/10_规范/registry/FEATURE-OWNERSHIP.json 登记能力域
     （domain / summary / canonical / ownedLayers / pattern / method / source / aliases /
     forbidden / status），method = idea，source 写明"desirecore/agent-os@v10 README — 借了什么"。
   - 已知"邻居"是设计上的分工、不是重复，不得列入 forbidden（否则正当改动会被判 ERROR）：
     observability/eventLog.js 的 replay 是**日志回放** ≠ 执行重放；
     services/reversibility.js 是**投机执行安全闸** ≠ 回滚；
     services/domain/agents/agentAssets/ 是**跨工具资产迁移** ≠ agent 打包；
     src/coordinator/* 与 tools/MeshPeer.js 是**不同能力** ≠ 团队总线。

4) 五个工作项共同不做的事（避免跑偏）
   - 不做「智能体市场」：已由 [DESIGN-ARCH-203] §553 明确裁决，分发归 khy-market / ecoMarkets。
   - 不做"任意操作一键回退"：shell / 网络 / git / 部署 / DB 副作用没有通用逆操作，
     硬做只会产出"看着能回滚、实际回滚不了"的假按钮。既有四级文件回滚
     （services/rollbackService.js）就是本仓该有的天花板。
   - 不做 HostAgent 远程 GUI 操控：已有 desktop-computer-use 能力域。
   - 不在文档里宣称未经测量的收益（尤其"更少 token"——本仓没有 per-subagent token 预算）。
   - 不顺手重构、不顺手改无关文件（B3 外科手术式改动）。

§2 工作项 W1 · Swarm 收敛原语（把 collaborativeQuery 空壳兑现成可调用原语）
─────────────────────────────────────────────────────────────────────
批次 1（建议独立会话 / 独立 PR）

① 借鉴对象：desirecore/agent-os（README v10「Swarm（蜂群）—— 多个智能体并行攻克同一问题，
   各自从不同角度切入，最后收敛出结果」）。
② 借鉴内容：只取"结论"——并行多视角 + 收敛裁决这一形态，以及"分工先于执行"的产品约定。
③ 解决的问题（现状证据）：
   - core/runtime/node/backend/src/services/agentCommunicationService.js:497-510 的 collaborativeQuery
     只返回 { collaborators, prompt, strategy }，函数体末尾注释写着
     "Actual execution delegated to caller"，是不产出结果的空壳；
   - core/runtime/node/backend/src/services/verificationAgent.js:841/865 的两个 ensemble 默认 n=1
     （_clampInt(params.n ?? env.KHY_VERIFY_ENSEMBLE, 1, 1, 5)），实际退化为单验证者；
   - 现有 fan-out/fan-in（tools/AgentTool/index.js 的 subtasks[] + services/subAgentOrchestrator.js
     的 aggregateResults）是"把一个问题拆成不同子问题"，不是"多个视角攻同一个问题再收敛"。
④ 许可证与代码性质：DesireCore License（私有分层许可），见 §1.1 → idea 档。
⑤ 借鉴方式：idea（上游闭源 + 私有许可 + B-S3 拷贝红线）。
⑥ 落点与现有实现对比：
   a. 落点（新增能力域，先登记 FEATURE-OWNERSHIP.json）：
      domain=swarm-convergence
      canonical=core/runtime/node/backend/src/services/domain/agents/swarm/swarmConvergence.js
      ownedLayers=["L2"]  pattern=Strategy  method=idea
      source="desirecore/agent-os@v10 README — 并行多视角 + 收敛裁决的形态结论"
   b. 检索命令与结论（写进提案 ⑥b）：
      grep -rn "collaborativeQuery|adversarialVerifyEnsemble|evidenceSufficiencyEnsemble|aggregateResults|_tallyVotes"
      → 命中 agentCommunicationService.js（空壳）、verificationAgent.js（默认 n=1）、
        AgentTool/index.js（分解型 fan-out）、subAgentOrchestrator.js（汇总）。
      判定：扩展既有能力而非新建并行实现 —— swarmConvergence.js 必须复用
      verificationAgent.js:_tallyVotes 的确定性投票统计思路，复用 AgentTool 的子 agent
      启动与上下文隔离路径（services/subagentContextSummary.js，父摘要 1500 字符上限），
      不得另起一套 agent 启动器；agentCommunicationService.collaborativeQuery 改为薄转发
      到本域（保留既有函数签名与返回字段，属行为修正，豁免提案）。
⑦ 验收方式：
   - 模型可显式调用 Swarm 工具，对同一问题产出 N 个视角的独立作答 + 一份收敛报告
     （含量表与判定依据）；
   - N 默认 3、可配；N=1 时字节级退化为单视角；
   - fail-soft：任一视角失败不丢弃其余视角结果，收敛报告里如实标注缺失视角；
   - 关闭开关时既有 collaborativeQuery / verificationAgent 行为字节级不变。
约束：
   - 视角必须是"受约束的独立作答"，不得让 N 个 agent 拿到彼此的输出（否则退化为串行讨论）；
   - 收敛裁决必须确定性可复述（谁以什么依据被采纳 / 被否决），禁止只输出结论不输出依据；
   - 子 agent 上下文隔离沿用既有 1500 字符父摘要上限，不得把父会话全量传下去；
   - 禁止在文档里宣称"更少 token"——本仓没有 per-subagent token 预算，先记可观测事实。

§3 工作项 W2 · 声明式触发层（补上条件触发与事件触发）
─────────────────────────────────────────────────────────────────────
批次 1（建议独立会话 / 独立 PR）

① 借鉴对象：desirecore/agent-os（README v10「灵活触发 —— 按定时、按事件，或在满足条件时自动启动」）。
② 借鉴内容：只取"结论"——触发有且仅有三态（时间 / 事件 / 条件），且三者共用同一张登记表
   与同一套启停语义。
③ 解决的问题（现状证据）：
   - 定时触发有两套并行实现：
     core/runtime/node/backend/src/jobs/cronScheduler.js:377-414
       （createJob{cron,prompt,recurring,durable}）
     core/runtime/node/backend/src/services/cronScheduler.js:206-233
       （addJob{cron,prompt,channel,noAgent,contextFrom}）；
   - 事件触发只有硬编码的 IM 通道（core/runtime/node/backend/src/routes/webhooks.js:1-17 →
     messageRouter.js → msgReplyBridge.js），用户无法自行声明"当 X 发生时跑 Y"；
   - 条件触发完全缺失：没有 "when <predicate> then run" 的声明式登记表，唯一的条件判定在图内
     （workflowExecutor 的 ifElse），且是运行中的分支，不是触发器；
   - desktop/src/scheduler/index.ts 目前只有心跳进程，注释明写"业务编排见 Phase 10"。
④ 许可证与代码性质：见 §1.1 → idea 档。
⑤ 借鉴方式：idea（结论 + 协议形态）。
⑥ 落点与现有实现对比：
   a. 落点（新增能力域，先登记 FEATURE-OWNERSHIP.json）：
      domain=trigger-registry
      canonical=core/runtime/node/backend/src/services/domain/project/trigger/triggerRegistry.js
      ownedLayers=["L2"]  pattern=Registry  method=idea
      source="desirecore/agent-os@v10 README — 定时/事件/条件三态触发共用一张登记表"
      条件判定复用 workflowExecutor.js:157-180 的受限比较器（a OP b，禁用 eval），
      不得新造表达式引擎。
   b. 检索命令与结论：
      grep -rn "cronScheduler|createJob|addJob|scheduled_tasks|automationStore|webhooks"
      → 命中上述两套 cron 实现 + 桌面端 automationStore（kinds: minutes|daily|weekdays）
        + webhooks 路由。
      判定：不得新增第三套 cron。新登记表的 schedule 类型必须转调既有 cronScheduler 之一
      （指定唯一承接方，并在 FEATURE-OWNERSHIP 的 forbidden 里点名另一套为待迁移对象，
      走 B-L2 三步：标记 → 迁调用方 → 删旧实现，不做一次性大重构）；
      桌面端 automationStore 是本仓自己的桌面层能力，允许作为调用方存在。
⑦ 验收方式：
   - 三条命令建三类触发并分别命中：
       khy trigger add --kind schedule  --cron "0 9 * * 1-5"          --run <workflowId>
       khy trigger add --kind event    --on webhook.foo              --run <workflowId>
       khy trigger add --kind condition --when "vars.status == 'failed'" --run <workflowId>
   - khy trigger list 列出全部触发（类型 / 状态 / 最近命中时间）；
   - 条件触发命中即产生一次可追溯的执行记录（含触发器 id 与命中时的变量快照）；
   - 删除触发后不再触发；非法表达式在创建时报错并指出哪一段不合法。
约束：
   - 条件表达式只能走受限比较器（已有 evalCondition 的形态），禁止 eval / Function 构造；
   - 触发器执行不得绕过审批：条件命中后若要写盘或发消息，仍走 permissionStore / criticalGate；
   - 所有触发状态经 utils/dataHome.js 解析落盘，不得写在仓库内；
   - 触发不得在进程退出后靠内存 Map 续命 —— 需要跨重启存活的必须落盘
     （这是与现有 background agents 的已知差别，别把进程内 Map 当持久态）。

§4 工作项 W3 · Agent 打包与分享（兑现"一切皆文件"的分享后半段）
─────────────────────────────────────────────────────────────────────
批次 2（落地前先定 bundle 格式版本）

① 借鉴对象：desirecore/agent-os（README v10「AgentFS —— 一切皆文件 …… 可检查、可导出、
   可版本控制」+ FAQ「How do I share my trained agents?」：可导出为文件分享 / 发布到市场 /
   推到 Git 仓库）。本任务书只借"可导出为文件 + 可推 git"这两个结论。
② 借鉴内容：结论与文件形态 —— 一个 agent 的分享单元 = 一个自包含目录 + 一份清单 + 一份校验；
   "推到 git 仓库"作为分享路径之一。不借其目录布局（其 ~/.desirecore/agents/<id>/ 不引入）。
③ 解决的问题（现状证据）：
   - core/runtime/node/backend/src/services/domain/agents/agentFs/agentFsService.js 已有每 agent
     独立 git repo（:323-327 git init、:424 写入自动 commit、:775-792 revertTo 走 git restore），
     但没有任何 remote 配置、push、clone，也没有把 agent 导出成可携带文件的路径；
   - CLI 动词白名单封闭（terminal/src/cli/handlers/companion.js:29-32：
     create,list,show,history,path,assets,receipts,use,unuse,active,heartbeat），
     没有 export / import / push / pull；
   - 结论：AgentFS 落了"存"与"回滚"，唯独没落"带走"。
④ 许可证与代码性质：见 §1.1 → idea 档（上游闭源私有许可 + B-S3）。
⑤ 借鉴方式：idea。
⑥ 落点与现有实现对比：
   a. 落点：扩展既有 canonical，不新开并行实现 ——
      canonical 仍是 core/runtime/node/backend/src/services/domain/agents/agentFs/agentFsService.js
      （新增 exportBundle / importBundle / pushToRemote / pullFromRemote 四个方法）；
      CLI 侧扩展 terminal/src/cli/handlers/companion.js 的动词白名单与 usage 文案。
      另在 FEATURE-OWNERSHIP.json 新登记 domain=agent-bundle（canonical 指向同一文件的
      导出方法，aliases 含 "agent 导出"、"agent 打包"、"agent 分享"）。
   b. 检索命令与结论：
      grep -rn "export|import|bundle|package" 于 cli/handlers/companion.js、
                  services/domain/agents/agentAssets/
      → agentAssets 提供的是"跨工具资产迁移"（agent-assets 目录下的 memory/tool/skill 搬移，
        dry-run 默认），不是 agent 打包，且明确不含 persona/principles/heartbeat ——
        二者不是同一功能，不得互相替代；不得新建第二个 agent 存储层
        （bundle 只是既有 AgentFS 资产的一次序列化）。
⑦ 验收方式：
   - khy companion export <id> --out <dir> 产出自包含目录：agent.json + persona.md +
     principles.md + memory/ + skills/ + workflows/ + tools/ + heartbeat/HEARTBEAT.md
     + 一份 manifest（含逐文件 sha256 与 formatVersion）；
   - khy companion import <dir> 在另一台机器 / 另一 dataHome 下还原出等价 agent
     （manifest 校验失败即拒绝，且不写半份）；
   - khy companion push <id> --remote <url> 配置 remote 并推送；pull 方向对称；
   - 导出产物中零明文密钥（复用 core/scripts/check_builtin_keys.py 的判据，密钥只允许 XOR 形态
     或占位形态）；
   - 往返一致性：export → import → 再 export，两次 manifest 的 sha256 集合一致。
约束：
   - 导出包不得携带任何凭据、token、私钥；含密钥的资产（若将来有）必须以占位形态出包，
     并在导入时强制重新配置；
   - 不得把 cwd 当数据家锚点：一律经 utils/dataHome.js 解析；bundle 默认输出目录放在数据家内，
     不得写仓库根；
   - push 必须显式给 remote，不设默认远端；不做 force push 的静默覆盖，冲突即失败并提示；
   - git 缺失时按既有降级路径（agentFsService.js:148-157 的 gitless degradation）明确报错，
     不静默假装成功；
   - 打包格式要有版本号与向后兼容策略（manifest 记 formatVersion），为后续演进留门。

§5 工作项 W4 · Team 常设团队（把角色目录绑成跨会话的持久团队）
─────────────────────────────────────────────────────────────────────
批次 3（依赖 W2 的触发形态先行）

① 借鉴对象：desirecore/agent-os（README v10「Team（团队）—— 一支角色分工固定的长期团队」）。
② 借鉴内容：只取结论 —— "团队 = 一组固定角色 + 一份共享任务状态 + 跨会话存活"。
   不借其实现，不引其"编排 / 画布"UI 形态。
③ 解决的问题（现状证据）：
   - core/runtime/node/backend/src/tools/teammateBus.js 是进程内 Map（_teammates，第 53 行），
     createTeammate({name, task, tools})（第 105-118 行）—— 没有角色字段、没有共享任务状态、
     不跨会话；
   - 磁盘上其实已经有持久化的角色定义：core/runtime/node/backend/src/agents/loadAgents.js:205-234
     读 ~/.khy/agents/*.md 与项目 .khy/agents/（经 utils/dataHome.js 解析），
     但从未被绑进任何常设团队；
   - 现有 TeamCreateTool / TeamDeleteTool / SendMessageTool 只在当次进程内有效；
   - src/skills/built-in/expert-team.md 只是提示词，不是运行时。
④ 许可证与代码性质：见 §1.1 → idea 档。
⑤ 借鉴方式：idea。
⑥ 落点与现有实现对比：
   a. 落点：扩展既有 canonical = core/runtime/node/backend/src/tools/teammateBus.js
      （新增持久化层与角色字段，保留既有 createTeammate / sendToLead 导出面，行为向后兼容）；
      新增能力域登记 domain=agent-team，canonical=core/runtime/node/backend/src/tools/teammateBus.js，
      aliases 含 "team"、"团队"、"角色团队"、"teammate"、"常设团队"。
   b. 检索命令与结论：
      grep -rn "createTeammate|_teammates|TeamCreateTool|SendMessageTool|leadInbox|loadAgents"
      → 命中 teammateBus.js、tools/TeamCreateTool/index.js、tools/TeamDeleteTool/index.js、
        tools/SendMessageTool/index.js、agents/loadAgents.js。
      判定：不得另建一套团队总线 —— 本提案是给既有 teammateBus 加持久化与角色维度；
      src/coordinator/*（KHY_COORDINATOR_MODE 门控的多进程 worker）与 tools/MeshPeer.js
      （KHY_MESH 门控的同机多实例 mesh）是不同能力，不得混入本域、不得列入 forbidden。
⑦ 验收方式：
   - khy team create <teamName> --roles planner,writer,reviewer 建成团队，成员角色来自
     ~/.khy/agents/*.md 或项目 .khy/agents/ 中声明的角色；
   - 团队定义与共享任务状态在进程退出后仍存在（重启 khy 后 khy team show <teamName> 可见）；
   - 成员消息按既有 <teammate-message> 形态注入回合（tools/toolUseLoopCore.js 既有注入点）；
   - 既有 createTeammate({name,task,tools}) 旧调用不受影响（向后兼容断言）。
约束：
   - 持久化一律经 utils/dataHome.js 解析落盘，禁止写 cwd 相对路径；
   - 角色定义只读地来自既有 agents 目录，不得把角色定义复制成第二份真源（避免 SSOT 漂移）；
   - 团队规模沿用既有 maxTeammates() 上限，持久化后仍受同一上限约束；
   - 不引入新的审批绕过：团队成员触发的写操作仍走 permissionStore / criticalGate；
   - 不要顺手动"常驻调度" —— 那属于 W2 触发层，两域保持分工。

§6 工作项 W5 · 从选定步骤重放（让已有的每步日志可被"重执行"）
─────────────────────────────────────────────────────────────────────
批次 3（依赖 W2 的触发形态先行）

① 借鉴对象：desirecore/agent-os（README v10「回放与调试 —— 逐步重放任意一次执行，
   清晰看到发生了什么、为什么」）。
② 借鉴内容：只取结论 —— "逐步重放 + 看清为什么"这件事值得做；不取其实现、不取其 UI 结构。
③ 解决的问题（现状证据）：
   - 每步日志其实已经很全：
     core/runtime/node/backend/src/services/domain/project/workflow/workflowRunWorker.js:222-314
       持久化 logJson（每节点 nodeId/type/name/status）与 varsJson；
     services/traceAuditService.js:137-144 有 JSONL 事件流；
     services/receiptService.js:1-35 有不可变回执；
   - 但没有"重执行"入口：khy workflow playback / replay
     （cli/handlers/workflow.js:595-625、:876-878）重跑的是保存的图定义，不是那次执行；
   - 唯一的续跑点是 askUserQuestion 停车位
     （workflowRunWorker.js:222-231 的 pendingJson / resumeJson）；
   - 没有"改一个节点入参再跑"的入口 —— 失败无法被低成本地针对性复现。
④ 许可证与代码性质：见 §1.1 → idea 档。
⑤ 借鉴方式：idea。
⑥ 落点与现有实现对比：
   a. 落点：扩展既有 canonical ——
      core/runtime/node/backend/src/services/domain/project/workflow/workflowExecutor.js
        （注入 vars 覆盖与起点恢复）
      与 workflowRunWorker.js（从既有 run 的 logJson / varsJson 还原起点状态）。
      新增能力域登记 domain=workflow-replay，
      canonical=core/runtime/node/backend/src/services/domain/project/workflow/workflowRunWorker.js，
      aliases 含 "workflow 重放"、"run 回放"、"重跑"、"replay from step"。
   b. 检索命令与结论：
      grep -rn "playback|replay|resumeJson|pendingJson|logJson|varsJson|traceAuditService"
      → 命中 cli/handlers/workflow.js、workflowRunWorker.js、workflowExecutor.js、
        observability/eventLog.js（其 replay(filter,onEvent) 是日志回放，与执行重放不是
        同一功能，不得当作本任务的既有实现来扩展 —— 本任务是执行重放，canonical 在
        workflow 域）；services/traceAuditService.js 是审计日志域，不动。
⑦ 验收方式：
   - khy workflow replay <runId> --from <nodeId> 重跑该次执行；
   - khy workflow replay <runId> --from <nodeId> --set key=value 可覆盖该节点入参；
   - 重跑写入一条新的 run 记录，原 run 记录不被改写，且新记录标注 replayOf=<原 runId>
     与被改写的变量；
   - 从中段重跑时，起点之前的节点状态从原 run 的 varsJson 还原，而不是重新执行。
约束：
   - 重跑不得改写历史 run：历史不可变是新写语义，不得为省事原地覆盖（B-L3 同向）；
   - 重跑沿用既有节点级日志结构（nodeId/type/name/status），不要另造一套事件模型；
   - 重跑触发的写操作仍走既有审批与风险门禁，不得因为是"重放"而放行；
   - 变量覆盖必须白名单化：只允许覆盖标量型入参，覆盖路径需校验（不得越过既有路径穿越防护）；
   - 不做 UI 化的回放画布 —— 本任务只交付 CLI 与运行时能力，界面另议。

§7 执行顺序与批次
─────────────────
    W2（触发层）───┬──▶ W5（重放）    触发产生的 run 也要能被重放
                  └──▶ W4（团队）    团队任务需由触发层驱动
    W1（Swarm）  ── 独立，可并行
    W3（打包分享）── 独立，但落地前须先定 bundle 格式版本（formatVersion），否则后续导入会碎

  批次 1：W1 与 W2（一个补空壳、一个补判据，小面高价值）—— 各开一个会话、各出一个 PR
  批次 2：W3（先定格式，再落码）
  批次 3：W4 与 W5（依赖 W2 的形态先行）

  五件不得塞进同一个会话：它们分属五个能力域、五个 canonical，
  混做会让 B-P2 六字段提案无法逐项评审，也会违反 B-U5「扩展既有 canonical」的逐域纪律。

§8 全局完成定义（每个工作项各自满足，缺一不算完成）
─────────────────────────────────────────────────────
  □ 六字段提案已先行落地（PR 描述 / 看板卡片 / 提交信息正文，三者任选其一但必须齐全可检索）
  □ FEATURE-OWNERSHIP.json 已登记该能力域（domain / summary / canonical / ownedLayers /
    pattern / method=idea / source / aliases / forbidden / status）
  □ B-U2 四步检索结论已写进提案 ⑥b 字段
  □ 相关 jest / node:test 全绿（含本工作项专属断言，见各节 ⑦）
  □ node --check 通过
  □ node core/scripts/ci/check-change-safety.js --changed 通过
  □ node core/scripts/ci/check-agent-rules.js --changed 通过
  □ node core/scripts/ci/check-repo-layout.js 通过（不得新增超基线的违规项）
  □ node core/scripts/ci/check-gov-rules.js 通过
  □ 未新增超 2500 行的文件（arch:god）
  □ 数据落盘路径经 utils/dataHome.js 解析；仓库内无 .khy/.khyos/.khy-runtime 影子目录
  □ 提交信息含六字段提案正文；无 AI 作者署名（无 Co-Authored-By / Generated with）
  □ 未自动 commit / push（须用户明确点头）；未自行 bump MINOR / MAJOR 版本
  □ 设计文档：若本工作项改变了架构，按 B-P4 在 docs/03_DESIGN_设计/ 补一篇编号递增的
    设计文档并登记就近索引；若只是扩展既有 canonical 且无架构变更，在 FEATURE-OWNERSHIP
    的 notes 里记录取舍与残留缺口即可
════════════════════════════════════════════════════════════════════════════
```

---

## 6. 落地顺序与依赖

执行顺序与批次的**唯一真源是 §5 内的 §7**（本节不重复定义，避免两处真源漂移）。

---

## 7. 关联文档

- 上游对标件：`docs/08_MGMT_项目管理/MGMT-RPT/[MGMT-RPT-002] khy-对比-desirecore-借鉴分析.md`（2026-06-09，本文是其 2026-11 复核与增量）
- 借鉴规则：`docs/10_规范/其它规范/[DESIGN-SOURCING-001] 借鉴与实现统一规则.md`
- 借鉴台账：`docs/08_MGMT_项目管理/MGMT-RPT/[MGMT-RPT-022] 借鉴项目清单.md`
- 能力归属：`docs/10_规范/registry/FEATURE-OWNERSHIP.json`
- AgentFS 设计：`docs/03_DESIGN_设计/DESIGN-ARCH/[DESIGN-ARCH-005] agentfs-智能体文件系统.md`
- 智能体管理（不做智能体市场的裁决）：`docs/03_DESIGN_设计/DESIGN-ARCH/[DESIGN-ARCH-203] 智能体统一管理.md:553`
- 编排与回放既有设计：`[DESIGN-ARCH-048] khyos 轨迹回放与确定性复现`、`[DESIGN-ARCH-060] khy 功能接线与编排总图`
- 委派边界：`[DESIGN-PROCESS-001] 委派边界决策矩阵-第六通道外部智能体`

---

*本文件为复核与提案件，未新增任何能力域，未改动任何实现代码；§5 的统一提示词按 [DESIGN-SOURCING-001] B-P2.1 要求，其中每个工作项落地前须各自先补齐六字段提案并经评审。*
