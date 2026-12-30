<!-- IMPL-STATUS: todo -->
# [DESIGN-ARCH-229] 对标 mcode 的运行时内核

> 受众：人（P4b 的「会话真源单轨」牵涉数据迁移，属需人拍板项；AI 只出差距清单与判据）
> 来源：2026-11-26 只读侦察。**本任务不改任何源码**，只产出设计文档并登记索引。
> 对标对象：mcode = `@minimax-ai/code` 0.6.7（MiniMax 终端 AI Coding Agent），
> 本机便携实装 `D:\Portable\2-tools\agent\minimax-code-cli`（`MINIMAX_DATA_DIR` 重定向 data）。
> 相关：`[DESIGN-ARCH-112]`（Harness 架构对照）、`[DESIGN-ARCH-121]`（CC-Harness 借鉴清单）、
> `[DESIGN-ARCH-063]`（对照《Claude Code 架构》）、`[DESIGN-ARCH-098]` / `[DESIGN-ARCH-099]`（提示词架构）、
> `[DESIGN-ARCH-135]`（长任务中断与压缩不接续）、`[DESIGN-ARCH-155]` / `[DESIGN-ARCH-157]`（工具输出与 diff 三端统一）、
> `[DESIGN-ARCH-058]`（细粒度权限）、`[DESIGN-ARCH-228]`（数据落库与代码数据分离）。

---

## 一、取证边界（先划清哪些数字可当场复核）

本文分两类数字，**不混用**：

| 类 | 来源 | 可信度 |
|---|---|---|
| **Khy 侧** | 2026-11-26 在本仓实测（行号 / 字节 / 计数逐条核过） | 可复算，重跑即得 |
| **mcode 侧** | 任务书给定并声明「均已核实」 | **本次未重新取证**；引用时按「转述已核实事实」处理，不当作本仓实测 |

Khy 侧三个规模读数（2026-11-26 实测，用于后文红线判断）：

| 文件 | 行数 | 字节 | R4 红线（2500 行） |
|---|---|---|---|
| `core/runtime/node/backend/src/services/tool/toolUseLoopCore.js` | 10,799 | 534,635（≈522 KiB） | **超 4.3 倍** |
| `core/runtime/node/backend/src/constants/prompts.js` | 3,354 | 172,272（≈168 KiB） | **超 0.34 倍** |
| `core/runtime/node/backend/src/services/contextCompressor.js` | 2,178 | 未逐字节测 | 未超 |

R4 阈值真源：`core/runtime/node/backend/src/services/domain/project/projectHygiene/thresholds.js` 的
`godFileLoc()`（回退 env `KHY_ARCH_GOD_FILE_LOC`，默认 2500）。**注意**：`npm run arch:god`
是只读清单，不因超限而变红；真门是 `core/scripts/archDebtScan.js` 的默认模式扫描。

---

## 二、mcode 四层结构与单一 Runtime 生命周期

### 2.1 分层图

```
┌──────────────────────────────────────────────────────────────────────────┐
│ 接入面    TUI │ exec（一次性） │ ACP（编辑器协议） │ Desktop（桌面端）        │
└───────────────────────────────┬──────────────────────────────────────────┘
                                │ 三种入口共用同一个进程内 Runtime 实例
┌───────────────────────────────▼──────────────────────────────────────────┐
│ Runtime 内核   local-runtime-v2                                            │
│  ├─ 状态持久化   单 SQLite runtime-state.sqlite（89 表）                     │
│  │               sessions / message_rows / turn_ingress /                  │
│  │               turn_ingress_sequences / turn_diff_journal / turn_diffs / │
│  │               queue_items / queue_pauses / background_tasks /           │
│  │               background_task_events / session_locks / token_usage /    │
│  │               thread_goals / v2_goals …                                 │
│  ├─ 行级迁移     schema_migrations(35)                                      │
│  │               + message_row_migrations(50)                              │
│  │               + queue_row_migrations(50)                                │
│  │               + pi_history_row_migrations(51)                           │
│  │               + v2_schema_migrations(58)                                │
│  ├─ 全文检索     sessions_fts + message_search_fts（含 content/data/docsize/│
│  │               idx 影子表）                                              │
│  ├─ 多进程安全   runtime-owner-leases/*.owner 租约锁 + SQLite WAL           │
│  └─ 跨设备交接   session-handoff/{current, operations, records, results}    │
│                 + device-id                                                │
└───────────────────────────────┬──────────────────────────────────────────┘
                                │
┌───────────────────────────────▼──────────────────────────────────────────┐
│ Agent 层   7 个内置 agent：mavis / explore / worker / verifier /           │
│            workflow / desktop-task                                         │
└───────────────────────────────┬──────────────────────────────────────────┘
                                │
┌───────────────────────────────▼──────────────────────────────────────────┐
│ Tool 层    工具 schema + 执行 + 工具输出落盘为资产                          │
│            （reports/tool-outputs/）                                       │
└───────────────────────────────┬──────────────────────────────────────────┘
                                │
┌───────────────────────────────▼──────────────────────────────────────────┐
│ Provider 层   capabilities 显式声明，绝不靠模型名猜                          │
└──────────────────────────────────────────────────────────────────────────┘
```

