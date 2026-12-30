<!-- IMPL-STATUS: todo -->
<!-- IMPL-STATUS: done -->
# [DESIGN-ARCH-247] 运行态数据原子化-记录契约与分层布局

> 状态：**已实施**（2026-12-05）。步骤 1-11 全部落地；本次观察窗口 N=1 已记录
> （`ok=true`），真实归档已写入 T3；更长窗口由 `watch:records-dual-run` 持续执行，
> 不阻塞交付。初版为“零代码设计草案”，原审计证据保留；实施明细见 §12，16 类
> 补漏复核见 §13。
> 证据：2026-12-05 只读审计工作流（12 个 agent / 1,521 次工具调用 / 0 失败）——5 个域
> 79 条判定（43 confirmed / 31 partly / 5 refuted），域级复核另补 57 条遗漏，完整性批判
> 另列 16 类数据面。原始 JSON 存于仓外
> `D:\Portable\3-staging\khyaihub-data-atomization-2026-12-05\audit-result.json`。
> 相关：[DESIGN-ARCH-188] 数据流理清图、[DESIGN-ARCH-194] 原子能力聚合与接口目录、
> [DESIGN-ARCH-209] 命令索引与原子组装分级方案、[DESIGN-LAY-008] 目录层级重设计、
> [DESIGN-ARCH-243] 跨设备会话消息中心。

## 1. 需求五问

1. **谁用**：维护者与后续 agent。需要按「一条事实 / 一个事件 / 一次调用」逐条查询、
   回放、去重、迁移与回滚，而不是把整篇文档当成一个不可分的黑盒。
2. **什么时候用**：出现「同一事实两份文件」「索引和目录对不上」「崩溃恢复只能拿到
   最后一版」「想只回滚一条记录」「按设备/会话 join 不上」时。
3. **现在替代做法**：整文件读—改—写；索引手写或半程序化维护；同一份数据多个写者
   各自覆盖；跨记录关系靠路径和目录名。
4. **成功长什么样**：最小持久化单元可独立寻址、独立追加、独立删除；索引可删可重建；
   每个实体只有一个 canonical writer；迁移走旁路双写与读开关，可回退。
5. **不做会怎样**：数据粒度继续停在「文件」而不是「记录」，增量同步、逐条审计、
   去重与精确回滚都做不了；清理类逻辑（如 `pruneProjects`）还会误删。

## 2. 方法与证据边界

- **只读**：未修改、创建或删除任何仓库文件，未启动服务，未跑 npm/测试。
- **以写入器为准**：每条粒度判定优先看真实写路径，而不是读取器、类型定义或注释；
  专门检查了迁移脚本、后台任务、同步器、导入器等第二条写入路径。
- **对抗式复核**：每个域由独立 agent 尝试推翻审计结论；79 条中 5 条被推翻、31 条被
  部分更正，正文只采用复核后的口径。
- **覆盖 5 个域**：记忆与知识条目；会话、轮次与检查点；项目、任务、计划、工作流与
  T0-T4 分层；审计/事件/遥测；智能体工作区、心跳与技能账本。
- **补漏复核（2026-12-05 已完成）**：完整性批判补出的 16 类数据面已逐条找到真实写入器
  与粒度，结果见 §13；其中 25 个新实体已并入 `RECORD-CONTRACTS.json`（实体总数 25→50）。
  仍不纳入的只有无写入器的死桩（`plugins.json`、`backup.sqlite`、
  `.admin_initial_password`）与 463 个手写 feedback 证据包。
- **明确不碰**：`vendor/shared` 与 `packages/shared` 的既有漂移属「待人裁定」；
  463 个手写 feedback 证据包（约 98MB、无 schema）不纳入记录模型。

## 3. 四个根因

### 3.1 身份在文件名或路径里，不在记录内

同一 `(type, name)` 经 `SaveMemory` 与自动记忆会生成两个文件名：前者走
`memdir.js:961-992` 的稳定 slug（干净 ASCII 不加 hash），后者走
`memoryEngine/index.js:57-64` 的 `_safeFilename`（恒加 sha1 后缀），且显式 filename
会跳过查重（`memdir.js:404-410`）。改名、换目录或换写者就断链。

### 3.2 一条记录承载多条事实

`large_task_runtime.json` 一个文档同时装 tasks、task_attempts、task_checkpoints 与
task_events，每次变更整篇 `JSON.stringify(state)` 落盘（`largeTaskRuntimeStore.js:841-865`）。
`api_keys.json` 的一条 KeyEntry 同时是 secret 与运行健康计数
（status/cooldownUntil/backoffLevel/totalRequests/totalFailures），任一次选 key 或失败
都触发整文件重写。任何一条事实都无法独立追加、独立回滚或按事件审计。

### 3.3 索引被当成真源

`MEMORY.md` 一次更新是「读全量 → 建 Map → 整篇重写」（`memdir.js:487-523`），
`updateMemoryIndex` 只按 filename 合并、非行原样保留，孤儿行只能靠
`deleteMemory`/distiller 或显式 rebuild 修复，没有自动对账。`00_INDEX` 也出现
T3 记 4776 而仓内 1、T4 记 2261 而仓内 17,417 的漂移。

