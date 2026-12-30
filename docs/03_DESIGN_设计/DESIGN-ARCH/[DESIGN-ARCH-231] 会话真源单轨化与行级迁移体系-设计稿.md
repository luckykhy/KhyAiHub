<!-- IMPL-STATUS: todo -->
# [DESIGN-ARCH-231] 会话真源单轨化与行级迁移体系 — 设计稿

> 受众：人（P4b 牵涉既有会话数据迁移与真源取舍，属架构级裁决；AI 只出方案、判据与代价）
> 来源：2026-11-26 只读侦察 + 数据量实测。**本任务不改任何实现代码。**
> 上位关联：`[DESIGN-ARCH-188]`（数据流理清图）、`[DESIGN-ARCH-228]`（数据落库与代码数据分离）、
> `[DESIGN-ARCH-047]`（溯源信封）、`[DESIGN-ARCH-096]`（turn-undo）、`[DESIGN-ARCH-112]`（Harness 对照）。
> 本稿是「对标 mcode 的运行时内核」系列里**数据层**的那一篇；`[DESIGN-ARCH-229]` 管压缩与资产，
> 本稿管「消息行怎么存、怎么演进、怎么不丢」。

---

## 一、取证边界（哪些数字可当场复核）

| 类 | 来源 | 可信度 |
|---|---|---|
| **Khy 侧** | 2026-11-26 在本仓实测（行号/字节/计数逐条核过） | 可复算 |
| **mcode 侧** | 任务书给定并声明「均已核实」 | 本次未重新取证；按「转述已核实事实」处理 |

**Khy 侧数据量实测（2026-11-26，`works/data/khy/T1-domains/sessions/sessions/`）**：

| 项 | 实测值 |
|---|---|
| JSONL transcript 文件数 | **253** |
| JSONL 总字节 | **2,312,669（≈2.21 MB）** |
| JSONL 消息行总数 | **1,282** |
| 单文件平均 | **8.9 KB** |
| 最大单文件 | **114.2 KB**（`8153ff89-…`） |
| JSON 快照 sidecar 数 / 字节 | **443 个 / 3,219,721（≈3.07 MB）** |
| 项目桶数 | 约 40（含 `D-Portable` 65 个 JSONL / 129 个 JSON 为最大桶） |

⇒ **总量约 5.3 MB、1,282 条消息行**。这个数字决定了后文所有代价估算的量级：
它不是「大数据迁移」，而是「小数据 + 高语义密度」。**停机窗口可以按分钟计，不必按小时计**。

---

## 二、mcode 基线（转述，本次未重新取证）

### 2.1 单 SQLite 真源

`runtime-state.sqlite`，**89 张表**。关键表族：

| 族 | 表 |
|---|---|
| 会话与消息 | `sessions` / `message_rows` |
| **turn 回放链** | `turn_ingress` → `turn_ingress_sequences` → `turn_diff_journal` → `turn_diffs` → `turn_diff_rewind_operations` |
| 队列 | `queue_items` / `queue_pauses` |
| 后台任务 | `background_tasks` / `background_task_events` |
| 锁 | `session_locks` |
| 用量 | `token_usage` |
| 目标 | `thread_goals` / `v2_goals` |
| FTS | `sessions_fts` + `message_search_fts`（含 `content`/`data`/`docsize`/`idx` 影子表） |
| **行级迁移** | `schema_migrations`(35) + `message_row_migrations`(50) + `queue_row_migrations`(50) + `pi_history_row_migrations`(51) + `v2_schema_migrations`(58) |
| 跨设备交接 | `session-handoff/{current,operations,records,results}` + `device-id` |

### 2.2 行级迁移体系是核心资产（不是表数）

mcode 真正的可演进性来自：**消息行与队列行在多次产品迭代中被改写形态，
靠行级迁移保住旧 Session 可读，而不是重建或丢弃**。

五条链各自版本化（35 / 50 / 50 / 51 / 58 条），含义是「同一张表的同一行，
在不同版本的产品里形状不同；打开旧库时按行上记录的版本逐行升级」。
这与 Khy 今天「表级 / 目录级迁移」是**不同粒度**的问题（见 §四.1）。

---

## 三、Khy 现状（实测锚点）

### 3.1 双轨存储