### 2.2 单一 Runtime 生命周期（mcode 侧最值得学的一条）

TUI / exec / ACP **不是三套各自为政的会话实现**，而是同一个进程内 Runtime 的三种外壳。
Runtime 拥有：状态库（单 SQLite）、租约、交接目录、提示词装配、权限裁决、压缩策略。
接入面只负责「把用户输入送进 Runtime、把 Runtime 的事件画出来」。

这条对 Khy 的直接意义见 §五 P4a / P4b。

---

## 三、Khy 已经更强、**不要照搬**的 9 处

> 判据：mcode 有的这 9 项，Khy 已有等价或更强实现。照搬等于把更弱的形态换进来。

| # | 能力 | Khy 落点（2026-11-26 实测） | 为什么比 mcode 强 |
|---|---|---|---|
| 1 | **有效工具面单一真源** | `core/runtime/node/backend/src/services/tool/effectiveToolSurface.js:3-21` | wire 侧（`aiMessageBuilder` 调 `computeEffectiveToolDefs`）与**提示词侧**（`cli/aiChatCore` 在构建系统提示词前调同一个函数取 `effectiveToolNames`）共用同一入口、同一份 opts ⇒ 结构上不存在「提示词按全注册表下指令、wire 只发一小把」的漂移空间。mcode 的模板化提示词配的是**静态 features 开关**（见 §六），表达不了「本轮实际上线哪些工具」 |
| 2 | **26 个内置 agent + 三类角色边界** | `core/runtime/node/backend/src/agents/builtInAgents.js:11-36`（26 个 require）；`core/runtime/node/backend/src/agents/constraints.js:29`（`EXECUTION_DISCIPLINE`）、`:44`（`HARD_PROHIBITIONS`）、`:72-84`（`readOnlyProhibitions`）、`:104-109`（`SUBAGENT_EXECUTION_SCOPE`）、`:134-138`（`SUBAGENT_COMMON_FLOOR`） | 三类边界各有独立常量且**只注入不复制**：①只读禁写（连重定向 / heredoc / 临时文件都禁）②执行者不重做战略（子代理只见自己那段，不二次分解总目标）③报告纪律地板（只报验过的、失败不说成修好、不假装调用过工具）。`core/runtime/node/backend/src/agents/built-in/exploreAgent.js:16-21` 把 **Bash 也算写通道**（重定向 / `sed -i` / `tee` / `git add` / `npm install`），并以大小写两种拼写命名——mcode 的 7 个 agent 无此颗粒度 |
| 3 | **成本归因带 provenance** | `core/runtime/node/backend/src/services/tokenUsageService.js:249-287`（`recordUsage(..., meta)`）、`:283-286` | `costState`（priced/free/flat/assumed/unknown）与 `estimated`（来自 `estimateTokens()` 而非上游）**只在有意义时才落字段** ⇒ 台账里缺字段的含义恒为「该行早于 provenance」，不会退化成「已定价」。mcode 的 `token_usage` 表无此区分 |
| 4 | **多协议 canonical 中间层** | `core/runtime/node/backend/src/services/gateway/adapters/_protocolRegistry.js:19-29`（9 个协议 id：openai / anthropic / codewhisperer / codex / responses / cli-stream-json / trae-native / direct / manual）；`_protocolPipeline.js:9-13`（统一 `buildRequestBody` / `parseJsonResponse` / `parseStreamResponse` 三签名） | 每个 adapter 只写协议差异，请求构造与响应解析的样板被工厂收掉。实测 `services/gateway/adapters/` 目录 70 个 `.js`，其中真名 `*Adapter.js` 的 **19 个**（与 `[DESIGN-ARCH-227]` 的订正一致）。**注**：任务书写的「16 adapter」无法用本仓文件名计数复现，本文采用实测 19 |
| 5 | **provider 硬死线 + 级联封顶 + 熔断 + 退役重映射** | `core/runtime/node/backend/src/services/gateway/_gatewayHardDeadline.js:29`（`KHY_GATEWAY_MAX_TOTAL_ATTEMPTS` 默认 48，clamp[4, 500]）、`:36`（`HARD_TIMEOUT_DEFAULTS`：large 600000 / normal 300000 / small 180000）、`:37-38`（clamp[5000, 1800000]） | 三层独立可关（`KHY_GATEWAY_HARD_TIMEOUT` / `..._MS` / `..._MAX_TOTAL_ATTEMPTS`；显式 0/off/false/no → Infinity = 回到今日行为）。mcode 只有「首响应 300s / 流空闲 60min」两个时限，无按任务规模的差异化死线 |
| 6 | **分层声明式真源 + CI 漂移守卫** | `core/runtime/node/backend/src/constants/promptSectionTaxonomy.js:16-18`（本文件 = 规范 normative，`prompts.js` = 实现 runtime）、`:34-39`（`TIERS`：static rank0 / dynamic_stable rank1 / dynamic_volatile rank2 / on_demand rank3）；守卫 `core/scripts/ci/check-prompt-taxonomy.js`（`npm run check:prompt-taxonomy`） | 分层从「散落的隐式约定」变成「一处声明 + 守卫静态与运行时交叉核验，漂移即 CI 变红并点名 section」。契约是零 I/O、零 require、冻结常量、**不参与运行时装配** ⇒ 引入本文件对 prompt 产物零字节影响 |
| 7 | **按需胶囊判据 = 意图 + 任务规模** | `core/runtime/node/backend/src/constants/prompts.js:182-245`（`PROMPT_INTENT_SECTION_RULES`，每条带 `gates`：`MEDIUM_TASK_GATE` / `LARGE_TASK_GATE` / `_makePromptIntentGate('medium', MULTI_AGENT_TOOL_NAMES)`） | 同一段落可同时被「任务规模」与「本轮意图是否触达某工具族」两个正交闸门控制。mcode 的 features 开关是**静态布尔**，无法表达「这轮意图没碰多智能体，就不注入 delegation 段」 |
| 8 | **提示词缓存新鲜度戳** | `core/runtime/node/backend/src/constants/promptFreshness.js:4-25`（三个被冻结的段：`git_status` / `project_instructions` / `skill_catalog`） | 把「该折入什么进 cacheKey」变成可单测纯函数；真正的 IO 由 `prompts.js` 在调用侧完成并作参数传入 ⇒ 模块自身零 IO、可确定性重放。门控 `KHY_PROMPT_FRESH_KEYS` 默认**开**，理由是这三处冻结本身是缺陷，关掉即逐字节回退到修复前的坏行为 |
| 9 | **turn 级原子回滚 + 两阶段校验** | `core/runtime/node/backend/src/services/turnCheckpointService.js:14-21` | `rollbackTurn` 是**先全量校验再全量应用**的两阶段事务：任一个文件的当前内容不再匹配该 turn 假定的状态 ⇒ 整个 turn 被拒、**一个字节都不写**，半回滚状态在结构上不可达。另有 `validateRecorderCoverage` 把「声明了 `mutates_files` 却没接进 recorder」定为**启动错误**而非静默缺口 |