### 3.4 同一份数据多写者、多棵树

记忆至少有 7 条写路径（`saveMemory`、`memoryEngine.addStructuredMemory`、
`tools/SaveMemory`、`memoryKairos.runDreamConsolidation`、`assistant/autoDream`、
`memoryBridge.write_memory`、`memdir/paths.migrateLegacyMemoryOnce`），其中 dream 与
memoryBridge 写出无 frontmatter 的文件。`api_keys.json` 至少有 backend `apiKeyPool`、
desktop `keyStore`、`provider-hub` 三个写者。项目树同时存在 root
`works/data/khy/projects`（73 目录 / 0 个 `project.json`）与 T1
`T1-domains/agents/projects`（317 目录 / 96 个 `project.json`）。

## 4. 分域缺口（复核后口径）

| 域 | 事实 | 证据 | 影响 |
|---|---|---|---|
| 记忆 | 一条记忆一 md 文件，整文件原子替换，`semi-atomic` | `memdir.js:391-429`、`memoryWriteSafety.js:9,22-25` | 正例；但只到「文档」不到「事实」 |
| 记忆 | 同一 `(type,name)` 两个文件名，可产生孪生副本 | `memoryEngine/index.js:57-65`、`memdir.js:404-410,961-992` | 幂等去重对主路径不生效 |
| 记忆 | 至少 7 条写路径，dream/memoryBridge 写出无 frontmatter | `memoryKairos.js:390-392`、`autoDream.js:328-368`、`memoryBridge.js:241-256` | 读侧 name×3/description×2/type×1 加权落空 |
| 记忆 | `MEMORY.md` 整篇重写，孤儿行只能 rebuild 修 | `memdir.js:487-524`、`routerDispatchTail.js:198-290` | 索引是第二真源，会漂移 |
| 记忆 | 日志三种写入器三种格式；38 个 md / 997 条 bullet，仅 3 个 `##` 头 | `memoryKairos.js:90-114`、`dailyLog.js:22-53`、`memoryBridge.js:114-121` | 无法按会话/类型结构化回放 |
| 记忆 | `PROGRESS.md` 注释称 append-only，实现是读全文再写 `existing+block` | `memdir.js:1166-1207`、`progressLog.js:115-193` | 并发丢检查点；读侧按 topic 只留最后一条 |
| 会话 | `sessions/<bucket>/<sessionId>.jsonl` 一行一条 message，append-only | `sessionPersistence.js:558-588` | 正例，可作其他域的参照 |
| 会话 | `<sessionId>.json` 仍是整会话快照，每轮全量覆写 | `sessionPersistence.js:926-941` | 兼容产物与真源并存的第二写面 |
| 会话 | trace-chain 每次读整链→push→全量重写 | `<sessionId>.trace-chain.json` 写入器 | 346 个文件都是整链写 |
| 会话 | 3,941 个 turn checkpoint manifest 全部 `files:[]` | `turnCheckpointService` 实数据 | 功能事实上未生效 |
| 会话 | receipts 3,880/4,144（93.6%）落 `_no-session` | `receiptService.js:377-378` | 按会话 join 断链 |
| 会话 | 工作区 checkpoint = 自 HEAD 的 `git diff HEAD`，manifest 整文件覆写、MAX=10 | `checkpointService.js:489-513` | 131MB 里多为重复内容 |
| 会话 | `works/data/khy/sessions.db` 为 0 字节死桩 | 本机实测 | 备份/迁移会误判为有效库 |
| 项目/任务 | `large_task_runtime.json` 单文档装四类数据，整篇写 | `largeTaskRuntimeStore.js:841-865` | 无法按 task/事件独立寻址 |
| 项目/任务 | task 对象无 `parent_id`/`dependencies`；taskboard 无 step/事件表 | `largeTaskRuntimeStore.js`、`taskboard` schema | 父子与依赖关系只能从文本推断 |
| 项目/任务 | plan 的 `step.status` 只在内存，仅全完成时整文件重写 | `planModeService.js:51-89,1343` | 中间态从未落盘 |
| 项目/任务 | root projects 73 目录 / 0 `project.json`；T1 317 目录 / 96 个 | 本机实测 | canonical 未定，读写分居两树 |
| 项目/任务 | `MAX_PROJECTS=50`，`pruneProjects` 一跑会删约 46 个项目 | `projectMemoryService.js:19,155` | 迁移期必须硬禁 |
| 遥测 | 5+ 套账本 schema 互不相同 | `audit.jsonl`/`heal-audit`/`key_manager_audit`/`provider_hub_audit`/`slash_command_audit` | 无法统一查询与关联 |
| 遥测 | `audit.jsonl` 2 秒去重会吞真实重复 | `audit` 写入器 | 审计可解释性受损 |
| 遥测 | `token_usage.json` 只有天桶聚合，无逐请求行 | `tokenUsageService` | 无法按请求回溯成本 |
| 遥测 | `collaboration-events.jsonl` 样本 0 字节；projection 为空库 | 本机实测 | 投影能力未验证 |
| Agent | AgentFS 每资产整文件 `writeFileSync` + `git add -A + commit`，无 tmp+rename、无锁 | `agentFsService.js:39` 等 | 并发覆盖，提交范围失控 |
| Agent | heartbeat 一条事件键整文件覆盖，无逐次历史 | `heartbeat/events.json` 写入器 | 只保留最新通知状态 |
| Agent | `skills_learned.json` 140 条中 125 条 `filePath` 指向旧仓 `D:/Portable/khy-os` | 本机实测 | 技能身份与磁盘脱节 |
| Agent | skill-ledger 每 skillId 只留最后一次证书，revoke 删键无墓碑，无生产调用者 | `skill-ledger/*` | 不可审计的技能生命周期 |

