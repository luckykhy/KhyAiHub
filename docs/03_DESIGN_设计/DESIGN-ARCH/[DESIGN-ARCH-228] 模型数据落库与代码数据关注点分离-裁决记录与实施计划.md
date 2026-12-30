<!-- IMPL-STATUS: todo -->
# [DESIGN-ARCH-228] 模型数据落库与代码/数据关注点分离——裁决记录与实施计划

> 2026-11-25。用户诉求：「khyaihub 的模型所有不要硬编码，模型列表请落到数据库中，
> 代码与数据进行关注点分离」。
>
> 本文是**裁决记录 + 可执行实施计划**，不是设计论证。设计论证（为什么 8 张表、为什么
> 观测账本留 JSON、为什么语义常量不进库）在「方案内核」一节给出结论与依据，完整推演见
> 本轮两轮 workflow 的产物（盘点 107 处硬编码点 / 36 个可复用动态源）。
>
> **实施状态：未开工。** 本文落地后，按 §五 的 phase 顺序执行；每 phase 的验收以该节
> `verify` 为准，不以「感觉没问题」为准。

---

## 一、为什么需要这份文档

### 1.1 现状：107 处硬编码，且已有「改一处处处漏」的实证

两轮并行盘点（按模态：模型 id 列表 / 能力元数据 / 池默认映射 / 免费目录与账本 /
现有 DB 模式）去重后得 **107 处**，按 kind 分布：

| kind | 数量 | 代表 |
|---|---|---|
| default-model-map | 24 | `apiAdapter.js:60` 与 `aiGateway.js:1316` 是**同一张 11 条映射的两份逐条重复拷贝，值完全一致** |
| model-id-list | 19 | `constants/models.js` 17 组数组（23 个 id）、`agnesImageModel`、`zhipuGlmModel` |
| free-catalog | 11 | `freeModelChannels.js`（带中文展示文案）、`customProviderRegistrar.BUILTIN_ZEN` |
| capability-table | 10 | `cli/ai.js:96 MODEL_CAPABILITIES`、`visionCapability` 6 条精确 id |
| retired-list | 7 | `futureProofing.RETIRED_MODEL_IDS`(10) / `MODEL_RETIREMENT`(3×四供应商档) |
| context-window | 3 | `modelContextWindows.js` 的 exact 表 + prefix 表 |
| probe-id | 2 | `providerConnectivitySpec._TEST_MODEL` |
| other | 31 | 含 `expandModelService.KHY_EXPAND_MODEL_ID` 等**语义常量**（不该进库） |

「改一处处处漏」不是假想：`apiAdapter.js:60` 与 `aiGateway.js:1316` 两份镜像表现在就要
靠人同步；`imageGenService.js:562/563` 还有 `agnesImageModel` 那对 id 的第二份拷贝。

### 1.2 但真正的风险是门禁口径错，不是硬编码本身

第一轮方案被两份对抗式验证推翻（一份 major 覆盖面、一份 blocker 门禁空转）。修正轮
实跑命令后确认三件此前被误判的事实，**它们影响本仓所有本地验证，不只是本计划**：

1. **`npm run arch:god` 结构上永远不可能失败。** 它等于
   `archDebtScan.js --god-report`，该 flag 登记在 `READ_ONLY_SUBCOMMANDS`
   （`archDebtScan.js:1266-1270`），`main()` 命中即 `return 0`（`:1302`）。实测输出
   「超限文件: 31 个」而 EXIT=0。**CLAUDE.md §三 把它列为验收门禁是误导性的**——
   它是一份只读拆分待办清单。真正阻断的只有默认模式
   `node core/scripts/archDebtScan.js`（`.github/workflows/pr-gate.yml:99`）。