---

## 四、差距清单（G-1 ~ G-8）

> 每条给出：现状实测落点、后果、对应阶段（§五）。

### G-1 压缩丢资产：图片降级为占位符，不可回读
`core/runtime/node/backend/src/services/contextCompressor.js:858-862` 把 base64 data URL
替换成 `` `[image: ${mime}]` ``（`:652` 的 `BASE64_DATA_RE` 匹配 ≥100 base64 字符），
**不落盘、不留路径** ⇒ 压缩后模型再也看不到那张图，也无法 `read` 回来看。
对照 mcode：早期工具图片替换为「**含路径的一行说明**」并落盘到会话的
`reports/tool-outputs/`，压缩摘要附 `snapshots/` 与该目录，模型可再 read 回来看图。
**阶段：P1。**

### G-2 压缩丢资产：工具输出直接截断
同文件 `:864-876`：超过 `MAX_TOOL_RESULT_CHARS`（5000，`:48`；错误结果放宽到 4 倍即 20000，`:71`）
就 `slice` + 一行「truncated from N chars」，**原文不落盘**。
**阶段：P1。**

### G-3 工具输出落 tmpdir，会话结束即失
`core/runtime/node/backend/src/tools/_toolResultNormalizer.js:273-308`（`maybePersistLargeResult`）：
超过 `DEFAULT_PERSIST_THRESHOLD`（50000 字符，`:260`）时写到
`os.tmpdir()/khy-tool-results/<toolName>-<Date.now()>.txt`（`:287`、`:291`），
提示语是「Use Read tool with offset/limit to process this file」（`:302`）。
⇒ 路径在**系统临时目录**，不在会话目录里；重启/清理/换机即失，且无法作为证据回溯。
**阶段：P1。**