| 轨 | 形态 | 角色 | 锚点 |
|---|---|---|---|
| **JSONL transcript** | append-only，uuid/parent_uuid 链 | **主真源** | `services/sessionPersistence.js:6-8`（文件头自述 dual-track）、`:27-29`（`_sessionsDir`）、`:556-648`（`appendMessage`） |
| **JSON 快照** | 原子写 tmp+fsync+rename | 兼容快照 | `:232-244`（`_writeAtomic`）、`:240-243` |
| **SQLite sessions.db** | write-through 伴随索引 | **仅索引** | `services/sessionSearchIndex.js:5-6`（「JSON files remain primary」）、`:66-100`（WAL + FTS5）、`:113-143`（分组表） |

消息行携带：`uuid` / `parentUuid` / `role` / `content` / `timestamp` / `isMeta` /
`isCompactSummary`（`:578-586`），增量附加 `_timeline` / `_toolCalls` / `_turnStats`
（`:596-617`，**present-only 透传**，缺省则字节兼容）与溯源信封 `_khyTrace`（`:619-640`）。
图像块已内容寻址引用化（`_imageBlockToRef` / `_resolveImageRefs`，`:466-542`）。

### 3.2 迁移只到表级 / 目录级

| 处 | 粒度 | 锚点 |
|---|---|---|
| bootstrap | 目录级（版本驱动的 `MIGRATIONS` 数组，4 个版本条目 1.0.0/1.0.1/1.1.0/1.2.0） | `bootstrap/migrations.js:41-53` |
| modelRegistry | 表级（`SCHEMA_VERSION = 1` + `PRAGMA table_info` 守卫式 `ensureColumn`） | `services/modelRegistry/migrate.js:13`、`:69`；`schema.js:36` |
| sessionSearchIndex | 列级（`PRAGMA table_info` 守卫式 `ALTER`） | `sessionSearchIndex.js:145-156` |

⇒ **无行级迁移框架**：一条消息行若要在 v2 改形状（例如把 `content` 从 string 拆成
block 数组、或给 `_khyTrace` 升级信封版本），今天只能「读侧兼容多形状」或「重建」。
`_timeline`/`_toolCalls`/`_turnStats` 的 **present-only 透传**正是这个缺口的产物：
不敢改形状，只能「有就搬、没有就不写」。

### 3.3 并发

`config/sqliteCompat.js:76-89`：WAL + `synchronous=NORMAL` + `wal_autocheckpoint = 256`。
JSONL 是裸 append + fsync（`sessionPersistence.js:289-307`，`_appendDurable`）。
`coordinator/taskBoard.js:116-126` 自陈「two processes opening the shared taskboard.db at
the same time can hit SQLITE_BUSY」，靠 `MAX_OPEN_ATTEMPTS = 3` 有界重试兜（`:119-120`、`:274-281`）。

### 3.4 已有回滚能力（**红线：不许丢**）

| 层 | 机制 | 锚点 |
|---|---|---|
| patch | `fileHistoryService` 逐文件快照 | `services/rollbackService.js:13` |
| turn（数据） | `canonicalState`，**无 in-place restore** | `rollbackService.js:14`、`:19-20` |
| turn（代码） | **`turnCheckpointService` 两阶段原子回滚**：先全量校验再全量应用，冲突则整轮拒绝、零写入 | `services/turnCheckpointService.js:14-21` |
| session / version | `checkpointService` git-diff / tar-full | `rollbackService.js:15-16` |
| rewind 跨 resume | `rewindResume`：`checkpointId` 随 JSONL 往返 | `services/rewindResume.js:11-15`、`:40`、`:588-591` |

### 3.5 后台任务与观测

- `coordinator/taskBoard.js:129-158`、`:210`：SQLite `tasks`/`task_runs` + `BEGIN IMMEDIATE`
  CAS 认领（`WHERE status='ready' AND claim_lock IS NULL`）。
- `src/tasks/largeTaskRuntimeStore.js:13-25`：**11 态状态机**（queued/claimed/running/
  retry_wait/pausing/paused/cancelling/succeeded/failed/cancelled/dead_letter），
  `:29-41` 显式转移表，`:544-545` 一带的 `task_attempts`/`task_checkpoints`/events。