2. **`core/runtime/node/backend/` 下曾有一个空的嵌套 git 仓库**（`.git`、0 objects、unborn
   master、只有 `git init` 骨架），使 `computeRepoPrefix()` 返回空串 ⇒
   `archDebtScan --changed` 无条件 `undetermined=true` 且 `scanned=3689`（实为整棵 src 树），
   `check-file-ratchet` 的 `before` 大面积取不到 ⇒ 文件被当成新增按绝对 caps 判。
   **本计划开工前已删除该嵌套仓并备份**（备份在仓库外），删除后实测：
   `archDebtScan --changed` `undetermined` True→False、scanned 3689→119、errors 173→18。
   ⚠ 但 `check-file-ratchet` 的 errors 仍是 **615**（此前误读为降到 1，已更正）——
   那是相对 `merge-base(khy-mirror/main)`=4613564f 的真实存量漂移，嵌套仓只是让它
   显得更糟。**本机 `--changed` 类读数自删除后才可信。**
3. **`archDebtScan --changed` 不跑 R2b**（`runChangedGate:1218-1259` 全程无
   `scanGodGrowth` 调用），且 CI 里没有嵌套仓、行为不同。本地方其数字**不得**作为
   绿灯或红灯依据。

---

## 二、方案内核（保留不变，10 项）

以下结论经过两轮独立设计 + 一轮对抗式验证 + 一轮修正后仍成立，实施时不许悄悄改：

1. **8 张 better-sqlite3 表**：`model_registry_meta`（schema_ver/seed_version/行数快照）、
   `model_catalog`（有序清单，ordinal=优先级，is_default，discovery 保留 builtin|probed
   状态机）、`model_default_binding`（scope+key→唯一模型 id）、
   `model_context_window`（exact 先于 prefix，prefix priority 忠实反映原数组序）、
   `model_capability`（request_analysis / vision_exact / text_only_exact 三 scope）、
   `model_retirement`（reason 决定可否自愈，remap_to 承接智谱重映射）、
   外加承接免费渠道目录族的 2 张。
2. **不建 `model_probe` 表**：`providerConnectivitySpec._TEST_MODEL` 的 7 条落
   `model_default_binding[scope='connectivity_probe']`——它与「池默认模型」同形，
   单独拆表只多一套 DDL/索引/迁移样板。
3. **不建 `model_pricing` 表**：`config/models/pricing.json` 已外置且三层加载
   （env > appHome > bundled）工作良好，落库等于造第二真源。`usageFormatter.DEFAULT_MODEL_PRICING`
   与 `ccPricing.OPENAI_PRICING` 改为读 `modelPricing.js`。
4. **观测型账本继续留 JSON，不迁 DB**：`zenRetiredModels` / `zenModelStability` /
   `contextWindowStore` / `toolCapabilityStore` / `visionCapabilityStore`。理由是运行期
   高 churn 写入会污染读路径、WAL 增长、prune 语义与静态行纠缠。**这条提升为一条
   node:test 断言**：任一观测型账本若出现在本套表的写入路径上即报错。
5. **语义常量绝不进库**：`khy-expand`（对外 model API 契约，落库会让路由判据依赖 DB
   行是否存在，冷库即路由失效）、池 key、适配器 key、`NATIVE_TOOL_USE_ADAPTERS`、
   分类器正则、`EFFORT_PRESETS`、`BUILTIN_PROVIDERS` 的 envKey/baseUrl、
   `MODEL_CAPABILITIES` 的 12 维能力词表、`capabilityMatrix` 的 19 条 DESCRIPTORS。
   **进库的只该是会随上游变化的数据。**
6. **优先级链**：env（运维逃生口，最高）> `customProviderRegistry` 用户登记 > DB >
   bundled snapshot > 硬编码标量兜底。**registry 自身永不写 env**
   （不调 `mergeJsonEnvVar` / `removeJsonEnvVarKey`），否则「代码拥有契约」的线就糊了。
7. **上下文窗口只替换「静态表」那一层**：`KHY_MODEL_CONTEXT_WINDOW_MAP` > adapter 上报 >
   `contextWindowStore` 学习层 > free-catalog feed > DB > 128000 兜底，顺序逐字保序。
   DB 必须排在所有学习层之下，否则就是第五份窗口真源。