### G-4 能力兜底靠模型名启发式
`core/runtime/node/backend/src/services/gateway/visionCapability.js:104-192`（`isVisionCapableModel`）
末段 `:191` 回退到 `_matchesNameHint(modelLower)`，词表在 `:25-53`（`VISION_NAME_HINTS`：
vision / multimodal / omni / -vl / vl- / qwen-vl / internvl / cogvlm / glm-4v / minicpm-v /
llava / pixtral / step-1v / step-3. / yi-vision / gpt-4o / gemini / claude-3 / claude-opus /
claude-sonnet / claude-haiku / image）。
中间有 env 纠正通道（`KHY_TEXT_ONLY_MODELS` / `KHY_VISION_MODELS`，`:111`、`:116`）与
`BUILTIN_TEXT_ONLY_MODELS` 精确集，但**没有 provider 声明的 canonical 能力字段**。
对照 mcode：`capabilities.support_image` / `max_images_per_request` / `max_request_body_bytes`
（Anthropic 官方 28 MiB、Google Cloud 26 MiB、api.openai.com 64 MiB、其他 18 MiB）/
`contextWindowOptions:[512000, 1000000]` / `thinking.effortOptions` 档位词表，
**绝不靠模型名猜**，且连接测试成功才落盘、失败不保存。
**阶段：P2。**

### G-5 媒体预算散落 + 单请求图片数量上限缺位
`core/runtime/node/backend/src/services/gateway/adapters/_imageTranscode.js:44-45`
（`_MAX_BYTES = 5 * 1024 * 1024`、`_MAX_DIM = 2048`）、`:108-110`（只缩不放的 scale 表达式）。
这两个常量是**单个 adapter 内的私有字面量**，没有跨 adapter 的单一真源，也没有
per-provider 的请求体字节上限。
单请求图片数量上限：`core/runtime/node/backend/src/services/gateway/aiGateway.js:1834`
的 `extractImageOcrDetails(images, { maxImages = 3, maxChars = 1200 })` 是 **OCR 兜底路径**
的默认值，**主通路的单请求图片数量上限未核实存在对应声明**。
**阶段：P2。**

### G-6 权限两套裁决 + pattern 分支默认关
- `core/runtime/node/backend/src/services/domain/security/permissionPolicy/index.js:68-169`
  （`evaluate(toolName, params, ctx)`，按 category 走白名单/策略）
- `core/runtime/node/backend/src/services/permissionStore.js:320-341`（pattern 分支，deny 优先于 allow）
- 门控 `permissionStore.js:71-74`（`_patternRulesEnabled()` → `KHY_PERMISSION_PATTERN_RULES`，
  默认**关**，registry 不可用 → fail-closed）

⇒ 同一个「这个工具调用允不允许」有两个裁决入口，且 pattern 规则（mcode 的
`permission.json` v2 = `{version, allow[], ask[], deny[]}`，每条 `tool_name` +
`matcher{kind:"command"|"path", pattern, actions?}`，path matcher 可用
`actions:["write"]` 区分读写）在 Khy 默认不生效。
**阶段：P3。**

### G-7 缺 owner 租约：两进程同开即 SQLITE_BUSY
`core/runtime/node/backend/src/coordinator/taskBoard.js:116-126`（注释自述「two processes opening
the shared taskboard.db at the same time can hit SQLITE_BUSY on open/DDL」，
`MAX_OPEN_ATTEMPTS = 3` 有界重试）、`:129-158`（DDL）、`:210`（CAS 认领）。
⇒ 现状是「撞了再重试三次」，不是「先拿租约再开库」。
对照 mcode：`runtime-owner-leases/*.owner` 租约锁 + SQLite WAL。
**阶段：P4a。**

### G-8 会话双轨 + 行级迁移缺失
- **双轨**：`core/runtime/node/backend/src/services/sessionSearchIndex.js:5-6` 自述
  「Write-through companion to sessionPersistence.js（JSON files remain primary）」⇒
  JSONL 是主真源、SQLite FTS5 只是索引（`:9` 库在 `~/.khyquant/sessions.db`，WAL 模式）。
  `core/runtime/node/backend/src/services/sessionPersistence.js:289-307` 的 `_appendDurable`
  是逐行 append（`:296` 门控关时逐字节等价 `fs.appendFileSync`；开时 `:299-308`
  openSync('a') + writeSync + **fsync 失败降级不抛**）——**它有耐久性，没有跨进程互斥**：
  没有任何 owner 租约或文件锁保护并发 append。