- 观测：append-only `events-YYYY-MM-DD.jsonl`，事件 `{ts,seq,type,source,traceId,payload}`，
  带 fan-out + replay/snapshot（`src/observability/eventLog.js:21-47` 门面，
  本体在 `core/runtime/substrate/platform/packages/core/src/server/events/eventLog.js:8-35`）；
  审计轮转 `services/cleanupService.js:839-840`。
- token 归因按 model/day/month，**session 作用域不落盘**：`services/tokenUsageService.js:5`、
  `:36-56`（进程内累加器）、`:249-274`（`recordUsage`，含 `costState`/`estimated` provenance）。
- **无跨设备会话交接**：`session-handoff/*` 全仓零命中（已实测确认）；只有
  `services/cloudSync.js`（匿名遥测 + 用户资料云备份，opt-in）。

---

## 四、迁移框架设计

### 4.1 为什么需要行级（而不只是表级）

今天的三种迁移粒度各自解决不同问题，**都不解决「同一行的形状变了」**：

| 粒度 | 解决什么 | 不解决什么 |
|---|---|---|
| 目录级（bootstrap） | 数据家目录结构从无到有 | 行内容 |
| 表级（modelRegistry `SCHEMA_VERSION`） | 加表 | 加列之后的**旧行怎么解释** |
| 列级（`PRAGMA table_info` 守卫 ALTER） | 加列 | 列语义变更、行形状变更 |

行级迁移要解决的是：**产品迭代改写了一条消息行的形状，旧 Session 打开时不能丢、不能重建**。
Khy 今天用「present-only 透传 + 读侧多形状兼容」绕过了这个问题（`sessionPersistence.js:596-617`），
代价是形状一旦多起来，读侧要同时理解 N 个版本——**这正是 `_timeline`/`_toolCalls`/`_turnStats`
不敢进 `REWIND_PERSIST_FIELDS`（`rewindResume.js:40` 只有一个 `checkpointId`）的原因**。

### 4.2 表结构（行级迁移链）

```sql
-- 迁移链的注册表：一条链 = 一类行的演进史
CREATE TABLE IF NOT EXISTS row_migration_chains (
  chain_id      TEXT PRIMARY KEY,   -- 'message_rows' / 'queue_rows' / …
  current_ver   INTEGER NOT NULL,   -- 本链当前行版本
  description   TEXT NOT NULL DEFAULT '',
  updated_at    INTEGER NOT NULL
);

-- 单条迁移的定义（代码即数据：一条 migration 一行）
CREATE TABLE IF NOT EXISTS row_migrations (
  chain_id      TEXT NOT NULL,
  from_ver      INTEGER NOT NULL,
  to_ver        INTEGER NOT NULL,
  migration_id  TEXT NOT NULL,      -- 稳定 id，供审计与幂等标记引用
  direction     TEXT NOT NULL,      -- 'forward' | 'backward'
  reversible    INTEGER NOT NULL DEFAULT 0,
  applied_at    INTEGER,
  PRIMARY KEY (chain_id, from_ver, to_ver, direction)
);

-- 行上携带的版本（外键指向具体行）—— 这是「按行升级」的锚
-- message_rows.row_ver / queue_rows.row_ver 即此列，不必单独建表
```

**三个必填字段的理由**：

| 字段 | 为什么必须有 |
|---|---|---|
| `row_ver`（行上） | 没有它就只能「全表同版本」，退化成表级迁移 |
| `direction` | 迁移不可逆点是显式声明的前提：`backward` 不存在 ⇒ 该条 `reversible=0`，工具必须拒绝回退 |
| `reversible` | 让「不可逆」成为**可查询的事实**，而不是注释里的一句话 |

### 4.3 与既有 bootstrap 版本驱动骨架共存

**不替换，分层**：

```
bootstrap/migrations.js（目录级，版本驱动，已有 4 条目）
        │  只在数据家结构变化时动
        ▼
row_migration_chains（行级，按链版本化，本稿新增）
        │  只在行形状变化时动
        ▼
modelRegistry SCHEMA_VERSION（表级，已有）
```

三条判据：
1. **bootstrap 保持唯一入口**：`row_migration_chains` 的建表本身是 bootstrap 的一条新 `MIGRATIONS`
   条目，不新开第二个「启动时跑迁移」的入口。
2. **行级迁移不在启动时自动跑**：只在「打开一个旧 Session」时按需升级该 Session 的行
   （lazy per-session），避免启动期全表扫描。全量升级是显式命令（`khy sessions migrate`）。
