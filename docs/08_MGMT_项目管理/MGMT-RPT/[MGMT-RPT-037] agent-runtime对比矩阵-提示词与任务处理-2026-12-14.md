# [MGMT-RPT-037] agent-runtime 对比矩阵 — 提示词与任务处理维度

> 日期：2026-12-14（v2，已按 GitHub 实际源码/文档核对）
> 对象：khyaihub vs opencode / Hermes Agent / pi / deepseek-harness / zcode（Claude Code 仅作参照）
> 方法：直接抓取各仓库源码与官方文档，格子内容附证据路径；**"未见"表示未在该仓公开源码/文档中找到，不等于"无"**。
> 不重复 MGMT-RPT-035（项目/Stars 清单）与 DESIGN-ARCH-065（Hermes 单项目深挖）。

## 0. 证据快照

| 项目 | 仓库 | 核对到的关键路径 |
|---|---|---|
| khyaihub | 本仓 | `coordinator/workerAgent.js`、`coordinator/taskBoard.js`、`agents/constraints.js`、`services/gateway/toolCapabilityStore.js` |
| opencode | `sst/opencode` | `packages/core/src/session/{system-prompt,prompt,inbox,subagent-job}.ts`、`packages/core/src/tool/`、根 `AGENTS.md` |
| Hermes Agent | `NousResearch/hermes-agent` | `agent/conversation_loop.py`、`agent/turn_*.py`、`system_prompt.py`、`prompt_builder.py`、`tools/registry.py`（官方 architecture 文档） |
| pi | `badlogic/pi-mono` | `packages/agent/src/agent-loop.ts`、`packages/{agent,durable,coding-agent}` |
| deepseek-harness | `deepseek-ai/deepseek-harness` | `docs/{architecture,agent-lifecycle,tool-execution-pipeline}.md` |
| zcode | `zai-org/ZCode` | `apps/zcode-cli/packages/core/src/{agent,subagent,tool,runtime-task}/`、根 `AGENTS.md` |

## 1. 提示词接收与分层

| 维度 | khyaihub | opencode | Hermes Agent | pi | deepseek-harness | zcode |
|---|---|---|---|---|---|---|
| 静态/动态分层 | 有：`DESIGN-PROMPT-002` 静态/动态分区 | 有：静态 `session/system.txt` 模板 + 按可用工具名动态填 `${OPENCODE_TOOL_GUIDANCE}`（`session/system-prompt.ts`） | 有：`system_prompt.py` + `prompt_builder.py` 三层 stable/context/volatile，Anthropic cache breakpoints | 部分：`agent-loop.ts` 在 LLM 边界做 context 转换；工具增减以 system message 记录 | 有：`ctx.systemPrompt` 组装 prompt 段 + 工具 schema；增量 append 或全量 rebuild（`docs/architecture.md`） | 有：`subagent/context-builder.ts` + `subagent/system-prompt.ts` |
| Common floor / 统一规则注入 | 有：`constraints.applyCommonFloor`（幂等） | 部分：`session/cwd-instructions.ts` + 模板级规则，**未见**独立 floor 层 | 有：context files + skills + memory/profile 区块 | 部分：prompt templates / extensions / skills，**未见**统一 floor | 有：`docs/core-guidelines` + `systemUpdates()` 提交式注入 | 有：`buildSubagentCommonNotes()`（绝对路径、禁 emoji、禁写报告 .md） |
| 子 agent 范围规则 | 有：`SUBAGENT_EXECUTION_SCOPE`（executor not strategist） | 有：`session/subagent-depth.ts`、`subagent-job.ts`（后台 job、深度、恢复），**未见**范围话术 | 有：`delegate_task`（`agent/subagents/`） | 无默认：README 明说不含 sub-agents/plan mode，需扩展 | 有：subagent activation 决定 runtime tree；Agent Teams 可选共享 task board | 有：`subagent/tool-policy.ts`、`message-steering.ts`、`persistent-memory.ts` |
| 结构化输出契约 | 有：`OUTPUT_CONTRACT` SUMMARY/CHANGES/EVIDENCE/RISKS/BLOCKERS | 部分：`session/interaction-settlement.ts`，**未见**固定五段 | 有：`_verify_created_cards` + `_scan_prose_for_phantom_ids`（DESIGN-ARCH-065） | 部分：`afterToolCall` hook，**未见**固定五段 | 部分：`assistant/message` 落日志，**未见**固定五段 | 部分：`child-run-end.ts` / `completion-notification.ts`，**未见**固定五段 |
| 提示词准入与执行分离 | 有：`taskBoard` 认领 + `workerAgent` 执行 | 有：`Session.prompt` → `session.inbox.enqueued` → `SessionExecution.wake`，准入与执行分离（根 `AGENTS.md`） | 部分：`run_agent.py` 协调 provider/prompt/tool/重试 | 有：steering/follow-up 在 turn 边界轮询（`agent-loop.ts`） | 有：step/turn/inbox，`agent/pre-step` 可 accept/rewrite/reject | 有：`CommandInbox` 串行准入 + Host owner/lease（根 `AGENTS.md`） |