- **行级迁移缺失**：`core/runtime/node/backend/src/bootstrap/migrations.js:41-53` 起的 `MIGRATIONS`
  只有 4 个版本条目（1.0.0 建数据目录 / 1.0.1 清陈旧缓存 / 1.1.0 / 1.2.0），全是**目录级/表级**动作；
  `core/runtime/node/backend/src/services/modelRegistry/migrate.js:13` 自述「本仓没有 migration 框架」，
  用「`PRAGMA table_info` 守卫的 `ensureColumn`」这个最小可审形态；
  `core/runtime/node/backend/src/services/modelRegistry/schema.js:36` `SCHEMA_VERSION = 1`，
  `migrate.js:69` 只回 `{ ok, created, version }`。
  对照 mcode：5 套行级迁移链（35 + 50 + 50 + 51 + 58）。
**阶段：P4b（需人裁决）。**

---

## 五、阶段路线（P1 → P4b）

> 每阶段四件套：**学什么 / Khy 落点 / 客观判据 / 风险与红线**。
> 「客观判据」一律写成**可执行、可复算**的形式，不写「更好」「更完善」这类无法判假的词。

### P1 · 压缩不毁信息（最高优先，无 schema 变更、无迁移风险）

**学什么**：压缩时把「会丢的资产」变成「可回读的资产」——
①图片降级为「含路径的一行说明」而非无路径占位符；②工具输出截断前先落盘；
③落盘位置在**会话目录**而非系统 tmpdir；④压缩摘要附带资产目录清单。

**Khy 落点**
- `core/runtime/node/backend/src/services/contextCompressor.js:858-862`（图片占位符）
- `core/runtime/node/backend/src/services/contextCompressor.js:864-876`（工具输出截断）
- `core/runtime/node/backend/src/tools/_toolResultNormalizer.js:273-308`（tmpdir 落盘）

**客观判据**
1. 一条含 ≥1 张 base64 图（`BASE64_DATA_RE` 命中）的会话，走完压缩后：占位文案里
   **必须出现一个存在的绝对路径**；对该路径执行 `fs.existsSync` 为 true；字节数 > 0。
2. 一条工具输出 > 5000 字符（错误结果 > 20000）的会话，压缩后：原文在会话目录下可
   `read` 回全部内容，`slice` 前后拼接与原文逐字节相等。
3. `maybePersistLargeResult` 的产物路径**不再是** `os.tmpdir()/khy-tool-results/` 前缀
   （改为会话目录下的稳定子目录，如 mcode 的 `reports/tool-outputs/` 同义位置）。
4. 压缩摘要文本中列出资产目录及其条目数；条目数与磁盘实际文件数相等。
5. 反向控制：摘掉落盘那一行，上述 1–4 全部失败（证明判据不是恒真）。

**风险与红线**
- **不为了塞图片把整段对话压成摘要**（mcode 的明确边界，Khy 照抄这条判断）。
- 落盘会**新增磁盘写入**：必须走 `utils/dataHome` 解析器，禁止在仓库根造 `.khy` /
  `.khyos` / `.khy-runtime`（CLAUDE.md §二 B8，`check-repo-layout.js` 的 `root-shadow-dir`
  是 error 级硬闸）。
- 会话目录体积会增长 ⇒ 与体积治理基线（`npm run check:repo-size` / `frontend-size-baseline.json`）对齐，
  **不许静默放大**。
- `contextCompressor.js` 现 2,178 行（未超 R4），**改动后仍不得超 2500 行**；超了就先拆文件
  （同名 re-export + DI 保字节等价），不在同一批里又改逻辑又拆文件。

---

### P2 · 能力与媒体预算显式声明

**学什么**：把「猜」换成「声明 + 探测」。
①provider 能力字段化：`support_image` / `max_images_per_request` / `max_request_body_bytes` /
`contextWindowOptions` / `thinking.effortOptions`；②媒体预算从 adapter 私有字面量收成单一真源；
③**连接测试成功才落盘，失败不保存**。

**Khy 落点**
- `core/runtime/node/backend/src/services/gateway/visionCapability.js:25-53`（`VISION_NAME_HINTS`）、
  `:104-192`（`isVisionCapableModel`，末段 `:191` 回退名字匹配）