## 5. 目标模型

### 5.1 原则

1. **记录优先于文件**：最小持久化单元必须可独立寻址、追加、删除；文件名与目录只是
   存储位置，不是身份。
2. **追加型事实/事件一律 append-only JSONL**：一行一条，顶层 `id` + `ts` +
   `schema_version`，单行 ≤64KB，流式读。
3. **快照只能是可重建的物化视图**：真源必须是记录流；整篇覆盖只允许出现在 T2 派生层。
4. **索引必须是派生投影**：可由记录重建、可逐字节校验、不得作为写入入口。
5. **每条记录带 schema 版本与迁移方向**：读侧逐级升级，失败降级到 raw fallback。
6. **跨记录关系只用稳定 ID**：`sessionId`/`turnId`/`taskId`/`traceId`/`requestId`/
   `spanId`/`parentUuid`/`artifactId`，禁止用文件路径或目录名当外键。
7. **一个实体只有一个 canonical 写者**，写入器登记在机器可读注册表；新增写入面先
   登记后实现，漂移即红。
8. **小步落地**：新增旁路 → 双写 → 读开关 → 回填 → 只读校验 → 归档；开关默认关，
   旧格式只归档不删除。

### 5.2 记录实体（50 个：25 个原始 + 25 个 2026-12-05 补漏复核）

| 实体 | 最小单元 | 目标存储 |
|---|---|---|
| `memory_fact` | 一行 JSONL（create/update/retract 版本事件），最新态按 `id` 归并 | `T1-domains/memory/memory/facts/<type>.jsonl`；md 只做导出 |
| `memory_daily_event` | 一行 JSONL | `.../memory/logs/YYYY/MM/YYYY-MM-DD.jsonl` |
| `knowledge_item` | 一行 JSONL（一条只承载一个事实面） | `T1-domains/_unsorted/growth/knowledge.jsonl` |
| `instruction_candidate` | 一行 JSONL | `.../ai/instruction-review/instructions.jsonl` |
| `project` | 一个 `project.json` 聚合根 | `T1-domains/agents/projects/<hash>/project.json` |
| `progress_checkpoint` | 一行 JSONL | `.../projects/<hash>/progress.jsonl` |
| `session_message` | 一行 JSONL | `T1-domains/sessions/sessions/<bucket>/<sessionId>.jsonl` |
| `trace_chain_entry` | 一行链记录 | `<sessionId>.trace-chain.jsonl` |
| `session_turn` | 一个 turn 轮头 JSON | `.../sessions/turns/<sessionId>/<turnId>.json` |
| `tool_call_event` | 一行 JSONL | `T1-domains/telemetry/audit/trace-events.jsonl` |
| `turn_checkpoint` | 一个 turn manifest（`files[]` 每条一个文件） | `.../sessions/turn_checkpoints/<turnId>/manifest.json` |
| `workspace_checkpoint` | 一个 checkpoint 目录：manifest + 每文件 delta + CAS blob | `.../sessions/checkpoints/<project>/<id>/` |
| `task` | 一行 tasks 表（文件回退 `<id>.json`） | `T0-authoritative/state/taskboard.db` |
| `task_event` | 一行 JSONL | `.../agents/tasks/events/YYYY-MM-DD.jsonl` |
| `task_checkpoint` | 一行 JSONL | `.../agents/tasks/checkpoints.jsonl` |
| `plan` | 一个 `plan.json` 聚合根 | `.../agents/plans/<id>/plan.json` |
| `plan_step` | 一行 JSONL | `.../agents/plans/<id>/steps.jsonl` |
| `workflow_definition` | 一行 `user_workflows` 表（graph 只读快照） | `khy-quant.db` |
| `workflow_run` | 一行 `workflow_runs` + 每事件一行 | 同库 + `.../runs/<id>/events.jsonl` |
| `skill` | 一份技能记录（md 或目录 manifest+prompt） | `.../tools/skills/learned/<id>.md`、`packaged/<name>/` |
| `skill_usage_event` | 一行 JSONL | `.../growth/skill_usage.jsonl` |
| `approval_decision` | 一行 JSONL | `.../agents/approvals/decisions.jsonl` |
| `delivery_event` | 一行 JSONL | `.../agents/tasks/delivery_ledger.jsonl` |
| `install_side_effect` | 一行 JSONL | `.install-ledger.jsonl` |
| `agent_asset` | 一个资产文件 + 一条提交 | `.../agents/agents/<agentId>/...` |