## 2. 工具调用能力

| 维度 | khyaihub | opencode | Hermes Agent | pi | deepseek-harness | zcode |
|---|---|---|---|---|---|---|
| 工具注册表 | 有：`tools/` registry + `toolProtocolAdapter` | 有：`packages/core/src/tool/`（runtime、mcp、read-filesystem、search、patch、todowrite） | 有：`tools/registry.py` 自注册，schema/dispatch/availability/error wrapping，70+ 工具 / 28 toolsets | 有：`agent-loop.ts` 内 tool loadout，参数 schema 校验 | 有：`ctx.tools` scoped registry（`docs/tool-execution-pipeline.md`） | 有：`core/src/tool/` + `permission/` + `hooks/` |
| 执行流水线 | 有：`toolUseLoop` + execute 分派 | 有：每步一次显式 `llm.stream`，**明确拒绝**内存内 tool loop | 有：registry dispatch + 危险命令审批 + 多终端后端 | 有：顺序或并行（工具要求 sequential 则顺序），结果按原序 | 有：call→pre-execute→execute→post-execute→result 瀑布，监听者须 `next()` | 有：tool 调用 + 权限等待 phase（`turn-machine.ts`） |
| native vs text 能力探针 | 有：`toolCallingProbe` + `toolCapabilityStore`（实测落盘） | 未见公开机制 | 未见公开机制 | 未见公开机制 | 未见公开机制 | 未见公开机制 |
| 正面证据 sticky（native 不被 text 覆盖） | 有：`recordVerdict` 拒绝降级，`force` 才可 | 未见 | 未见 | 未见 | 未见 | 未见 |
| 负面证据不扩散 / 通道级记录 | 有：`getVerdictFor` 按 adapter 过滤；`route:` 前缀分区 | 未见 | 未见 | 未见 | 未见 | 未见 |
| TTL 过期重测 | 有：`shouldReprobe` | 未见 | 部分：`/compress` 上下文压缩，**非能力探针** | 未见 | 部分：compaction 重试条件（`agent-lifecycle.md`） | 部分：`compact/` 上下文压缩 |
| 工具调用被截断的处理 | 未见专门机制 | 未见 | 有：可中断 API/工具调用 | 有：token limit 截断 → 所有 call 判失败，要求重发 | 有：失败 step 记录 missing tool results | 部分：`turn-machine` 可恢复错误 |
| 审批 / 权限 | 有：`delegationGate` + 审批通道 | 有：`SessionRunner` 权限，plan agent 默认拒文件编辑 | 有：危险命令审批、容器隔离 | 有：`beforeToolCall` hook 可 block | 有：`tools/pre-execute` 权限+沙箱，one-shot approval，缺答即拒 | 有：`permission/` 目录 + `tool-policy.ts` |

## 3. 幻觉与诚实性