- `core/runtime/node/backend/src/services/gateway/adapters/_imageTranscode.js:44-45`、
  `:108-110`（`_MAX_BYTES` / `_MAX_DIM` / scale 表达式）
- `core/runtime/node/backend/src/services/gateway/aiGateway.js:1834`（OCR 兜底 `maxImages = 3`，
  **主通路单请求图片数量上限未核实**）

**客观判据**
1. 一个**未出现在** `VISION_NAME_HINTS`、也未进 `KHY_VISION_MODELS` 的视觉模型，
   在 provider 已声明 `support_image: true` 时 `isVisionCapableModel` 返回 **true**
   （证明判定不再依赖名字）。
2. 同一模型在 provider 未声明任何能力时，行为与今日**逐字节相同**（`_matchesNameHint` 兜底不变）
   ⇒ 声明是增量，不是替换。
3. `_MAX_BYTES` / `_MAX_DIM` 收敛到一处常量；`grep -rn "5 \* 1024 \* 1024"` 与
   `grep -rn "2048"` 在 `services/gateway/adapters/` 下的命中数**下降**（只降不升）。
4. 每个已接 provider 落盘一份能力记录；对同一 provider 发一次必然失败的连接测试，
   **磁盘上不新增/不修改**该记录（mcode 的「失败不保存」判据）。
5. 单请求图片数量上限：给出一个可执行常量与一处读取点；若结论是「暂不设」，
   必须在代码注释与本文同时写明「未设」及理由，**不留沉默缺口**。

**风险与红线**
- **绝不**因为「猜错能力」而悄悄丢弃用户图片——降级必须留下可观测痕迹
  （`[DESIGN-ARCH-031]` 网关日志租界隔离的可见性判据适用）。
- 能力声明是**新真源**，与 `modelRegistry` 的 `SCHEMA_VERSION = 1`
  （`core/runtime/node/backend/src/services/modelRegistry/schema.js:36`）的关系要先裁定：
  加列走「只加不改」（`modelRegistry/migrate.js:12-15` 已声明此策略），
  **不得**在同一批里改列语义。
- `visionCapability.js` 是**纯叶子**（`:20` 自述零外部依赖、无副作用、env 可注入可测）——
  引入 provider 能力读取**不得**破坏该契约；若必须读 IO，就把 IO 留在调用侧、把纯函数留下。

---

### P3 · 权限单一契约

**学什么**：一个「允许/询问/拒绝」的单一裁决入口 + 三段式匹配器
（`allow[]` / `ask[]` / `deny[]`，每条带 `tool_name` + `matcher{kind, pattern, actions?}`，
path matcher 可用 `actions:["write"]` 区分读写），配合 Ask / Auto / Full access 三档 + Plan Mode。

**Khy 落点**
- `core/runtime/node/backend/src/services/domain/security/permissionPolicy/index.js:68-169`（`evaluate`）
- `core/runtime/node/backend/src/services/permissionStore.js:320-341`（pattern 分支）
- `core/runtime/node/backend/src/services/permissionStore.js:71-74`（`_patternRulesEnabled`，默认关）

**客观判据**
1. 同一组 `(toolName, params, ctx)` 输入，两个现有裁决入口给出**相同结论**；
   若结论不同，则新的单一入口必须有明确的优先序注释，且该优先序有对拍测试钉住。
2. `KHY_PERMISSION_PATTERN_RULES` 显式设为 `1` 时，一条 `matcher{kind:"path",
   pattern:<某文件>, actions:["write"]}` 的 deny 规则使对该文件的**写**被拒、
   对同一文件的**读**不受影响（证明 actions 维度真的生效）。
3. 门控关时（默认态）行为与今日**逐字节相同**——`permissionStore.js:68-70` 的注释已承诺
   「byte-identical legacy behavior」，该承诺要有测试钉住，不能只靠注释。
4. registry 不可用 → fail-closed（`permissionStore.js:75-77` 的 catch 返 false）；
   对拍测试：制造 registry require 失败，确认不放行。

**风险与红线**
- **fail-closed 方向不许反**：任何「为了让某功能跑通而临时放行」的改动都是安全回退。
- 这是**安全面**，属 CLAUDE.md §一 R2 的近邻；改动必须人review，AI 不自行拍板开默认。
- pattern 分支从「默认关」到「默认开」是**用户可见的行为变更**，按 CLAUDE.md §二 B7
  **MINOR 递增必须人点头**。
- 不新增 `KHY_*` 门控（`[DESIGN-ARCH-224]` R-2 的零新增门控纪律适用）；
  若确需门控，走 debt-ledger「新门只登记不新增」。