8. **新门 `KHY_MODEL_REGISTRY` 必须显式登记 `default-on`**：未登记名
   `isFlagEnabled` 缺省返 true（`flagRegistry/index.js:4276`）= 静默恒开。它是
   kill-switch 而非功能门：置 0 时各消费方回落改前常量路径，用于单 phase 回滚。
9. **`constants/models.js` 的 `PRIMARY.*` 保留在语义常量层，不进 DB**；文件本身在
   Phase 9 整批删除（见 §四 裁决 3）。
10. **取址一律经 `utils/dataHome`**（B8），新库落
    `T0-authoritative/state/model-registry.db`，不落数据家根第 7 个可寻址项
    （撞 `works/data/khy` max=6 预算）。

### 2.1 落点与 d3-purity 的正解

**`src/services/modelRegistry/` 留在 `src/services` 下（D1，持全部 better-sqlite3 IO）**，
依据 `DOMAIN-DEPS.json:53-60` D1 roots 含 `src/services` 且 `domainOf` 最长前缀胜出。

被 `src/constants/`（D3）消费的问题，正解是仓内已有逐字先例的**依赖倒置**：
D3 侧只新增一个零 IO 钩子 `src/constants/modelRegistryHooks.js`，形状照抄
`src/services/management/index.js:1-4` 的「D1 assembly entry + bind」与
`customProviders.resource.js:17-34` 的「`let _x = null` + `bind()` + 未绑定抛具体错误」。
消费方经钩子取值，**不出现任何 D3→D1 相对 require**。

⇒ 新增跨域边 = 0，**不需要动 `DOMAIN-DEPS.json`，不需要任何人点头改守卫扫描面**。
第一轮曾提议改守卫，修正轮判为「不建议」：那是治理动作，按 DESIGN-ARCH-188 的 Δ 流程
要走人，而依赖倒置能零治理成本拿到同样结果。

---

## 三、12 项裁决（2026-11-25，按「我的建议」作出）

> 每项给出裁决与理由；「不这么裁会怎样」是触发条件，不是修辞。