| 维度 | khyaihub | opencode | Hermes Agent | pi | deepseek-harness | zcode |
|---|---|---|---|---|---|---|
| 幻觉检测（phantom task/file） | 有：`_detectHallucinations`（TASK_ID_RE + CHANGES 段 FILE_PATH_RE） | 未见公开机制 | 有：`_verify_created_cards` + `_scan_prose_for_phantom_ids`（DESIGN-ARCH-065） | 未见公开机制 | 未见公开机制 | 未见公开机制 |
| 检测结果阻断完成 | 有：`completionGate`（空输出/幻觉命中 → failTask） | 未见 | 有：验证卡不存在则拒绝 | 未见 | 未见 | 未见 |
| 诚实失败信封（失败不伪装成功） | 有：`success:false` 不写入 worker result；`errorType` 保留 | 部分：`session/error.ts`、`to-session-error.ts` | 有：retries/fallback 显式 | 有：abort 返回 error result，不留无结果 call | 有：`assistant/attempt` 记账，失败不写模型历史 | 部分：`turn-state` 记录 error phase |
| 假阴性防护（"这次没看到"≠"没有"） | 有：`toolCapabilityStore` 明确以"证据缺席"对待 text | 未见 | 未见 | 未见 | 未见 | 未见 |

## 4. 任务处理与并发

| 维度 | khyaihub | opencode | Hermes Agent | pi | deepseek-harness | zcode |
|---|---|---|---|---|---|---|
| 任务看板状态机 | 有：`taskBoard` 7 状态 Kanban + CAS 认领 + 租约 | 部分：`session/run-coordinator.ts` 会话级协调，**未见**跨任务 Kanban | 有：cron jobs（JSON）+ `process_registry.py`，**未见** Kanban | 有：`pi-durable` 持久任务/对话状态，**未见** Kanban | 有：Agent Teams 可选共享 task board（`docs/architecture.md`） | 有：`runtime-task/` + `turn-machine.ts` 显式 phase，**未见**跨任务 Kanban |
| Worker 深度闸 | 有：`maxSpawnDepth=3` | 有：`subagent-depth.ts` | 部分：subagent 可配 provider/model/limits | 无默认（无 subagent） | 有：subagent activation 决定 tree 归属 | 有：`subagent/runner.ts` + `background-stall.ts` |
| 并发闸 | 有：`maxConcurrentChildren=3` | 有：`SessionRunCoordinator` 不同 Session 并发、同 Session 合并 | 有：profile 隔离允许多 agent 并发；subagent 并行 | 有：并行工具执行（受工具要求约束） | 有：工具执行 ordered barriers + size-limited rolling pool | 有：`toolCallId` 跟踪多工具/权限；**无显式锁**（turn-machine） |
| 邮箱 / 消息路由 | 有：`mailbox` + ACK + backpressure + `routeMessage` | 有：`session/inbox.ts` 持久 inbox + steer 优先级 | 有：gateway 消息路由 + 会话解析 | 有：steering/follow-up 队列 | 有：inbox 跟踪队列 + `agent.inject()` | 有：`message-steering.ts` + `CommandInbox` |
| 进程隔离 worker | 有：`processMode` + `ProcessAgent` | 有：`session/execution.ts` 进程级 claim；`process-daemon` 包 | 有：local/Docker/SSH/Modal/Daytona/Vercel Sandbox | 部分：RPC/print 模式，**未见**进程隔离执行 | 有：sandbox 检查（`tools/pre-execute`） | 有：`runtime/` + 多 Host owner/lease |
| Zombie / 中断恢复 | 有：`detectZombies` + requeue/dead-letter + jitter | 有：write-ahead execution claim；启动恢复 claimed Sessions；subagent job 可 resume | 有：retries/fallback + 原子写 + compression lineage | 有：`agentLoopContinue` 从现有 context 续跑；**无自动 backoff** | 有：失败初始化回滚、重试复用 assembly/ToolStep、attempt 记账 | 有：`turn-machine` recoverable error + stale-run protection + mobile replay recovery |
| 任务闭环证据门 | 有：`taskClosureGate` + `completionGate` | 部分：`interaction-settlement.ts` 结算 | 部分：`_verify_created_cards` | 未见 | 部分：`agent/turn-stopping` | 部分：`child-run-end.ts` / `completion-notification.ts` |