---

### P4a · owner 租约

**学什么**：开库**之前**先拿租约（`runtime-owner-leases/*.owner`），
把「撞了重试三次」换成「只有一个 owner」。

**Khy 落点**：`core/runtime/node/backend/src/coordinator/taskBoard.js:116-126`
（`MAX_OPEN_ATTEMPTS = 3` 有界重试）、`:129-158`（DDL）、`:210`（CAS 认领）。

**客观判据**
1. 两个进程同时启动：第二个进程在拿到租约前**不打开** taskboard.db；
   用 `strace`/fs 监视或日志断言「open 发生在 lease acquired 之后」。
2. 现有 `SQLITE_BUSY` 有界重试路径仍有测试覆盖（不许因加租约而删掉重试——
   租约管「谁开」，重试管「开之后撞一下」）。
3. 租约可观测：`khy doctor` 或等价诊断能报出「当前 owner 是谁、租约何时到期」。
4. 崩溃恢复：杀掉持有租约的进程，下一个进程能在**有界时间**内接管
   （租约过期时间必须是常量或可注入，测试里可缩到毫秒级）。

**风险与红线**
- **租约不能变成新的单点故障**：租约服务本身不可用时必须 fail-open 到今日行为
  （今日行为 = 有界重试 3 次），不许 fail-closed 把整个任务板关掉。
- `taskBoard.js` 现 1,038 行，改后不得超 2500 行。
- `khy doctor` 不能当数据库验收（本机既有教训）；判据 3 只要求「能报」，
  验收靠判据 1/2/4 的对拍测试。

---

### P4b · 行级迁移与会话真源单轨（**需人裁决**）

**学什么**：行级迁移链（mcode 5 套：35 + 50 + 50 + 51 + 58）+ 单一状态库。
**但「换库」与「解决迁移」是两件事**（见 §六），Khy 的真问题是迁移框架缺失，
不是「没用 mcode 那个库」。

**Khy 落点**
- `core/runtime/node/backend/src/bootstrap/migrations.js:41-53` 起的 `MIGRATIONS`（4 个版本条目，
  目录级/表级）
- `core/runtime/node/backend/src/services/modelRegistry/migrate.js:13`（自述无 migration 框架）、
  `:69`（只回 `{ ok, created, version }`）
- `core/runtime/node/backend/src/services/modelRegistry/schema.js:36`（`SCHEMA_VERSION = 1`）
- `core/runtime/node/backend/src/services/sessionSearchIndex.js:5-6`（JSONL 主、SQLite 索引）
- `core/runtime/node/backend/src/services/sessionPersistence.js:289-307`（`_appendDurable`：
  有 fsync、**无跨进程互斥**）

**客观判据（必须先有的地基，再谈单轨）**
1. 行级迁移框架落地后：一次「加列」迁移 = 一条带版本号的迁移记录；
   旧版本数据文件在新代码下打开**不丢行**（迁移前后行数对账，等式成立）。
2. 迁移幂等：同一条迁移跑两次，第二次是 no-op（`bootstrap/migrations.js:39`
   已要求「Each migration must be idempotent」，但当前无对拍测试钉住）。
3. `sessionPersistence` 的并发 append：两个进程同时写同一 JSONL，
   结果是**行不交错、行不丢**（当前 `_appendDurable` 无跨进程保护，此条**预期失败**，
   作为待修的客观证据而非通过项）。
4. 单轨改造的**前置闸**：先有 1–3 全绿，才允许讨论「SQLite 从索引升为主真源」。

**风险与红线**
- **这是本文唯一必须等人拍板的一项**，AI 不自行决定：涉及既有会话数据的迁移口径、
  失败回滚、以及「JSONL 主真源」这个已实现设计的取舍。
- 单轨不等于「照搬 mcode 的 89 表」——表数量不是目标，迁移能力才是（§六）。
- 任何迁移都必须可逆或有快照；`[DESIGN-ARCH-228]`（数据落库与代码数据关注点分离）
  是同一议题的上位裁决，动手前先读它，不另起炉灶。
- 迁移期间**不许**改 JSONL 的行格式语义（那会让所有历史会话同时不可读）。

---

## 六、明确不学的三件