| # | 问题 | 裁决 | 理由 / 不裁的后果 |
|---|---|---|---|
| 1 | 是否授权本任务范围内 `git commit`（不含 push） | **授权，每 phase 一次** | 买到的是「20 个新文件以 status 'A' 进 `check-file-ratchet` 扫描面、被 caps 机器强制执行」。买不到清掉 615 条 error，对已在 delta 内的 9 个文件的度量也毫无影响。不授权则新文件只能靠 T4-transient 求值器手工等价物，验收记录里必须注明「这是手工等价物」。R1 的推送红线不放宽。 |
| 2 | `arch-debt-baseline` 是否跑 `--update-baseline` | **跑，但必须单独提交** | 今天 34 项（R1×5 / R2×3 / R2b×24 / R3×2）没有一项落在本计划改动面上，一行不改门禁也照样红。出口只有 `pr-gate.yml:97` 认可的那条。**必须与模型仓库化分开提交**，否则「承认 34 项存量债」会被埋进「模型列表落库」的 diff 里，审阅者看不出自己批准了什么。 |
| 3 | `MODEL_IDS` 公开导出去留 | **保留为语义常量，同批改测试** | `prompts.js:21` 的 PRIMARY 在 `:59-64` 摊平为 `MODEL_IDS` 公开导出，`tests/modelConstants.test.js:127` 消费它。从新真源重新派生会 +1 条 d3-purity，而 domain-direction 今天 202>199 **无余量**；且 opus/sonnet/haiku 是 code-level 契约不是可变数据。 |
| 4 | `core/runtime/node/backend/` 空嵌套 git 仓库是否删 | **已删（开工前）** | 它是本机所有 `--changed` 读数失真的根因。删除后 `archDebtScan --changed` undetermined True→False、scanned 3689→119。已备份到仓库外。 |
| 5 | python 侧五槽 tier→model 表是否也从 DB 读 | **不同批，登记为刻意不对称** | `_bootstrap.py:1381-1429`（含 `cli.py:1597-1604` hybrid 分支 3 个 dated id）写进 `~/.claude/settings.json` 后由**外部 Claude Code 直接消费**，khy 侧改库改不到它；让 python 读 sqlite 是大动小收益。但要写进文档并在 §六 登记清单留痕，否则「模型全部落库」在 python 侧静默不成立。 |
| 6 | env 种子两侧不对称是否刻意 | **补齐 python 侧，同批** | JS `init.js:689-702` 播 5 个 key，python `_bootstrap.py:2088-2091` 只播 3 个，缺 `PROXY_MODEL_ROUTE_MAP` / `PROXY_PRIMARY_ADAPTER` / `GATEWAY_PREFERRED_MODEL`。不补齐则「pip 安装与电脑侧开箱可用的模型族不同」被固化，且无守卫能发现。 |
| 7 | `UNTRUSTED_SOURCES` 补 `'baseline'`/`'injected'` | **补** | `modelListTruth.js:64`。这是行为变更不是纯重构：补进去会让 kiro 的 11 条基线行与 kiro/trae 注入行开始被上游权威覆盖律过滤/隐藏。不补则把这个绕过**永久固化进 DB**，T-029 幽灵模型治理在 kiro/trae 两个通道上继续失效，且搬迁后无人说得清回落路径。 |
| 8 | 三个既有 env 门登记为 default-on | **登记** | `KHY_KIRO_INJECT_CLAUDE_MODELS`（`kiroAdapter.js:372-374`）、`KHY_TRAE_INJECT_MODELS`（`traeAdapter.js:171-173`）、`KHY_RELAY_BARE_ALIAS`（`aiGateway.js:1721-1731`）现在都是直读 `process.env` 的原始形态。迁库后语义从「注入硬编码表」变成「DB 目录与注入表的合并开关」——不登记则三个控制合并行为的环境变量处于无登记、无文档、无 CANON 关闭路径状态。 |
| 9 | `prompts.js` ≈29 条 D3→D1 懒 require 改 bind 钩子 | **改** | 它同时是 R2b 还债（−103 行）和 d3-purity 降债（36→7）的**唯一最省法**：不是加一条边而是删掉现有 28 条边。它是 `check-change-safety.js:104` 点名的 system prompt core（HIGH_RISK），但正因如此需要显式裁决而不是默认绕过。不改则两个门继续红。 |
| 10 | `src/services/models/index.js` 死代码退役还是保留 | **退役（删）** | 全仓零 require 站点，DESIGN-ARCH-188 F1-E8:210 已判死；其 `initDefaults` 的 10 条 seed 与 `getModelsDir` 的 `os.homedir()` 拼路径正是新库要取代的东西，且被 `src/models/`（Sequelize ORM）同名遮蔽。删除本身是 `check-change-safety` 的 deletions warning，不阻断。 |
| 11 | `check-model-hardcoding` fail-soft 是否改 fail-loud | **改 fail-loud** | 现在读不到 `constants/models.js` 就返回空监视名单并 exit 0（`check-model-hardcoding.js:44-52`，`:41` 注释自陈「静默放行」）。不改则 Phase 7 只能「换真源」而不敢关软失败通道，**下一个类似删除仍会静默关闸**——这正是 DESIGN-ARCH-185 记录过的同构事故。 |
| 12 | `MODEL_MEMORY_GIB` 落哪里 | **`config/models/resource-budget.json`** | 与 `pricing.json` 既有优先级链同构；进 `model_catalog` 的数值元数据列会让目录行承担内存语义。经 `utils/dataHome.getAppHome()` 解析（B8）+ env `KHY_MODEL_MEMORY_GIB_MAP` 覆盖。其 10 个 id 是 `FALLBACK_MODELS` 的子集，两表必须同批改否则内存估计与选择序互相漂移。 |

### 3.1 二次验证揪出的 5 处「写成验收条件却物理上过不了」（一并修正）

这不是裁决，是修正；实施时按修正后的写法，不要按原写法：

1. **Phase 0 的 verify ④⑤ 后移到 Phase 2a**：「`khy backup status` 清单出现新库」
   「PRAGMA quick_check 证明进了 `_discoverDatabases`」在 Phase 0 **过不了**——那会儿库还
   不存在。Phase 0 只保留静态断言（如 require 后断言 `SQLITE_ASSETS.length===3` 与第三项 rel）。