3. **版本号不互相推导**：三套版本号独立递增，`row_migrations.migration_id` 用稳定字符串
   （不用自增 id），保证跨版本可引用。

### 4.4 message_rows 与 queue_rows 两条链的吸收 / 并轨

**结论：并轨为「一套机制、两条链」，不合并成一条链。**

| 项 | message_rows | queue_rows |
|---|---|---|
| 演进频率 | 高（每次消息形态调整） | 中（队列字段调整） |
| 迁移条数（mcode） | 50 | 50 |
| 回退需求 | 低（历史消息只读） | **高**（队列可重放） |
| 与既有实现的关系 | 对应 JSONL transcript + `message_rows` | 对应 `taskBoard.tasks` + `largeTaskRuntimeStore` |

并轨的是**框架**（`row_migrations` 表 + `row_ver` 列 + 升级函数签名），
不并轨的是**链身份**：两条链的 `current_ver` 独立递增，因为它们的发布周期不同。
`pi_history_row_migrations`(51) 与 `v2_schema_migrations`(58) 在 Khy **无对应物**
（Khy 无 pi history、无 v2 goal 表），本稿**不预留**——按需开链，不预先建空链。

### 4.5 迁移期间的读写一致性

采用 **「读时升级 + 写时校验」**，不用「停机全量升级」：

```
打开 Session
  ├─ 读 message_rows（带 row_ver）
  ├─ 对每行：row_ver < chain.current_ver ?
  │     是 → 在内存中按 row_migrations 逐级升级（forward）
  │           升级失败 → 该行标记 degraded，保留原始 JSON 进 raw_fallback 列
  │     否 → 直接用
  └─ 写回（可选）：lazy 或显式 migrate 命令落盘
```

写入侧：新行一律按 `chain.current_ver` 写；若检测到同行 `row_ver` 不一致 ⇒ 拒绝写入并报错
（fail-closed，不做「猜一个版本写下去」）。

### 4.6 迁移不可逆点的显式声明

`row_migrations` 的 `reversible` 列 + 一条**工具级断言**：

```
khy sessions migrate --dry-run   # 只列出将要执行的迁移与其 reversible 标记
khy sessions migrate --apply     # 执行；遇 reversible=0 的跨版本迁移时：
                                  ① 打印不可逆点
                                  ② 要求 --acknowledge-irreversible 才继续
                                  ③ 落一条审计事件（eventLog.append）
```

**不可逆点的定义**：`from_ver → to_ver` 存在信息丢弃（例如把 `content: string`
拆成 block 数组时丢掉了原始字符串的某个分隔约定）。判定由 migration 作者在
`migration_id` 注册时显式声明，**不由工具推断**。

---

## 五、真源单轨化方案（JSONL → SQLite）

### 5.1 总体路径

```
阶段 0  准备        SQLite 侧建 message_rows + 行级迁移链；双写开关默认关
阶段 1  双写        JSONL 仍主，SQLite 同步写；双写失败只告警不阻断（可用性优先）
阶段 2  回填        历史 253 个 JSONL → message_rows；逐条比对字段
阶段 3  切换        读路径改 SQLite；JSONL 转只读（保留不删）
阶段 4  只读校验    双轨并跑比对 N 天；不一致即回退
阶段 5  下线 JSONL  仅在人确认后；JSONL 移入归档目录而非删除
```

### 5.2 每阶段的落点 / 开关 / 验证 / 回滚