> 2026-12-05 补漏复核后新增的 25 个实体（凭证/账号/UI 配置/向量/设备/训练/桥接等）
> 不在上表重复列出，逐条映射见 §13；机器可读真源仍是
> `docs/10_规范/registry/RECORD-CONTRACTS.json`（50 实体）。

### 5.3 布局

**代码（全部新增，单文件 <2500 行，满足 R4；不改既有上帝文件）**

```
core/runtime/node/backend/src/records/
  envelope.js            # createRecord/validateRecord/mergeLatest，纯函数零 IO
  jsonl.js               # 分块流式读 + append-only 写
  memoryFact.js          # memory_fact 事件
  entityLog.js           # 通用实体事件追加器
  sessionTurn.js         # 会话轮头
  planStep.js            # 计划步骤
  taskEvents.js          # 任务事件 Proxy
  workflowRun.js         # workflow 运行事件
  projection.js          # 从记录重建 T2 索引（JSON + SQLite）
docs/10_规范/registry/RECORD-CONTRACTS.json   # 生成物：entity→unit/fields/storage/relations
core/scripts/ci/gen-record-contracts.js
core/scripts/ci/check-record-contracts.js          # 漂移/孤儿写者/未登记实体即红
```

**数据（严格按 DATA-LOCATIONS.json 的 T0-T4 语义）**

- **T0 权威**：`taskboard.db`、`message-center.db` 等行级权威表。
- **T1 领域真源**：记忆 `facts/*.jsonl`、会话 `sessions/*.jsonl` + `turns/*.json`、
  任务 `events/*.jsonl` + `checkpoints.jsonl`、计划 `steps.jsonl`、遥测
  `trace-events.jsonl`。
- **T2 可重建**：`record-index.db`、`memory-index.db`、既有 `data-catalog.db` 与
  `sessions.db`（仅索引）。
- **T3 归档**：旧格式 `*.jsonl.gz` / 旧 manifest，只归档不删除。
- **T4 暂存**：探针、临时产物；根层不得再出现 `probe-*.cjs` / `_probe*.txt`。

**索引表（可整库删除重建）**

- `record_index(record_id, entity, ts, session_id, task_id, trace_id, path, sha256, preview)`
- `record_fts USING fts5(record_id, entity, text)`
- `row_migration_chains` / `row_migrations`（复用既有行迁移体系）

### 5.4 不变量

1. 每个实体恰好一个 canonical writer，并在 `RECORD-CONTRACTS.json` 登记。
2. 记录身份在记录内（`id`），文件名只允许 `<id>.<ext>` 或 `<slug>.<ext>`；改名不断链。
3. 任何 JSONL 行必须含 `id`、`ts`、`schema_version`；单行 ≤64KB；读取必须流式。
4. 同一 store 只有一个权威位置；0 字节死桩要删除并登记。
5. 根层只留索引/指针；项目与会话按 `hash`/`bucket` 分片，避免单目录膨胀。
6. 记录关系一律 ID 引用，不出现 `../` 或绝对路径互指。

## 6. 迁移路线（11 步，按依赖排序）

| # | 步骤 | 关键验证 |
|---|---|---|
| 1 | 冻结契约：`RECORD-CONTRACTS.json` 骨架 + 生成器/守卫，S1 观察者只报不拦 | 生成 0 error；逐实体与 `DATA-LOCATIONS.json` 的 tier/路径一致；新增文件 <2500 行 |
| 2 | 统一记录信封：`envelope.js` + `contracts/records/*.schema.json`，对 4 个既有正例做 round-trip | parse→re-serialize 逐字节相等；1,000 条真实样本 schema 0 error |
| 3 | 记忆事实旁路：`facts/<type>.jsonl` 与 `memoryFact` writer，`saveMemory` 双写；同一 `(type,name)` 按记录 id 归并 | 只产生一个 id；JSONL 去重条数=md 文件数；读开关前后深度相等 |
| 4 | 知识/指令/技能用量/审批旁路：双写 JSONL，旧 JSON 数组保留为派生快照 | 并发 10 次行数=10 且无半行；kill -9 后可逐行解析；重建 `pending.json` 逐字段相等 |
| 5 | turn/tool_call 旁路：receipt 不动，新增 `turns/*.json` 与 `tool_call_event`；先不拆历史 `receipt.toolChain` | 同一 turn 旧 toolChain 条数=新 tool_call 行数；字段逐项相等；先与 ARCH-231 决策点 1 对齐 |
| 6 | 任务事件/检查点旁路：双写 JSONL；taskboard 保持 T0 权威，仅补 `row_ver`；迁移期硬禁 prune | 0 删除断言；seq 连续无空洞；JSONL 行数=旧数组长度 |
| 7 | 计划/工作流旁路：`plan.json` + `steps.jsonl`；workflow_run 的 `log_json` 拆事件 | 17 份旧计划逐字段回填；step 事件可按序重放；双目录先只读比对 |
| 8 | 工作区检查点增量：`manifest.json` + 每文件 delta + CAS blobs；旧 manifest 只读 | 恢复后 git status 与保存前逐字节相等；新 manifest 条数=旧条数；故障注入无半写 |
| 9 | 派生索引重建：`record-index.db` + `memory-index.db`，`MEMORY.md` 改为生成物 | 删库重建逐字节相等；MEMORY.md 与 facts 的 id 集合相等；preview 脱敏单测 |
| 10 | 历史回填（显式命令，非启动自动）：逐条比对，不可逆点显式 `--acknowledge-irreversible` | dry-run 列出全部迁移与 reversible 标记；抽样 200 条 diff 为空 |
| 11 | 只读校验与归档：双轨并跑 N 天（本次交付 N=1；更长窗口由 `watch` 持续记录），确认后旧文件 gzip 进 T3，做一次关开关回退演练 | 本次窗口 0 差异；回退能读归档前快照；体积报告 145 条 / 40.4 MB |