2. **Phase 4 的 verify ③ 改口径**：「domain-direction 必须 ≤199」过不了（今天 202）。
   改为「**不得高于 Phase 0 存档值，且 `--list=domain-direction` 中不得出现本 phase 触碰
   文件的新增项**」；≤199 只保留在 Phase 6 之后的 Phase 10 验收里。
3. **`pathCount` 语义统一声明**：不含同名同目录测试。据此 P4 改 13、P9c 改 15，全文一致。
4. **Phase 1 补一条**：`node core/scripts/ci/check-change-safety.js --promote=sensitive-paths
   <flagRegistry/index.js 路径>` 必须无 `weak-model-banner` error——该文件在
   `WEAK_MODEL_BANNER_FILES`（`:117`）里。
5. **Phase 8 标注为全文唯一无机器绿灯的 phase**：python 侧验收只能靠人工两侧 env key
   对账表，verify ② 保持「未实测」标注并在 gateNotes 写明。

---

## 四、实施计划：15 个 phase

> 通用纪律（每个 phase 都适用）：
> - **暂存只含自己该动的文件**：phase 开工前把绝对路径逐行写进
>   `works/data/khy/T4-transient/model-registry-phases/phase-<N>.touched.txt`（B8 合规，
>   不进仓库根），它同时是三样东西的唯一输入——本 phase 暂存集、守卫显式传参、向用户举证的比对面。
> - **全程禁止 `git add -A` / `git add .` / `git commit -a`**；只允许按清单逐条
>   `git add -- <path>`（授权见裁决 1）。
> - 每 phase 提交前跑两份 `git status --porcelain`：`-- <清单内路径>` 必须等于清单
>   （多出即混入他人改动，少出即漏改）；全树那份只作背景读数记录，不作为比对面。
> - **路径数硬上限 20**（`check-change-safety` `ERROR_CHANGED_FILE_COUNT=20` 是 error 级），
>   尽量 ≤8（同阈值 WARN）。
> - 新源文件一律 <800 行（CI `--changed` 红线）、<2500 行（R2 红线）。