| 阶段 | 文件级落点 | 开关 | 验证方法 | 回滚点 |
|---|---|---|---|---|
| 0 | 新表 DDL 入 `services/sessionPersistence.js` 或新 `services/sessionStore/`；迁移链入 `bootstrap/migrations.js` | `KHY_SESSION_STORE_V2`（默认关） | `node --test` 新表 DDL 幂等；`khy sessions migrate --dry-run` | 无写入，直接不改 |
| 1 | `sessionPersistence.js:556`（`appendMessage`）内加双写分支 | `KHY_SESSION_DUAL_WRITE`（默认关） | 同一 Session 写一行后，JSONL 与 SQLite **逐字段相等** | 关开关即回退，零数据损失（SQLite 侧可弃） |
| 2 | 一次性回填脚本（新文件，非热路径） | 显式命令触发 | 逐条比对：`uuid`/`parentUuid`/`role`/`content`/`timestamp`/`isMeta`/`isCompactSummary`/`_khyTrace`/`_timeline`/`_toolCalls`/`_turnStats` 全部相等；行数相等 | 回填是可重跑的（先清 SQLite 侧再跑），**JSONL 不动** |
| 3 | 读路径（`restoreSession` / `buildConversationChain`）改 SQLite | `KHY_SESSION_READ_V2`（默认关） | 对同一 Session：旧读路径与新读路径产出**深度相等** | 关开关即回退到 JSONL 读 |
| 4 | 双轨比对工具（新文件） | 常开 | 每日比对：JSONL 与 SQLite 行数、末行 uuid、抽样逐字段 | 任一不一致 ⇒ 关 `KHY_SESSION_READ_V2`，回阶段 3 前 |
| 5 | JSONL 归档（移动非删除） | 显式命令 + 人确认 | 归档后 `restoreSession` 仍正常 | 归档目录保留 ⇒ 可反向恢复 |

### 5.3 回填校验（逐条比对字段）

比对字段清单（**必须全部相等**才算通过）：

```
uuid, parentUuid, role, content, timestamp, isMeta, isCompactSummary,
_khyTrace, _timeline, _toolCalls, _turnStats, checkpointId（经 rewindResume 往返）
```

外加两条结构性校验：
1. **行数相等**：JSONL 行数 == `SELECT COUNT(*) FROM message_rows WHERE session_id = ?`
2. **链完整**：从 leaf 沿 `parentUuid` 反走能回到首条，无环、无断链。

### 5.4 历史 Session 向后兼容保证

- **JSONL 永不删除**（阶段 5 只归档），因此「回退到旧代码」永远可能。
- 读侧对 `row_ver` 缺失的旧行（阶段 0 之前的库）按 `from_ver = 0` 处理 ⇒ 视为当前版本，
  不触发迁移（**这是兼容性的关键：没有 row_ver 不等于版本 0 需要升级**）。
- `_imageBlockToRef` / `_resolveImageRefs` 的引用化逻辑（`:466-542`）在双轨下**不变**：
  图像字节仍落 `<dataHome>/images/<sha16>.<ext>`，两条轨都只存引用。

---

## 六、turn 级回滚语义的保留方案（**明确取舍**）

### 6.1 两者的本质差异

| 维度 | Khy `turnCheckpointService` | mcode `turn_diff_journal` |
|---|---|---|
| 时机 | **事前**：turn 开始前存 pre-edit 内容 | **事后**：记录 turn 产生了什么 diff |
| 冲突处理 | **两阶段**：先全量校验，任一冲突则整轮拒绝、零写入 | journal 记录后可 rewind |
| 存储 | per-turn manifest JSON（`getDataDir('turn_checkpoints')`） | SQLite 表 + `turn_diff_rewind_operations` |
| 失败形态 | 「拒绝回滚」——用户看到明确拒绝 | 「回滚到 journal 状态」 |
| 与文件系统的关系 | 需要事前往每个文件读一遍 | 只需要 diff |

### 6.2 取舍：**保留 Khy 的事前快照两阶段校验为主，mcode journal 作为可选附加**

**理由（三条，均可复核）**：

1. **Khy 的「冲突零写入」是 mcode 没有的更强保证**。`turnCheckpointService.js:14-18`
   明示：validate ALL first, then apply ALL；任何文件冲突则整轮拒绝、**一个字节都不写**。
   journal 方案在这个场景下要么写入半回滚状态，要么需要额外的一致性层——那是把已有的
   更强保证换成更弱的。
2. **Khy 的回滚面是「受控的文件修改」，不是「任意操作」**。`turnCheckpointService.js:37-38`
   自述「刻意不改写对话历史，只恢复受控的文件修改」。这个范围内事前快照的成本可接受
   （`rollbackService.js:37` 的 SLA：patch < 100ms / turn < 500ms）。
3. **journal 的价值在「turn 之外的操作」（模型直接跑 shell 改了文件）**——那正是 Khy
   `fileHistoryService`（patch 级）覆盖不到、而 journal 能覆盖的缝。