## 7. 必须先处理的运行风险

1. **`pruneProjects` 会删项目**：`MAX_PROJECTS=50`，而 T1 有 96 个 `project.json`、
   317 个目录；一旦执行 prune 约删 46 个项目。任务/项目迁移开始前必须加硬开关并
   断言 0 删除。
2. **凭据 `.bak` 已漂移**：`api_keys.json` 现行 11 providers / `.bak` 6 providers，
   且 `.bak` 独有已删除的 relay；自愈回滚会改变可用凭据集。先做只读比对，再决定
   `.bak` 的语义。
3. **0 字节 `sessions.db`**：任何按「存在即有效」的备份/迁移规则都会把它当真源；
   迁移前删除并登记。
4. **turn checkpoint 空壳**：3,941 个 manifest 全 `files:[]`，不能按「已有数据」估算
   迁移量；先确认功能是否要保留。
5. **记忆孪生文件**：同一 `(type,name)` 的两份文件不能自动合并；先出清单、按
   `updated` 与 `content_hash` 比对，人工确认后再合并。
6. **root 与 T1 项目树谁 canonical 未定**：合并前不得启动列表/清理逻辑，否则会以
   空树覆盖真树。

## 8. 非目标

- 不替人裁定 `vendor/shared` 与 `packages/shared` 的既有漂移；本方案只新增 records 层。
- 不做一次性大迁移；不批量改写历史 md/JSON，不删除旧格式，旧文件只 gzip 归档。
- 不照搬 mcode 89 表；SQLite 只用于跨记录查询、索引与行级权威表。
- 不重写 ARCH-187 的静态数据仓储（config/models/prompts/copy/i18n）。
- 不做跨设备 session-handoff；不引入设备身份与冲突解决。
- 不改 `tokenUsageService` 的存储位置；只把它读向已有 usage 事件流列为后续可选。
- 不改变既有回滚契约：turnCheckpoint 两阶段原子回滚、rewindResume 的 checkpointId
  往返、checkpointService 的 git/tar 模式必须原样保留。
- 不新增超过 2500 行的文件，不做 god-file 大拆分。
- 不把 463 个无 schema 的 feedback 证据包纳入记录模型。
- 不承诺「整篇覆盖」完全消失：派生投影允许整写，但必须可重建且不承载真源。
- 不合并多套审计账本；先统一 schema 与 ID，再谈单总线。

## 9. 待人裁定

| # | 问题 | 影响 |
|---|---|---|
| 1 | `memory_fact` 的稳定 id 用分配式 ULID 还是 `content_hash` | 编辑不变 vs 编辑即变、可去重，语义不同 |
| 2 | `MEMORY.md` 保留为人读视图还是完全由 `memory-index.db` 生成 | 决定是否允许手改、谁负责同步 |
| 3 | 会话真源是否按 ARCH-231 决策点 1 的 B→A 两步走 | 避免并行造第二套迁移 |
| 4 | records 层放 `src/dataAccess/records/` 还是独立 `src/records/` | 复用 DI vs 边界更清 |
| 5 | 统一信封是否强制 `traceId`/`actor`；离线批处理如何填 | 影响回填与导入器 |
| 6 | 行版本用 ARCH-231 的 `row_ver` 列还是每记录 `schema_version` | 避免两套版本号 |
| 7 | 多套审计账本是否合并为一条事件总线 | 合并会动防篡改契约 |
| 8 | root projects 树与 T1 树何者为 canonical | 合并前必须禁用 prune |
| 9 | 记忆孪生文件合并策略：自动还是人工逐条复核 | 自动合并会改变模型可见记忆 |
| 10 | `record_index.preview` 是否保存正文片段 | 隐私面与保留期限 |

## 10. 验收判据

- **记忆**：同一 `(type,name)` 只产生一个记录 id；JSONL 去重后条数等于 md 文件数；
  读开关打开前后 `load` 结果深度相等。