| # | 标题 | 路径数 | verify 要点 | rollback |
|---|---|---|---|---|
| 0 | 新真源登记（零业务行为改动，全可逆） | **4** | `backupAssetPlan` 既有测试（含新增的 `model-registry` 两条断言）；`check-repo-layout --json` 记录 entry-buffer / domain-direction / dangling-task | 删 4 处登记项 |
| 1 | `flagRegistry` 拆字面量 + 四个新门登记（**R2b 还债 phase**） | 6 | `archDebtScan.js` 默认模式输出里 `flagRegistry/index.js 增长 N 行`那一行**必须消失**（今天 4042→4376 +334）；拆完 ~400 行远低于基线；补裁决 3.1-4 的 banner 验证 | `git checkout` 两文件 |
| 2a | `modelRegistry` schema + migration + 8 表 repository（IO 层） | 14 | 7 个新测试；T4 数据家手工 migrate，`PRAGMA quick_check` + `.tables` 证实 8 表建成且 ordinal 按播种原序；T4 求值器 before=null 自卡 | 删整个新目录（零消费方） |
| 2b | resolver + D3 钩子 + 边界守卫 + bundled snapshot | 10 | 全部新测试；`check-model-registry-boundary` `--changed` 与全量各跑一次；T4 求值器 caps 自卡（含 `modelRegistryHooks.js`） | 同上 |
| 3a | `discoverySource` 标签一致性前置（**必须排在一切行搬迁之前**） | 3 | `modelListTruth` 测试；`check-model-hardcoding --changed`（预期 0）+ 全 backend 扫（预期 28 条/12 文件，作后续对照基线） | `git checkout`；**这是行为变更**，若裁决 7 被翻则本 phase 整体作废 |
| 3b | 默认绑定 + 别名族 + 适配器目录族同批（**单一真源 phase，全计划最危险**） | 11 | 5 个适配器既有稳定性测试 + adapterSeed 新测试；播种后逐通道 dump 模型列表与搬迁前 JSON 快照逐条比对（id/name/tier/credit/region） | 按适配器逐个 `git checkout` + `KHY_MODEL_REGISTRY=0` |
| 4 | 窗口/能力/退役表 + D3 消费改向（经钩子）+ D2 站点注入 + 剩余标量预设 | 13 | `modelContextWindows` / `modelEscalationPolicy` / ccSwitch 既有测试；窗口解析逐模型 id 比对（exact 命中、prefix 最长匹配、都缺回落 snapshot） | 逐文件 `git checkout` + kill-switch |
| 5 | `MODEL_MEMORY_GIB` 外置 | 4 | `ollamaAdapter` 既有测试 + resourceBudget 新测试；不同 cwd 启动读到同一份表（B8 反证）；env 内联覆盖生效 | `git checkout` |
| 6 | `prompts.js` 降债：29 条 D3→D1 懒 require 改 bind 钩子 | 2 | `promptOnDemandSections` / `promptLearningRules` / `gatewayD*` 相关测试 | `git checkout` |
| 7 | 模型硬编码守卫换名单真源（fail-soft→fail-loud）+ 3 个绝对路径站 | 7 | `check-model-hardcoding --changed`（0）+ 全 backend 扫（≤28 条/12 文件）；`check-model-hardcoding.test.js` 与 `selfRepair` 测试 | `git checkout` |
| 8 | env 种子跨语言同批（JS ↔ python substrate） | 5 | init.js 既有 node 测试；**python 侧无机器绿灯**（见 3.1-5）；两侧 env key 对账表人工过目；全新数据家开箱初始化比对 | 逐文件 `git checkout` |
| 9a | `constants/models.js` 站点批 1（适配器族 9 站） | 9 | `gatewayAdapters.stability` + 各适配器测试；T4 求值器逐文件 before→after，HARD 指标一个都不许 +1 | 逐文件 `git checkout` |
| 9b | 站点批 2（services + routes 9 站） | 9 | 各文件既有测试；T4 求值器（`aiManagementServer` maxFuncLines 385、`multiFreeService` 2178 是各自上限） | 同上 |
| 9c | 站点批 3（cli/tools/绝对路径/5 个测试）+ 删文件 | 15 | 5 个测试文件改后全绿（`MODEL_IDS` 两种走向各有一套预期）；全仓 grep `require.*constants/models` 必须只剩注释与文档 | `git checkout` + 恢复文件 |
| 10 | 验收与 kill-switch 演练（**不用 `khy doctor`**） | 3 | ① `khy backup status` 待热备清单出现 `model-registry.db`；② 手工 `PRAGMA quick_check` 证明进了 `_discoverDatabases`；③ `KHY_MODEL_REGISTRY=0` 全通道演练，所有消费方回落改前常量路径 | 无需（无生产行为变更） |

**为什么这个顺序**：Phase 0 先让新库成为「被观测的真源」再写库；Phase 1 主动还
`flagRegistry` 的 R2b 债（唯一能靠拆字面量一步落到基线以下的文件）；Phase 2 建骨架时
**零消费方**，可整目录删除；Phase 3a 的标签一致性必须**先于**一切行搬迁，否则补标会
在搬迁后造成「库里一份、代码另两份」；Phase 3b 把双真源风险最高的三族（默认绑定/别名/
适配器目录）压在同一 phase；Phase 4 先迁 blast radius 最小的窗口表验证整条链；
Phase 6 用 prompts.js 的删边同时喂饱两个棘轮；Phase 7 必须**先于** Phase 9 删
`models.js`——顺序颠倒就是给守卫拆闸（删了文件而 `loadWatchedNames` 读不到，
`check-model-hardcoding.js` 会继续 exit 0 只是监视名单为空）。

---

## 五、门禁过法（三层，缺一层就是自欺）

