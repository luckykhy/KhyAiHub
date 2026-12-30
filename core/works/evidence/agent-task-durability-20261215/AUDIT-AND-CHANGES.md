# Agent 任务持久化 / 断点恢复 / 幂等执行 —— 审计与最小修改报告

日期：2026-12-15　分支：`feat/terminal-structure-hybrid`

## 一、审计结论

现有能力**分散但扎实**，缺少把「一次 Agent 任务」串起来的统一运行账本：

| 现有模块 | 已具备 | 缺口 |
|---|---|---|
| `coordinator/taskBoard.js` | SQLite CAS 认领、7 态看板、`claim_expires` 启动恢复 `expireStaleClaims` | 面向 coordinator 任务，非对话任务；无逐轮事件流 |
| `coordinator/workerAttemptStore.js` | attempt 落盘、跨重启 running→interrupted | 只记 spawn 起止，无工具调用/结果 |
| `services/sessionPersistence.js` | 会话 JSONL 双轨 + fsync + 单写者租约 | 以 session 为主键，无 task 状态/幂等收据 |
| `services/tool/toolLoopJournal.js` | 逐轮 start/iteration/end、`findIncompleteRuns` | 只有 name/ok/耗时，无 call id 与结果内容；非任务状态机 |
| `tasks/largeTaskRuntimeStore.js` | 11 态状态机 + `idempotency_key` + 事件/检查点 | 面向 large task 编排，未被对话 Agent 复用 |

**核心缺口**：没有一个以 `(task_id, session_id)` 为主键、把「每轮模型请求 → 工具调用 → 工具结果 → 终态」串成**可游标续传事件流**、并提供**工具调用级幂等收据**的层。结果是：
- SSE 断开/页面刷新只能整段重放或凭模型重新判断 —— 后者会重复执行已成功的副作用；
- 副作用工具无调用级去重，网络抖动可导致重复提交/删除/写入。

## 二、最小修改（未重写 Runtime，未覆盖任何已有改动）

新增一个自包含叶子模块 + 独立路由 + 单行挂载，核心文件 `toolCalling.js`/`server.js` 本身无未提交修改：

1. **新增** `src/tasks/agentTaskLedger.js`（约 480 行）
   - 每任务独立目录 `<jobs>/agent-tasks/<taskId>/`：`task.json`（状态）+ `events.jsonl`（追加事件）+ `receipts.json`（幂等收据）+ `cancel.flag`（取消锁）；原子写复用 `utils/atomicWriteJson`，路径走 `dataHome`。
   - 7 态状态机 `pending/running/waiting/success/failed/cancelled/interrupted`，终态不可逆、迁移带 CAS 语义。
   - 事件单调递增 `seq`；`getEventsSince(taskId, cursor)` 供 SSE 续传。
   - `beginTool` 幂等闸门：`success`→replay 缓存结果；`in_progress`→waiting 去重；`retry` 仅对 owner 进程已死者放行。键 = 显式 callId 或参数规范化哈希。
   - `summarizeResume` 只依据落盘事件/收据，**不凭模型重新判断**是否执行过。
   - `recoverInterrupted` 按 owner pid 存活性把遗留活动任务标 `interrupted`（不猜续跑，安全优先）。
   - 门控 `KHY_AGENT_TASK_LEDGER=0` → 写全 no-op、读走内存视图，逐字节不影响既有行为。

2. **新增** `src/routes/agentTasks.js`：`GET /api/agent-tasks/:id/events`（SSE，`Last-Event-ID` 游标续传）、快照/取消/收据只读端点。路由内自带认证。

3. **接线**（opt-in，最小侵入）
   - `src/services/tool/toolCalling.js`：`executeTool` 入口加幂等闸门，仅当调用方传 `traceContext.ledgerTaskId` 且为写工具时介入；回放命中在权限网关**之前**返回（已成功副作用不二次审批）；未传时行为逐字节不变。`gatewayDecision` 检查整块原样保留，仅位置移到闸门之后。
   - `server.js`：单行挂载路由 + 启动时 `recoverInterrupted()`。

## 三、9 个目标覆盖

| 目标 | 落点 |
|---|---|
| 1 独立 task_id/session_id/状态/执行记录 | `createTask` + 每任务目录 |
| 2 每轮请求/工具/结果/终态持久化 | `recordModelRequest` / `beginTool` / `finishTool` / `transition` → events.jsonl |
| 3 刷新/SSE 断开后恢复 | `getEventsSince(cursor)` + SSE 路由 `Last-Event-ID` |
| 4 重连不重复成功工具 | `beginTool` success→replay + `executeTool` 闸门前置回放 |
| 5 副作用工具幂等 | 写工具 opt-in + callId/规范化哈希键 + 收据 |
| 6 七态区分 | `STATUS` + `TRANSITIONS` |
| 7 异常退出识别/恢复/中断 | `recoverInterrupted`（pid 存活判定，幂等） |
| 8 取消持久化 + 禁止后台 | `cancel.flag` + `cancelTask` + `shouldStop` |
| 9 恢复以历史为准 | `summarizeResume` / `hasSuccessfulTool` 只读落盘记录 |

## 四、真实测试证据

见同目录 `test-evidence.txt`。摘要：
- 账本单元 **13/13**、端到端 **5/5**、相关回归 **14/14 + 7/7** 全绿。
- 端到端包含：真实 HTTP SSE 断线→`Last-Event-ID` 续传不重放；真实子进程启动恢复标 interrupted；真实 `executeTool` 命中收据时工具 handler **0 次执行**（`replay:true, realExecDelta:0`）；多会话并发隔离。

> 说明：测试进程会探测 Windows 注册表触发沙箱的 `reg.exe` 黑名单提示，属测试环境探测噪声，与本次改动无关；所有测试结果均已完整输出。CI 守卫 `check-agent-rules.js` 的 2 errors/21 warnings 全部来自工作区已存在的打包产物 `core/works/ship/npm/bundled/runtime/khy/bundle.mjs`，本次新增文件零命中。

## 五、接线提示（调用方需做一处）

Agent Runtime 若要把对话任务纳入账本，在 `executeTool` 的 traceContext 传入 `ledgerTaskId`（及可选 `callId` 作为幂等键），并在任务开始/结束处调用 `createTask`/`transition`。未接时现有路径完全不变 —— 这是刻意的可回退最小面。

## 后续修正：bundle.mjs 的 21 条 warning（同日）

上表中的 21 条 `no-opaque-status` 经复现确认为**误报**：守卫按物理行提取引号字面量，
而 minified 产物单行可达 58 万字符，跨引号错配后把整段代码当成一个字面量；实际命中
词来自 mime 表的 `wordprocessingml`、HTTP 102 的 `"Processing"` 以及 `text:` / `onChunk:`
接线标识，没有一条是给用户看的含糊状态文案。

修正方式：在 `scripts/ci/check-agent-rules.js` 增加 `isGeneratedBundlePath()`，仅对
`bundle.mjs`（esbuild 派生副本，源码在仓内且被直接扫描）豁免 `no-opaque-status`；
其它规则一律不变。新增 2 条回归测试（产物不报 / 同内容在普通源码照报）。

复验：`node --test scripts/tests/check-agent-rules.test.js` → 41/41 通过；
`node scripts/ci/check-agent-rules.js --changed` → **0 warning**，仅剩 2 条
`no-hardcoded-abs-path`（bundle 内的测试固件 `claudeCode.test.js` 副本，本次按范围保留）。