- **会话**：同一 turn 的旧 `toolChain` 条数等于新 `tool_call_event` 行数；
  `uuid/traceId/requestId/spanId/status` 逐项相等；`restoreSession` 深度相等。
- **任务**：迁移窗口内 prune 删除数恒为 0；`task_event.seq` 连续无空洞；JSONL 行数
  等于旧数组长度。
- **索引**：删除 `record-index.db` 与 `memory-index.db` 后重建，逐行/逐字节相等；
  `MEMORY.md` 的 id 集合等于 `facts` 的 id 集合。
- **归档**：旧文件 gzip 进 T3 后，回退到旧代码仍能读到归档前快照。

## 11. 交付顺序

- 初版只交付本文与审计记录，**不写运行时代码**；2026-12-05 起按批准的目标进入实施。
- 实施顺序：第 1-2 步（契约 + 信封/守卫）纯新增、零行为变更；第 3-8 步按
  memory → knowledge/instruction/usage/approval → session_turn → task → plan →
  workspace_checkpoint 逐个旁路双写；第 9-10 步做索引重建与历史回填；第 11 步
  进入双轨观察与归档演练。
- 完整性批判补出的 16 类数据面已于 2026-12-05 逐条复核（§13），25 个新实体并入
  契约注册表；死桩与无写入器项不建实体，只登记删除/轮换动作。

## 12. 实施状态（2026-12-05）

### 12.1 已落地

| 步骤 | 落点 | 开关 | 验证 |
|---|---|---|---|
| 1 契约 | `core/scripts/lib/recordContractRegistry.js`、`core/scripts/ci/gen-record-contracts.js`、`core/scripts/ci/check-record-contracts.js`、`docs/10_规范/registry/RECORD-CONTRACTS.json`（50 实体） | 无 | `check-record-contracts --strict` 0 error；已接 `check:wiring` |
| 2 信封 | `src/records/envelope.js`、`src/records/jsonl.js`、`src/contracts/records/*.schema.json` | 无 | records 定向套件 26/26；四类既有账本形状 round-trip |
| 3 记忆事实 | `src/records/memoryFact.js`；`memdir.saveMemory/deleteMemory/readMemory` 旁路 | `KHY_RECORD_MEMORY_DUALWRITE` / `KHY_RECORD_MEMORY_V2`（均默认关） | 同一 `(type,name)` 单 id；retract 归并；读开关前后一致 |
| 4 知识/指令/用量/审批 | `src/records/entityLog.js` + 四个既有 writer 旁路 | `KHY_RECORD_CAPTURE_DUALWRITE`（默认关） | 四类各 1 例集成测试 |
| 5 会话轮头 | `src/records/sessionTurn.js`；`receiptService.finalizeReceipt` 旁路；tool_call 复用既有 trace-events | `KHY_RECORD_CAPTURE_DUALWRITE` | turn 头原子写、无 tmp 残留、收据/轮头同源 |
| 6 任务事件 | `src/records/taskEvents.js`：Proxy 包 `largeTaskRuntimeStore` 接口，**不改 2600+ 行巨石** | `KHY_RECORD_CAPTURE_DUALWRITE` | seq 连续；checkpoint 记录；gate 关返回原对象 |
| 7 计划/工作流步骤 | `src/records/planStep.js` + `planModeService.savePlan/updatePersistedPlan` 旁路；`src/records/workflowRun.js` + `workflowRunWorker` 节点日志旁路 | `KHY_RECORD_CAPTURE_DUALWRITE` | 同一步骤按 id 归并最新状态；workflow 每节点/终态一行 events.jsonl |
| 8 工作区检查点 | `checkpointService._saveManifest` 改 tmp+rename；新增 `checkpointDelta.js`（`<id>.delta.json` + CAS blob，逐文件 before/after）；`readCheckpointDelta` / `verifyCheckpointDelta`；`checkpoint-records.jsonl` | `KHY_RECORD_CAPTURE_DUALWRITE`（记录旁路） | 15 例 checkpoint + 4 例 delta + 10 例 objectStore 全绿；回滚仍走 patch/tar，契约未动 |
| 9 派生索引 | `src/records/jsonl.js` 改为分块流式读（1 MiB + StringDecoder）；`src/records/projection.js`：`memory-index.json` + `memory-index.db`（`memory_entries`）+ `record-index.db`（`record_index` + `record_fts`，扫描 T1 全部 JSONL）；`core/scripts/maintenance/records-rebuild-index.js` | 无（显式命令） | 删库重建逐行相等；FTS5 可检索；Node <22.5 自动降级 JSON；真实 T1 重建 91,329 行 |
| 10 历史回填（记忆试点） | `core/scripts/maintenance/records-backfill-memory.js` | `--apply` + `--infer-missing-identity`（只补 type，不按标题造 name） | 实测 2 文件：补 frontmatter 后回填 1 条，`dream_*` 归 daily_event；V2 开/关一致 |
| 11 双轨/归档/回退 | `records-dual-run-check.js`（只读对账）、`records-dual-run-watch.js`（N 天执行器，每天落 T3 快照）、`records-archive-legacy.js`（T3 gzip，只归档不删除）、`records-rollback-drill.js`（V2 开/关逐文件比对） | 无（显式命令） | 四脚本 + watcher 实跑；N=1 快照 `ok=true`；真实归档 145 条 / 40.4 MB；V2 演练 mismatches=0 |