## 5. 工程规则与可交付性

| 维度 | khyaihub | opencode | Hermes Agent | pi | deepseek-harness | zcode |
|---|---|---|---|---|---|---|
| 零硬编码 / 端点守卫 | 有：`check-agent-rules.js`（RUNTIME-001） | 部分：`packages/desktop/core/scripts/guardrails.*` | 未见公开守卫 | 未见 | 有：`.oxlintrc` / `architecture-policy` 类检查（未见具体红线） | 有：`architecture-policy.yaml` + `dependency-graph.mmd` + `pnpm typecheck/lint` |
| 状态透明（动作+目标+进度） | 有：RUNTIME-002，6 token 自动检 | 未见 | 未见 | 未见 | 未见 | 未见 |
| 活动式超时（滑动，不硬 kill） | 有：RUNTIME-003，idle watchdog | 部分：`session/stop-tree.ts`；**未见**活动式口径 | 有：API/工具可中断，**未见**活动式口径 | 部分：abort 机制，**未见** idle 重置 | 有：timeout 在 `tools/execute` 瀑布，**未见**活动式口径 | 部分：`background-stall.ts` |
| 新机制四阶段升阶（S1–S4） | 有：PROCESS-008，样本量毕业 | 未见 | 未见 | 未见 | 未见 | 未见 |
| 修复先复现 / 新增先提问 / 删除先报部位 | 有：RUNTIME-007/008/009（S1） | 未见 | 未见 | 未见 | 未见 | 未见 |
| 依赖来源原生（官方源） | 有：PROCESS-013（S1） | 未见 | 未见 | 未见 | 有 `.gitlab-ci.yml`，未见镜像红线 | 未见 |
| 可交付性基线 D1–D10 | 有：PROCESS-014（S1） | 未见 | 未见 | 未见 | 未见 | 未见 |
| 版本多真源同步 | 有：`check-version-sync.js`（3 轨 10 源） | 未见 | 未见 | 未见 | 未见 | 未见 |

## 6. 短板清单（按影响排序）

只列**本仓源码可核实**的短板，不列"别人有而我们没有"的装饰性功能。

| # | 短板 | 证据 | 影响 | 修法 |
|---|---|---|---|---|
| S1 | **重启后 running 任务恢复依赖副作用**（**已补，P0**） | `taskBoard.js:549-557` 的 `expireStaleClaims` 只在 `listTasks()` 被调用时触发；`workerAgent.detectZombies` 只扫内存 `_workers` Map，重启后 Map 为空，无人 reap | 进程重启后，未完成任务的 claim 过期也不会自动回 ready，任务卡在 running；只有恰好有人列看板才恢复 | 启动时显式跑一次 `expireStaleClaims` + 对 `status='running'` 且 claim 过期的任务 `requeueTask`；或 coordinator 启动扫描 |
| S2 | **子 agent 不能跨重启 resume**（**已补，P2 诚实边界版**） | worker 是进程内 async task（`workerAgent.js` `_workers` Map）；重启即丢，任务只能靠 S1 的 claim 过期回队列重跑 | 长任务重跑成本高，且丢失中间上下文 | 持久化 worker 的 session/attempt 记录，启动时按 claim + attempt 续跑（对照 opencode `subagent-job.ts`） |
| S3 | **relay 通道无 prompt cache breakpoint**（**已补，P1**） | `claudeAdapter.js:2952-2974` 已有 stable-prefix 打点；relay / DeepSeek anthropic 端点此前全仓仅此路径无 `cache_control`（adapters 目录扫描：仅 claudeAdapter 命中） | 多轮对话与长系统提示重复计费/延迟 | 在 Anthropic 分支对 system 末块 + tools 末项打 `cache_control: ephemeral`；官方端点默认开、中转需 `KHY_PROMPT_CACHE=1` |
| S4 | **工具执行缺统一 pre/post seam** | `services/tool/toolUseLoop*.js` 已拆 20+ 文件，但未见类似 deepseek `tools/pre-execute` 的瀑布式统一插口 | 审计、权限、遥测每个扩展点各改一处，新增横切能力成本高 | 不是紧急项；等出现第二个横切需求（如统一工具审计）再抽 seam，避免为架构而架构 |
| S5 | **能力探针只覆盖本仓模型通道** | `toolCapabilityStore` 按 model/adapter 记录，外部 agent 资产（opencode/zcode 等）不经过它 | 外部 agent 的工具能力仍靠静态声明 | 若外部 agent 走同一 gateway，可复用；否则暂不做 |