### 6.1 mcode 的 chunk 打包形态 —— 不是架构
mcode 产物里的 chunk 分包是 **rolldown 打包产物**，不是分层设计。Khy 对应的真病是
`core/runtime/node/backend/src/services/tool/toolUseLoopCore.js` **10,799 行 / 534,635 字节
（≈522 KiB，2026-11-26 实测）**，破 R4 的 2500 行红线 4.3 倍。
**解法是拆文件**（同名 re-export + DI 保字节等价，CLAUDE.md §二 B3「god-file 抽取保函数体
字节不变」），不是学它的分包目录形状。
⇒ 拆 `toolUseLoopCore.js` 是独立一轮工作，有它自己的门禁与判据，**不与本文任何阶段混批**。

### 6.2 mcode 的静态 features 开关 —— Khy 的判据更强
mcode 用 `mavis/features/{delegation, memory, task-management, web-search, cron}.md.hbs`
这类静态开关决定注入哪些段。Khy 的 `PROMPT_INTENT_SECTION_RULES`
（`constants/prompts.js:182-245`）是**意图 + 任务规模双正交闸门**，
且 `promptSectionTaxonomy.js:34-39` 有四层 rank + `promptFreshness.js` 的新鲜度戳。
照搬静态开关是**退化**。

### 6.3 mcode 的 89 表全量照搬 —— 换库不解决迁移问题
Khy 缺的是**行级迁移框架**（`bootstrap/migrations.js:41-53` 只有 4 个目录级/表级条目；
`modelRegistry/migrate.js:13` 自述无框架）。把表结构照搬过来，迁移问题原样存在。
⇒ P4b 的目标是迁移能力与真源单轨，**不是表数量**。

---

## 七、风险与红线汇总（跨阶段）

| 红线 | 出处 | 对本文各阶段的作用 |
|---|---|---|
| R1 禁止 AI 自动 commit/push | CLAUDE.md §一 | 本文只产出文档；任何阶段落地都须人点头后由人提交 |
| R4 上帝文件门 2500 行 | CLAUDE.md §一；`domain/project/projectHygiene/thresholds.js` | P1/P2/P3/P4a 改动后相关文件不得超限；`toolUseLoopCore.js` 的拆解是独立批次 |
| B3 外科手术式改动 | CLAUDE.md §二 | 一个阶段一件事；不顺手重构 |
| B7 版本递增位由人定 | CLAUDE.md §二 | P3 的 pattern 默认开、P4b 的单轨都是用户可见变更 ⇒ MINOR 必须人点头 |
| B8 数据家只有一个 | CLAUDE.md §二；`check-repo-layout.js` 的 `root-shadow-dir` | P1 新增的资产落盘必须走 `utils/dataHome`，禁在仓库根造影子目录 |
| 体积只降不升 | `frontend-size-baseline.json` / `npm run check:repo-size` | P1 落盘会增体积，须与基线对账，不许静默放大 |
| 软著就绪 | `[DESIGN-IP-001]`；`check-copyright-readiness.js` | 本文是设计文档，不进登记材料候选；不新增界面标题/产品名/版本串 |
| 零静默失败 | `[DESIGN-ARCH-028]` | 每个阶段的「未测 / 未设 / 未核实」必须显式写出，不留沉默缺口 |

---

## 八、需要人回答的问题

1. **P4b 的会话真源单轨**：JSONL 主真源是否保留？若要迁到 SQLite 主真源，
   迁移口径（哪些字段、失败回滚、历史会话是否强制迁移）由人定。
   上位裁决先读 `[DESIGN-ARCH-228]`。
2. **P3 的 pattern 规则是否默认开**：默认开是用户可见行为变更（B7 → MINOR 需人点头）；
   默认关则 P3 的判据 2 只能在显式设 `KHY_PERMISSION_PATTERN_RULES=1` 下验证。
3. **P2 的能力声明真源放在哪**：进 `modelRegistry`（要走「只加不改」）还是独立的
   provider 能力库？这决定 P2 与 `[DESIGN-ARCH-228]` 的边界。
4. **P1 的资产目录命名**：是否采用 mcode 的 `reports/tool-outputs/` 同义位置，
   还是并入 Khy 既有目录（需先查是否已有等价落点，避免第二个真源）。
5. **`toolUseLoopCore.js`（10,799 行）的拆解排期**：它不在本文任何阶段里，
   但是 R4 超限 4.3 倍的最大单体；是否需要独立批次与人排期。

---

## 九、版本历史

| 版本 | 日期 | 变更 |
|------|------|------|
| 0.1.0 | 2026-11-26 | 初始版本：只读侦察产出。mcode 四层结构与单一 Runtime 生命周期；Khy 已更强不照搬的 9 处；差距 G-1~G-8；阶段路线 P1/P2/P3/P4a/P4b；明确不学三件。**零源码改动**，未跑通任何实现验证（本文是设计文档，不承诺行为） |