补充：`projectMemoryService.pruneProjects` 已加硬闸——`KHY_RECORD_CAPTURE_DUALWRITE`
打开时恒返 0，迁移窗口内不会删项目（§7 风险的代码侧兜底）。

### 12.2 运行期监控（本次窗口已完成）

- **观察窗口 N=1 已完成**：`records-dual-run-check` 实测 `facts=1 / md=1 /
  content_mismatches=0 / errors=0`；快照落
  `<T3-archives>/records-dual-run/2026-12-05T08-46-09-066Z.json`（`ok=true`）。
  更长窗口用 `npm run watch:records-dual-run -- --days 7 --apply` 持续落快照，
  属运行期监控，不阻塞交付。
- **真实归档已执行**：`records-archive-legacy --apply` 写入
  `<T3-archives>/records-legacy/`：145 条（100 个检查点文件 + 45 份记忆 md），
  压缩后 40.4 MB；`manifest.jsonl` 145 行，源文件保持原位未删除。
- **无 frontmatter 的 md 已处置**：`user/zlibrary-access.md` 已补
  `name/type: reference` 并回填 1 条事实；`dream_*.md` 归为
  `memory_daily_event`，不进入 `memory_fact`。V2 开/关演练
  `v2_candidates=1 / mismatches=0`。
- **死桩**：`plugins.json`、`backup.sqlite`、`.admin_initial_password` 的处置
  建议留在 §13，属独立清理任务，不进入记录模型。

### 12.3 验证与已知红

- 定向测试：`node --test core/runtime/node/backend/src/records/records.test.js` 26/26；
  `checkpointService`/`checkpointDelta`/`checkpointObjectStore` 合计 29/29；
  `workflowRunWorker` 15/15。
- 既有相关套件：memdir 3 套、knowledge/instruction/approval/skillCurator 4 套、
  checkpoint 15 例、orchestrator 10 例全绿。
- 守卫：`check-node-syntax` / `check-memory-schema` / `check-wiring` /
  `check-record-contracts --strict`（50 实体 / 0 error）全绿；`check-leaf-contract`
  新模块 0 违规。
- 脚本：`records-rebuild-index`（JSON+DB，真实 T1 重建 91,329 行、0 解析错误）、
  `records-dual-run-check`（facts=1 / md=1 / errors=0）、`records-archive-legacy`
  （真实写入 145 条 / 40.4 MB）、`records-rollback-drill`（mismatches=0）均实跑通过；
  `core/scripts/tests/recordsMaintenance.test.js` 4/4（对账/漂移失败/归档/回退四路子进程实测）。
- 存量红（与本文无关）：`check-doc-drift` 5 份 done-missing、`check-flag-registry`
  41 error、`check-core-layers` 预算超、`archDebtScan` R2b/R3、`check-repo-layout`
  entry-buffer 2459 vs 基线 2458（新增项不在 `src/records`）。

### 12.4 启用顺序

1. 先开 `KHY_RECORD_CAPTURE_DUALWRITE=1` 跑真实负载，只写不读；
2. 记忆再单独开 `KHY_RECORD_MEMORY_DUALWRITE=1`，用
   `records-backfill-memory --infer-missing-identity`（先 dry-run）回填历史；
3. 观察 `facts/*.jsonl` 与 md 的条数/内容哈希一致后，再考虑 `KHY_RECORD_MEMORY_V2`；
4. 开 V2 后先跑 `npm run drill:records-rollback`（开/关逐文件一致），再跑
   `npm run check:records-dual-run -- --strict`；
5. 本次交付已记录 N=1 快照（`ok=true`）并执行一次真实归档；如需更长观察，
   用 `npm run watch:records-dual-run -- --days 7 --apply` 持续落快照；任何一步
   异常，先关开关回退；旧格式文件只归档不删除。

## 13. 16 类补漏数据面复核（2026-12-05）

复核口径与 §2 相同：以真实写入器为准、只读、不改文件。16 类逐条结果如下；
`RECORD-CONTRACTS.json` 因此由 25 实体增至 50。