1. **R4（唯一可机械执行的一层）**：逐 phase 对「基线内巨石」做 loc 封顶断言——
   该 phase 结束时 `finalLoc <= baselineLoc`。**「不加剧」在代码里不存在**：
   `scanGodGrowth:322` 是 `g.loc > baselineLoc` 即违规，无容差。本计划要动的 6 个文件里
   5 个已在 R2b 红名单上，且都不是本计划造成的债，所以每 phase 的过法是「先把存量债
   还到基线以下，再谈新增」。还债预算：`flagRegistry −334`（Phase 1）、
   `multiFreeService −466`、`claudeAdapter −176`、`prompts −103`（Phase 6）、
   `aiGateway −57`、`traeAdapter −14`、`codexAdapter −4`。
2. **全仓退码不可能靠本计划变绿**：今天 34 项没有一项落在本计划改动面上。方案显式声明
   **不承诺 `archDebtScan` 退 0**；出口见裁决 2（单独提交跑 `--update-baseline`）。
3. **新模块形状**：`src/services/modelRegistry/` 只 require node 内置模块 +
   better-sqlite3 + `utils/dataHome`（`dataHome.js:34-36` 只 require fs/os/path，
   **不在 214 成员巨型 SCC 内**），让消费方单向依赖它——它进不了 SCC，214 这个数字
   不会因本计划再涨。

**明令禁用**：
- 不得用 `npm run arch:god` 作为任何 phase 的验收命令（恒 0）。
- 不得引用本地方 `archDebtScan.js --changed` 的输出作为绿灯或红灯依据
  （CI 里无嵌套仓、行为不同；本地方自删除嵌套仓后 `undetermined` 已修复，
  但它仍不跑 R2b，且扫描面随 `git diff` 变）。
- L1 棘轮对**未提交的新文件是零约束**（untracked 不进 `listChangedFiles` 清单，
  `--json` 的 `results` 里连记录都没有）。caps 由 T4-transient 求值器调
  `check-file-ratchet.js:422-434` 已导出的 `computeMetrics`/`evaluateFile`/`DEFAULT_CONFIG`
  显式路径补上，验收记录注明「手工等价物」。若按裁决 1 授权每 phase 一次 commit，
  新文件才以 status 'A' 进扫描面被 caps 机器强制。
- 不得用 `khy doctor` 当数据库验收：它的数据库项（`cli/handlers/init.js:1552-1586`）
  只看 `.env DB_TYPE` 和 4 个写死的 khy-quant.db 路径，**从不消费 `dbHealthService`**。

---

## 六、登记清单（新库要登记才能成为真源）

漏任一项的后果都不是「少一行文档」，而是新真源库不被观测/不备热/验收假绿：

1. `src/utils/dataHome.js:47-133` `DATA_PATHS` 加 `'model-registry.db': 'T0-authoritative/state/model-registry.db'`
2. `docs/10_规范/registry/DATA-LOCATIONS.json:152-234` `seedEntries` 加条目（逐字抄 `taskboard-db:163-175`：`home:'khy'`、`tier:'T0-authoritative'`、`domain:'state'`、`regenerable:false`、`backup:'home-user'`、`delete:'never'`），version 升档并在 `$comment` 写明理由
3. `src/services/domain/backup/backup/backupAssetPlan.js:58-69` `SQLITE_ASSETS` 加第三项（`rel` 必须用 `path.join`，与 `:60` 同形）；**同批改 `backupAssetPlan.test.js:39-41` 的 `length===2` 与 `[0]`/`[1]` 精确值断言**，否则套件当场红
4. `src/services/dbHealthService.js:217-227` `_discoverDatabases` 的 push 区加第三条（位置在 `taskboard.db` 之后、catch 之前）；catch fallback 分支 `:246-255` 同步加同名第三项
   ——**⚠ 实施期已改判：此项移到 Phase 2a，不在 Phase 0 做。** 理由见 §7.1。