**代价（明说）**：
- 双机制并存 ⇒ 两套存储、两套语义，**有分叉风险**。缓解：journal 只作为 patch 级的
  **补充记录**（不参与 turn 级回滚决策），turn 级回滚仍只走 `turnCheckpointService`。
- 若要真正做到「任意操作可回滚」，需先解决「非文件操作如何记录」——那是另一个任务。

**判据（如何验证这个取舍没走样）**：
1. 构造「turn 中途另一进程改了同文件」的场景 ⇒ `rollbackTurn` 必须返回失败且**磁盘上
   该文件字节不变**（两阶段校验仍生效）。
2. journal 开启后，上述场景的结论**不变**（journal 不参与 turn 级决策）。
3. `rollbackService.js` 四级门面的路由不变（`turn` 仍指 `turnCheckpointService`）。

---

## 七、判据（客观可测的验收口径）

| # | 判据 | 怎么测 | 通过条件 |
|---|---|---|---|
| J1 | 迁移前后同一 Session 的消息序列逐条等价 | 回填脚本对每个 Session 输出比对报告 | 12 个字段全部相等 + 行数相等 + 链完整；**0 差异** |
| J2 | 迁移中断后可恢复到一致状态 | 回填中途 kill -9，重启后重跑 | SQLite 侧行数 ≤ JSONL 行数，且重跑后达到 J1；JSONL 字节不变（md5 相同） |
| J3 | 双写期无数据分叉 | 双写开启后连续写 N 轮，每轮后比对 | 每轮 JSONL 末行 uuid == SQLite 末行 uuid |
| J4 | 行级迁移幂等 | 同一 migration 跑两次 | 第二次 no-op，`row_migrations.applied_at` 不变 |
| J5 | 行级迁移保住旧 Session 可读 | 造一个 `row_ver = N-1` 的 Session，用当前代码打开 | 消息序列与升级前**语义等价**（字段值相等，形状升级） |
| J6 | 不可逆点被拦住 | 对 `reversible=0` 的迁移跑 `--apply` | 非零退出 + 打印不可逆点；加 `--acknowledge-irreversible` 才继续 |
| J7 | turn 回滚两阶段校验未退化 | 制造并发修改冲突 | `rollbackTurn` 失败 + 文件字节不变 |
| J8 | 关闭所有新开关 ⇒ 与今日逐字节一致 | `KHY_SESSION_STORE_V2=0` 等全关 | 既有 session/task 测试全绿 |
| J9 | 旧代码可回退 | 阶段 5 归档后 checkout 旧版 | `restoreSession` 正常（JSONL 仍在） |
| J10 | token session 作用域落盘（P2 附带） | 跑一会话后查库 | 按 session_id 可查到 token_usage 行 |

---

## 八、代价与风险

### 8.1 代价（基于 §1.1 实测数据量）

| 项 | 估算 | 依据 |
|---|---|---|
| 回填计算量 | 1,282 行 × 12 字段比对 | 实测行数 |
| 回填新增存储 | 约 2.3 MB（与 JSONL 同量级，SQLite 通常更小） | JSONL 实测 2.21 MB |
| **停机窗口** | **0**（双写期不停机；切换是开关翻转） | 阶段 1–3 均在线 |
| 回填窗口 | 分钟级（253 文件 / 2.21 MB） | 实测 |
| 只读校验窗口 | 建议 ≥ 7 天（覆盖一周真实使用） | 判据 J3 需要足够样本 |
| 代码改动面 | 5 个阶段 × 每阶段 1–3 个文件 | §5.2 落点表 |

### 8.2 风险与兜底

| 风险 | 概率 | 兜底 |
|---|---|---|
| 双写期 SQLite 写失败 | 中 | 只告警不阻断；JSONL 仍是主真源 ⇒ **用户会话不丢** |
| 回填比对失败 | 中 | 回填可重跑；JSONL 不动 ⇒ 无数据损失 |
| 切换后读路径有 bug | 中 | 开关翻转即回退；阶段 4 双轨比对兜底 |
| 行级迁移写错导致丢字段 | 低但影响大 | J5/J6 + `reversible` 显式声明 + 审计事件 |
| **会话丢失（最坏）** | 低 | **JSONL 永不删除**（阶段 5 只归档）⇒ 任意阶段可回退到旧代码 |
| 停机 | **无** | 双写期在线；切换是配置 |