**优势项（不要在对比中自我否定）**：证据不对称（native sticky / text 不扩散 / 通道分区 / TTL）、幻觉门与完成门强绑定、7 状态 Kanban + 租约、四阶段升阶与三模态反馈——这四项在其余 5 个项目公开源码中**未见等价物**。

## 7. 最值得做（ROI 排序）

| 优先级 | 事项 | 状态 | 落点 | 验证 |
|---|---|---|---|---|
| **P0** | 启动恢复（S1） | **已落地 2026-12-14** | `coordinator/taskBoard.js`：`_initDb` 首次开库跑 `expireStaleClaims` + `deadLetter`；导出 `recoverStaleClaims()`；同时修 `_dbPath()` 的 `getDataDir`→`resolveDataPath`（旧写法在全新数据家把 taskboard.db 建成目录，SQLite 永久打不开）+ 历史目录隔离 | 单测 `taskBoard.recoverStaleClaims.test.js` 3/3；真实 SQL e2e：claim(TTL=1ms) → 重启 → `status=ready` **PASS**；`tests/taskBoardBusyRetry.test.js` 2/2 与 `ownerLease.test.js` 16/16 不回归 |
| **P1** | prompt cache breakpoint（S3） | **已落地 2026-12-14**（补 relay 路径） | `gateway/adapters/relayApiAdapter.js`：`_applyPromptCacheBreakpoints`，system 末块 + tools 末项；官方 Anthropic 端点默认开，`KHY_PROMPT_CACHE=1` 强制、`=0` 关 | `relayApiAdapter.promptCache.test.js`（6/6 绿） |
| **P2** | 子 agent 跨重启 resume（S2） | **已落地 2026-12-14（诚实边界版）** | `coordinator/workerAttemptStore.js`（attempt 落盘/恢复）+ `workerAgent.js` 接线（spawn 时自动恢复、完成/失败/zombie 落记录） | `workerAttemptStore.test.js`（5/5 绿） |
| **P3** | 工具 pre/post seam（S4） | 明确不做（无第二个横切需求） | `services/tool/toolUseLoopCore.js` | — |

**P2 的能力边界（如实标注）**：跨重启做到「attempt 可审计 + 标 interrupted + 带 taskId 的任务回队列重新派发」，**不**恢复模型上下文、不续写半截输出。opencode 的 child-session 续跑需要持久化会话，成本另评。

**P1 的实测范围**：claudeAdapter 原本已在 stable-prefix 模式打 `cache_control`（`claudeAdapter.js:2952-2974`）；本次补的是 relay / DeepSeek anthropic 端点这条此前完全没有断点的路径。中转商默认不打（避免 400 unknown field），需要时用 `KHY_PROMPT_CACHE=1` 显式开。

**明确不做**：
- 不引入 Agent Teams / 共享 task board（khy 的 taskBoard + 租约已更强）；
- 不复制 Hermes 的 SOUL.md 人格层（与 Khy OS 定位不符）；
- 不把 pi 的"默认无 subagent"当优点去砍能力；
- 不为"对齐"给每个工具加 hook（S4 只在有第二个横切需求时做）。

## 8. 读法

- 本矩阵每格都要能回指 §0 的路径；"未见"只表示该仓公开内容没找到，**不得**在对外材料中写成"无"。
- 若要把某格从"未见"升级为"有/无"，必须给出 `file:line` 或官方文档段落，否则保持"未见"。
- 本矩阵是 MGMT-RPT-035 的运行时补充，不替代其项目清单。