5. `src/utils/flagRegistry/index.js` FLAGS 登记 `KHY_MODEL_REGISTRY`（`default-on`）+ 裁决 8 的三个既有门
6. `src/services/gateway/modelListTruth.js:64` `UNTRUSTED_SOURCES` 补 `'baseline'`/`'injected'`，并加守卫测试断言 src/ 下所有 `discoverySource` 字面量都是 `UNTRUSTED_SOURCES ∪ AUTHORITATIVE_SOURCES` 成员（含 `commandCodeAdapter.js:195` 的 `'commandcode-config'`）
7. `src/services/modelRegistry/` **不新建** `khy.module.json`（被 `src/services/khy.module.json` 覆盖）；13 个新源文件必须同批带 13 份同名同目录 `*.test.js`（entry-buffer 基线 2444、余量 26；不带则腰斩，带了净 0）
8. `core/scripts/ci/check-model-registry-boundary.js` 新建并接进 `package.json` 的 check 族；**明确标注它不在 `pr-gate.yml`**，只在本地与人工评审生效
9. 绝对路径 require 三站显式登记（相对路径重构抓不到）：`core/runtime/node/ai-backend/src/constants/models.js:24`、`core/delivery/channel/khyquant/constants/models.js:14`、`src/services/selfEditAdvisoryService.js:235`
10. 本文登记进 `00_INDEX_DESIGN-ARCH-总目录.md`

---

## 七、已知残余风险（实施时要盯着）

### 7.1 Phase 0 实施期改判：`dbHealthService` 登记移到 Phase 2a

实测（`archDebtScan.js --changed --json`，删掉嵌套空 git 仓后本机读数已可信）：
把 `_discoverDatabases` 加一条会让 `src/services/dbHealthService.js`（**1685 行**）进入
`--changed` 扫描面并撞 `CHANGED_FILE_LOC_MAX=800` 红线，**新增 1 个 error**
（stash 对照：改前 17 error / 改后 19 error，多出的正是它与 `dataHome.js`；
而 `dataHome.js` 那条改前就已红——工作树里它带着漂移在 diff 里，不是本次造成的）。

而这条登记在库建起来前**零可观测效果**：`_discoverDatabases` 末尾是
`.filter(db => fs.existsSync(db.path))`，库不存在就被过滤掉。⇒ 与二次验证把
Phase 0 的 ④⑤ 后移是同一個道理：**不要为了「先登记」而提前付门禁代价**。
Phase 2a 建库时同批加，那时它才真正让 `khy doctor` 看见新库。

### 7.2 存量 bug（本次不修，单独报用户）：`taskboard.db` 的热备从来没覆盖到

`SQLITE_ASSETS` 的 `rel: 'taskboard.db'` 经 `path.join(h.dir, rel)` 解析到
`<dataHome>/taskboard.db`，而库实际在 `<dataHome>/T0-authoritative/state/taskboard.db`
（`DATA_PATHS` 登记在 T0 档，实测两者都存在且只有 T0 档那个有内容）。
⇒ `khy backup status` 大概永远列不出它，热备也一直没带上这个权威库。
修法是一行（`rel` 改成 T 档全路径）+ 测试断言同步改，但**它会改变备份行为**，
不在本计划范围内，已单独报用户裁决。

### 7.3 其它残余风险

- **手机端没有 DB**（已知不对称）。mobile 侧 `zen_models_test.dart` 的判据是纯函数，
  不受影响；但「模型列表落库」在 mobile 侧不成立，须写进发布说明。
- **脏树归因靠 touched-files 清单而非 `git diff`**。713 modified + 136 untracked 的
  全树脏态下，`git diff` 答不出「哪些是我的」。
- **字节等价测试必须先归一化 CRLF+BOM**：本仓工作树是 CRLF+BOM 而 HEAD 是 LF，
  不归一化会假红。
- **部分恢复慢退**：`zenModelStability` 的判级里，29 次失败 + 1 次成功 ⇒ failRate 0.967
  又回 `flappy`，要多几次成功才洗干净。这是本次迁移**不迁**观测账本的代价之一，
  记在此处备查。
- **Phase 3b 四颗雷同批**：双真源风险、补标已改变真值律、DB 合并开关、kill-switch
  尚未演练。该 phase 的 rollback 必须是「按适配器逐个 `git checkout`」而非整批回退。