**「用户会话不丢」的总兜底**：阶段 5 之前 JSONL 始终存在且是主真源；
阶段 5 之后 JSONL 在归档目录而非删除。**任何阶段 checkout 旧代码都能继续读写 JSONL。**

### 8.3 明确不做

- **不做 mcode 的 89 表全量照搬**：Khy 缺的是迁移能力，不是表数量（§六.2 同理）。
- **不做跨设备 session-handoff**：Khy 今天只有 `cloudSync.js`（匿名遥测 + 资料备份）；
  跨设备会话交接需要先有设备身份与冲突解决策略，是独立任务。
- **不在本稿范围内改 `tokenUsageService` 的存储位置**：P2 只要求「session 作用域落盘」，
  落在 `sessions.db` 还是新表需另行裁决（见 §九 决策点 4）。

---

## 九、需要人裁决的决策点（AI 不拍板）

### 决策点 1：真源单轨化的**目标形态**
- **A. SQLite 单真源**（mcode 形态）：查询/迁移/事务能力强；代价是读路径全改 + 回填。
- **B. JSONL 保持主真源，只补行级迁移**：改动面小一个数量级；代价是放弃 SQLite 的查询能力。
- **C. 双轨长期并存**：不停机、不回填；代价是永久双写与分叉风险。
- **AI 建议**：**B → A 两步走**。先做 B（行级迁移框架，解决真问题且零数据风险），
  验证 J4–J6 全绿后再评估 A。理由：今天的痛是「不敢改行形状」，不是「查不动」——
  253 个文件 / 1,282 行的量级下 SQLite 的查询优势尚未成为瓶颈。

### 决策点 2：turn 回滚是否引入 mcode 的事后 diff journal
- **A. 不引入**：保持 `turnCheckpointService` 事前快照 + 两阶段校验。
- **B. 引入作为 patch 级补充**：覆盖「模型直接跑 shell 改文件」的缝。
- **C. 改用 journal 替代事前快照**。
- **AI 建议**：**B**。A 留着一个真实缺口（非受控修改不可回滚）；C 是把更强的保证换成更弱的
  （§6.1）。B 的代价是两套存储，需接受分叉风险并用 J7 钉住。

### 决策点 3：迁移不可逆点的人工确认粒度
- **A. 每条不可逆迁移都要人确认**（本稿 §4.6 方案）。
- **B. 按「批次」确认**（一次 `migrate` 调用内所有不可逆点合并确认一次）。
- **C. 完全自动，只记审计**。
- **AI 建议**：**A**。不可逆迁移的信息丢弃不可撤销，批量确认会让人在一次点击里放过
  多个不可逆点；A 的代价只是多几次确认。

### 决策点 4：token usage 的 session 作用域落点
- **A. 并入 `sessions.db`**（与消息同库，事务一致）。
- **B. 独立 `token_usage.db`**（与既有 `~/.khyquant/token_usage.json` 分离）。
- **C. 暂不落盘，维持进程内**。
- **AI 建议**：**A**，但**排在单轨化之后**。今天 `tokenUsageService.js:27` 硬编码
  `os.homedir()/.khyquant`，本身就与 dataHome 解析器不一致；先修这个不一致（独立小任务），
  再谈落库，否则会把路径问题带进新表。

### 决策点 5：阶段 5（下线 JSONL）是否做、何时做
- **A. 做到下线**（SQLite 完全单真源）。
- **B. 永远双轨，JSONL 作为「人类可读的导出格式」保留**。
- **C. 阶段 4 后冻结，不再推进**。
- **AI 建议**：**B**。JSONL 的 append-only + 人可读 + 可 `grep` 特性对调试与取证有价值
  （`[DESIGN-ARCH-047]` 溯源链也挂在 JSONL 侧）；完全下线的收益（少一份存储）
  抵不过失去「出事时人能直接看文件」这个兜底。

---

## 十、版本历史

| 版本 | 日期 | 变更 |
|------|------|------|
| 0.1.0 | 2026-11-26 | 初始版本（设计稿，零代码改动）：mcode 基线转述 + Khy 现状实测锚点 + 行级迁移框架表设计 + 双写→回填→切换→校验→归档五阶段路径 + turn 回滚取舍（保留事前两阶段、journal 作补充）+ J1–J10 判据 + 5 个待人裁决决策点 |