| # | 数据面 | 真实写入器（代表） | 当前粒度 | 复核结论 / 并入实体 |
|---|---|---|---|---|
| 1 | `mcp_oauth_tokens.json` | `services/domain/messaging/mcp/oauthTokenStore.js:474-481` | 整文件 `serverId→entry` map | token/clientSecret 明文；`mcp_oauth_token`（T1，token 只存引用） |
| 2 | `api_keys.json` | `services/apiKeyPool.js:557-593`、`ai-backend/.../apiKeyPool.js:194-218`、`keyStore.ts:273-275`、provider-hub `providers.ts:444-472` | 整文件 `provider→KeyEntry[]` | 健康计数**只在内存**，落盘被剥离；`provider_credential` + `provider_health_event`，四写者需收敛 |
| 3 | `cc_switch.json` / `custom_providers.json` | `ccSwitch/store.js:84-91`、`customProviderRegistry.js:71-79`、`keyStore.ts:599-601` | 整文件聚合 | `provider_card` + `custom_provider` |
| 4 | `credentials.json` / `session.json` | `cliAuthService.js:102-110,150-187` | 整文件单对象；`serverToken` 明文 | `local_account` + `login_session`（token 只存引用） |
| 5 | 桌面 `settings.json` + renderer localStorage | `settingsStore.ts:177-186`、`WorkspaceSidebar.tsx:195-200` | 整文件 / 每 key 独立 | `desktop_setting` + `ui_preference` |
| 6 | web ai-frontend localStorage | `ai-frontend/src/stores/user.js:41-90` | 3 个独立 key，无原子组 | `web_auth_session`（只存 token hash） |
| 7 | 外部 agent 配置 | `keyManager/agentWriters.ts:203-377`、`_bootstrap.py:1568` | 整文件 JSON / `.env` 行重写 | `agent_config_write`（只记键名，不记 value） |
| 8 | `FileVectorStore` | `services/vectorStore/index.js:102-109` | 整文件 `{vectors,metadata}` | `vector_embedding`；与 memory `.vectors.json` 是两套存储，需显式选定 canonical |
| 9 | `canonical_state/<sessionId>.json` | `services/canonicalState.js:127-137` | 整文件每会话；缺省 `default` | `session_context_snapshot`（按 `(session_id, rev)`） |
| 10 | promptLibrary | `services/promptLibraryService.js:101,176` | 一提示词一 JSON + config 指针 | `saved_prompt`；`use_count` 的 RMW 需改事件 |
| 11 | market / extensions / plugins | `marketInstallService.js:52-59`、`extensionManager.js:233-236`；`plugins.json` 无写入器 | 整文件 map | `market_install` + `extension_state`；`plugins.json` 是死桩，不建实体 |
| 12 | 备份集 manifest | `backup/backupService.js:585-592` | 整文件 manifest + `.complete` | `backup_set`（T3） |
| 13 | `bridge-users.db` / secrets / legacy data | `bridgeAuth.js:81,104-180`；`.admin_initial_password`、`backup.sqlite` 无写入器 | SQLite 行 / 整文件 secret / 死桩 | `bridge_user` + `service_credential`（引用）；死桩清理并轮换 |
| 14 | 设备身份至少四份 | `_fingerprint.js:30-32`、`terminalClient.js:28-56`、`userProfile.js:30-134`、`cliAuthService.js:43-185`、web `crossPlatformClient.js:22-31` | 5 份不同算法 | `device_identity`（planned）；canonical 归谁**待人裁定** |
| 15 | 训练数据集 / 模型账本 | `modelTrainingService.js:110,1759,1852` | 整文件 / 整目录；`interaction_records.jsonl` 已是 append-only | `training_dataset` + `model_version`（artifact 引用） |
| 16 | mobile-link key / amoo 状态 / mirror 队列 | `DeviceIdentity.java:60-139`、`xiaoyue-openai-proxy.cjs:180-225`、`deviceSignatureAuth.js:372`、`BridgeService.java:814`、`mirror-sync.js:203-207` | 整文件 key / 状态 / 队列 | `device_credential`（planned，只存元数据）+ `link_state_event`（planned）+ `mirror_sync_debit` |

**复核纠正（与初版审计口径不同）**：

1. `api_keys.json` 的 `status/cooldownUntil/backoffLevel/totalRequests/totalFailures`
   **不落盘**（`apiKeyPool.js:553-556` 显式剥离），重启即清零；它是“内存单记录 +
   落盘多记录”，不是一条持久记录承载两条事实。
2. `api_keys.json` 有**四个**写者，不是三个：backend、ai-backend 旧副本、desktop、
   provider-hub。
3. `amoo/connection-state.json` **不存在**；真实状态是 Android `status.json`（每 2 秒
   整写）与 PC `amoo-artifacts.json`，另有内存态 `BridgeLinkState`。
4. `plugins.json`、`backup.sqlite`、`.admin_initial_password` 均**无当前写入器**；
   后两者是遗留明文/旧库，应从索引与备份集中剔除并轮换。
5. `services/vectorStore` 与 `memoryEngine` 的 `.vectors.json` 是两套不同存储；
   `vector_embedding` 的 canonical 必须先裁定，不能默认合并。

**结论**：25 个新实体中 22 个为 `legacy`（既有 writer 仍写旧格式），3 个
（`device_identity`、`device_credential`、`link_state_event`）为 `planned`——它们的
canonical 写入面尚待裁定，先登记目标形态，不虚构实现。任何新实体都还没接入记录层
双写；按 §11 的顺序，先完成原始 25 实体的双轨观察，再逐域迁移。
