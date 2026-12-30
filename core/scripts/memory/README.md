# 记忆系统管理脚本

本目录包含 khy-os 记忆系统的管理脚本，用于清空、恢复和维护记忆数据。

## 脚本列表

### 1. clear-memory.js - 记忆清空脚本

清空记忆系统。**注意：并非所有操作都可恢复**——`--apply` 下「重置 MEMORY.md」是无条件覆写，
不归档、不备份（见下方高危警告）。除那一项外，删除操作都是归档而非硬删除。

**用法:**

```bash
# 预览模式（dry-run）- 查看将要执行的操作
node core/scripts/memory/clear-memory.js

# 执行清空
node core/scripts/memory/clear-memory.js --apply

# 只清理 P0 优先级（核心记忆文件）
node core/scripts/memory/clear-memory.js --level=p0

# 只清理 P1 优先级（学习缓存和训练数据）
node core/scripts/memory/clear-memory.js --level=p1

# 只清理 P2 优先级（会话数据）
node core/scripts/memory/clear-memory.js --level=p2
```

**清理优先级:**

> 路径口径（2026-11-27 实测）：本 README 早先写的「仓根 `.khy` 下的 `memory/`」一类路径**不存在**
> （仓根 `.khy` 实测不存在，CLAUDE.md §二 B8 禁造 root-shadow-dir）。脚本一律经
> `core/runtime/node/backend/src/utils/dataHome.js` 的 `resolveDataPath` / `getDataDir` 解析，
> 下表路径均相对**项目数据家** `works/data/khy`（仓根有 `.portable` 标记，
> 故 `getDataHome()` 即项目数据家）。

- **P0**: 核心记忆文件（`T1-domains/memory/memory/*.md` 及 `user/` `feedback/` `project/` `reference/` 四类子目录）、成长数据（`T1-domains/_unsorted/growth/*.json`）
- **P1**: 学习缓存（`T1-domains/tools/skills/learn-*.md`）、训练数据（`T1-domains/ai/training/*.jsonl`）
- **P2**: 会话数据（`T1-domains/sessions/sessions/`）、用户画像（`profile.json`，数据家根）

**安全特性:**

- 默认为预览模式，不执行实际操作
- 除「重置 MEMORY.md」外，删除操作都是归档而非硬删除

> **`--apply` 会把 MEMORY.md 一键清空（高危，2026-11-27 实测）**
> `archiveMemoryFiles()` 的扁平过滤（`clear-memory.js:77-78`）只数记忆根目录下**非 `MEMORY.md`** 的
> `.md`；当前布局下记忆本体全在四类子目录里，故该过滤命中 **0 个文件**，`:80-82` 打印
> 「没有需要归档的记忆文件」后早退。但 `clearMemory()` 的 P0 段（`:339-343`）在早退之后**照样**调用
> `resetMemoryIndex(dryRun)` 与 `resetGrowthData(dryRun)`——`resetMemoryIndex` 在 `--apply` 下
> （`:109-133`）**无条件**把 `MEMORY.md` 覆写成「暂无记忆」模板。
> 结果：一边报「没有需要归档的记忆文件」，一边把 L0 索引清空。索引是确定性可重建的派生层
> （L0），记忆本体（L1）不受影响，但**不要**用 `--apply` 清空记忆。
> 逐条归档请用 `khy memory forget <name>`（走 distiller 的 manifest，与
> `khy memory distill restore` 同一套，可恢复）。`khy memory layers` 也会打同一条警告。

### 2. restore-memory.js - 记忆恢复脚本

从归档中恢复记忆文件。

**用法:**

```bash
# 列出所有可恢复的记忆
node core/scripts/memory/restore-memory.js

# 恢复指定文件
node core/scripts/memory/restore-memory.js --file <filename>

# 恢复所有归档记忆
node core/scripts/memory/restore-memory.js --all

# 恢复指定类型的记忆
node core/scripts/memory/restore-memory.js --type feedback
```

**恢复来源（项目数据家相对路径）:**

- 核心记忆归档: `T1-domains/memory/memory/.archive/`
- 学习缓存归档: `T1-domains/tools/skills/.archive/`
- 会话数据归档: `T1-domains/sessions/sessions/.archive/`

> **恢复命令口径已修正（2026-11-27）——上面这些 `restore-memory.js` 子命令当前不可用，见 Q10**
>
> 早先本 README 教人用 `node core/scripts/memory/restore-memory.js --file <filename>` 恢复记忆，
> 这条路当前走不通，原因有三（脚本本体不修，只改文档口径）：
>
> 1. **require 期就建目录**：`restore-memory.js:23-28` 在模块加载时调 `getDataDir('memory')` /
>    `getDataDir('skills')` / `getDataDir('sessions')`，`getDataDir` 自带 `_ensureDir`，
>    于是**光 `--help` 或列个清单都会在数据家里造目录**（`getDataHome()` 的每个分支也都在
>    返回前建目录）。探测型命令不该有建目录副作用。
> 2. **恢复到扁平根**：`restoreFile()` 的落点是 `MEMORY_DIR`（记忆根），而当前布局下记忆本体住在
>    `user/` `feedback/` `project/` `reference/` 四类子目录。恢复出去的文件落在扁平根，
>    与 `memdir` 的读侧（BP2 起记忆根 + 四类子目录各一层）不同一套。
> 3. **与 `khy memory forget` 不是同一套 manifest**：`khy memory forget` 走
>    `distiller.applyPlan()` 写 `.archive/manifest.json`，恢复也走 `distiller.listArchived()`；
>    而 `restore-memory.js` 直接 `readdirSync(.archive/)`，**不读 manifest**。schema 的 L4 行已登记：
>    `.archive` 下现存 8 个文件 = 4 条旧 `.archived-<ISO>` 后缀归档（无 `manifest.json`）+ 4 个 `.html`
>    孪生产物；2026-11-27 起 `listArchived()` 已把它们 surfaced 为 `legacy-archive`（来源不可考、暂不可
>    restore），**不再零感知**——但两套恢复路径对同一批归档给出的答案仍然不同（manifest 路径看不见它们，
>    `readdirSync` 路径看得见），这正是不要混用两条路径的原因。
>
> **请改用（与 `khy memory forget` 同源同套）：**
>
> ```bash
> # 看有哪些可恢复（走 distiller 的 manifest）
> khy memory layers          # 同时打唯一权威层级图 + L4 归档层实测条数
>
> # 逐条恢复
> khy memory distill restore [filename]
> ```

## npm 脚本命令

在项目根目录可以使用以下 npm 脚本（前提是 `npm` 在 PATH 里；本机实测在
`D:\Portable\2-tools\agent\nodejs-runtime\npm.ps1`，`npm run` 退出码 0。见 Q8）：

```bash
# 记忆清空（预览）
npm run memory:clear

# 记忆清空（执行）
npm run memory:clear:apply

# 只清理 P0 优先级
npm run memory:clear:p0

# 只清理 P1 优先级
npm run memory:clear:p1

# 只清理 P2 优先级
npm run memory:clear:p2

# 列出可恢复的记忆
npm run memory:restore

# 恢复所有归档记忆
npm run memory:restore:all

# 恢复指定文件
npm run memory:restore:file <filename>

# 恢复指定类型的记忆
npm run memory:restore:type <type>
```

## 记忆系统架构

### 存储位置

> **本节是唯一权威层级表的投影，与 `docs/10_规范/registry/MEMORY-RECORD-SCHEMA.json` 的
> `memoryLayers` 同源同内容**（内容真源：`core/works/design/memory-scheme/记忆方案-一表一入口-2026-11-26.md` §3）。
> 所有「位置」列都是**项目数据家** `works/data/khy` 之下的相对路径；`where` 列只放路径，
> 散文与 `file:line` 代码引用放在其余列。改层级语义请改 schema 工件，不要改本表。
>
> 校验命令（每批必跑，必须 0 error）：
>
> ```bash
> node core/scripts/ci/check-memory-schema.js
> ```
>
> 运行时看实测版（带条数/字节数）：`khy memory layers`。

| 层级 | 这里住什么 | 位置（数据家相对路径） | 谁读 | 谁写 | 保留 | 人可改 |
|------|-----------|----------------------|------|------|------|--------|
| **L0 索引层** | `MEMORY.md`：人类可读索引，每条一行（标题 + 相对路径 + 一句话）。只放指针，不放事实本体 | `T1-domains/memory/memory/MEMORY.md` | 人；`memdir.loadMemoryPrompt()` 每轮注入给模型（`prompts.js` getMemorySection） | `memdir.updateMemoryIndex`（过 `memdir._safeWriteFileSync` 单点）；`distiller`；`khy memory layers --rebuild-index`；`autoDream` 自 BP8 起只准追加 dream 摘要段，禁整篇覆写 | 永久，随库共存；确定性可重建的派生索引 | 否（禁手改）。改 L1 本体后须跑 `khy memory layers --rebuild-index` 重建，否则模型侧 memory 段缓存（MEMORY.md 的 mtime:size）在进程重启前仍是旧索引 |
| **L1 持久记忆层** | 四类 frontmatter `.md`：user / feedback / project / reference，必带 name/description/type（+tier/updated）。事实本体只住这里；同根下扁平 `.md` 为存量布局，不搬移 | `T1-domains/memory/memory/{user,feedback,project,reference}/*.md`; `T1-domains/memory/memory/*.md` | `memoryEngine` 召回四层；人 | `memdir.saveMemory`（过 `_safeWriteFileSync` → `memoryWriteSafety.planWrite`）；`memoryEngine.addStructuredMemory`；`memoryKairos` LLM 整理 | permanent=永久；cross_session=30 天半衰后降权（`scoring.js` BASE_HALFLIFE_DAYS_DEFAULT=30）；short_term 不落此层 | 是（唯一允许人手改的记忆文件）。改内容不改索引 |
| **L2 短期会话层** | 进程内单例数组：本次会话的临时事实与话题切换上下文。明确登记「无文件」，防止人去找一个不存在的路径（`services/domain/memory/memoryEngine/sessionMemory.js` 的 `_store`） | 无文件 | 同进程召回层 | 同进程 `addStructuredMemory`（tier=short_term 路由） | 进程退出即焚，零保留 | 否（无文件可改） |
| **L3 冷卸载层** | 认知快照 offload：`offload/<taskId>/<key>.<sha>.json`，L1 装不下的冷数据 | `T1-domains/memory/cognitive_snapshots/offload/` | `offloadStore` 按 key 取回 | `cognitiveSnapshot/offloadStore.js` | 任务结束 + 保留期后可清，不影响 L1 任何事实 | 否 |
| **L4 归档层** | `.archive/` + `manifest.json`：遗忘集，可恢复，「忘记=归档」的物理落点。现存 8 个文件 = 4 条旧 `.archived-<ISO>` 归档（无 `manifest.json`）+ 4 个 `.html` 孪生；2026-11-27 起 `listArchived()` 只读枚举把它们 surfaced 为 `legacy-archive`（暂不可 restore）；不外迁不删除，其中 feedback 历史记忆属软著证据链 | `T1-domains/memory/memory/.archive/` | `distiller.listArchived()`；`core/scripts/memory/restore-memory.js` | `distiller.applyPlan`（manifest 写）；`khy memory forget` 复用同一 manifest 格式 | 超保留期才真删 | 否 |
| **L5 派生层** | `logs/<YYYY>/<MM>/<date>.md` 每日回合日志、`.distill.json` 蒸馏状态、`.vectors.json` 向量侧车。全是缓存/状态，不是记忆；logs 下的 `.html` 孪生同属本层历史残留，作者未定、归属待裁决前视同禁地不得清理 | `T1-domains/memory/memory/logs/<YYYY>/<MM>/<date>.md`; `T1-domains/memory/memory/.distill.json`; `T1-domains/memory/memory/.vectors.json` | 各自引擎；人只读 | `memoryKairos`（logs）；`distiller`（.distill.json，BP7 起仅 apply 或 report 推进）；`vectorStore`（.vectors.json） | 可重建，删了不丢任何 L1 事实 | 否（人只读排查） |
| **L6 每项目层** | 某 cwd 的会话痕迹与 `PROGRESS.md` 跨会话检查点。默认按现状冻结 + 登记为已知断链：读写实际落在 root 树 `projects/<sha256(cwd)[:16]>/memory/`（2026-11-26 实测 60 目录 / 50 `MEMORY.md` / 0 `PROGRESS.md`），而 `projectMemoryService` 写 `T1-domains/agents/projects/<hash>/memory/`（同日实测 317 目录 / 218 `MEMORY.md` / 2 `PROGRESS.md`） | `projects/<sha256(cwd)[:16]>/memory/`; `T1-domains/agents/projects/<hash>/memory/` | `progressLog` 开场召回；人 | `projectMemoryService`；`progressLog.appendProgress`；`prompts.js` 开场召回打同一棵 root 树 | 项目结束归档。注意 cwd 路径分隔符形态不同会落到不同 hash（实测正/反斜杠两个哈希） | 否 |
| **N 非层（禁地）** | 五个「看起来像记忆层但其实不是」的位置：① `memory/` 孤儿（实测仅 `.distill.json` 及其 BP1 前备份，0 个 `.md`）② `projects/<hash>/memory` 越级树（旧格式种子，0 个 `PROGRESS.md`）③ `sessions.db` 0 字节死桩 ④ 仓根 `.khy` 之下的 `memory/`，只存在于文档，CLAUDE.md §二 B8 禁造 ⑤ `.html` 孪生产物，归属待裁决，裁决前视同禁地、不得清理 | `memory/`; `projects/<sha256(cwd)[:16]>/memory/`; `sessions.db`; 仓根 `.khy` 下的 `memory/`; `T1-domains/memory/memory/**/*.html` | 无人（除排查） | `paths.js` 便携特判删除后应无人 | 本表宣判后一次性清空/冻结，不再写入 | 否 |

**本表不收录的东西（早先版本误列，已删）**：仓根 `.khy` 下的 `growth/` / `skills/` /
`training/` / `sessions.db` 全部不存在——它们是文档口径，实测落点见上一节
「清理优先级」的路径表。`sessions.db` 在数据家根是 **0 字节死桩**（N 行第 ③ 项），
真正的会话库是 `T2-regenerable/sessions.db`（2026-11-27 实测 10,174,464 B）。
早先版本还列过一条「侧记忆系统 `.khyos/`」：仓根 `.khyos` 实测不存在，数据家下的
`works/data/khy/khyos` 是个 **0 条目的空目录**（2026-11-19 用户裁决仓库不再使用
junction/symlink 后留下的历史残留，`dataHome.js` 同处注释已登记），不是记忆层。

**一处排印约定（不是漏写）**：N 行第 ④ 项在 schema 工件
`docs/10_规范/registry/MEMORY-RECORD-SCHEMA.json` 里是把「仓根 `.khy`」与「memory」用斜杠
连起来写的；本 README 按批次验收要求（全文不得出现该连写形态）拆成两段书写，语义与工件完全一致。

**一处已知不同步（登记在案，不是本 README 的错）**：schema 的 L0/L1 行写的
`khy memory layers --rebuild-index`，在当前代码里**没有实现**（`core/runtime/node/backend/src`
全目录 grep `rebuild-index` / `rebuildIndex` = 0 命中；`khy memory layers` 本体见
`src/cli/routerDispatchTail.js:511`，只打层级图，不接受该旗标）。索引重建当前只能经
`memdir.updateMemoryIndex()` / `distiller` 的写入路径自然发生。以 schema 工件为准，
修不修归命令面批次裁决。

### 记忆分类

| 类型 | 说明 | 默认保留层级 | 保鲜天数 |
|------|------|-------------|---------|
| `user` | 用户身份、核心偏好 | permanent | 3650 |
| `feedback` | 反馈偏好、交互风格 | cross_session | 540 |
| `reference` | 外部资源、参考资料 | cross_session | 365 |
| `project` | 项目背景、上下文 | cross_session | 180 |

### 生命周期状态机

```
active → recent → archived → dream → compressed → pruned
                                                    ↓
                                              可恢复到 active
```

## 故障排除

### 常见问题

**Q1: 误删了记忆怎么办？**
A: 用与 `khy memory forget` 同一套 manifest 的恢复命令，**不要**用
`node core/scripts/memory/restore-memory.js`（见 Q10）：
```bash
# 看归档层现状（L4 实测条数字节数）
khy memory layers

# 逐条恢复
khy memory distill restore [filename]
```

**Q2: 如何只清空特定类型的记忆？**
A: `clear-memory.js` **没有 `--type` 参数**，只认 `--apply` 与 `--level=<p0|p1|p2>`
（`clear-memory.js:374-376`）。早先本 README 写的
`npm run memory:clear:apply --type feedback` 里的 `--type feedback` 会被**静默忽略**，
实际清的是全部级别——这就是为什么不要用这个脚本。按类型逐条归档请用：
```bash
# 列 L1 全部记忆（名称 + 相对路径 + 一句话）
khy memory list

# 逐条归档（feedback 类需 --yes；归档可恢复）
khy memory forget <name> --yes
```

**Q3: 清空后如何验证系统正常？**
A: 运行健康检查：
```bash
# 唯一权威层级图 + 各层实测条数/字节数
khy memory layers

# 索引与磁盘可召回条数对拍
node core/scripts/ci/check-memory-schema.js
```

**Q4: 如何备份记忆？**
A: 记忆本体在项目数据家 `works/data/khy/T1-domains/memory/memory/`，直接整目录备份即可
（四类子目录 `user/` `feedback/` `project/` `reference/` 是本体，`.archive/` 是归档，
`logs/` 与 `.distill.json` 是可重建派生层）。不要备份仓根 `.khy` 下的 `memory/`——它不存在。

**Q5: 为什么 README 里全是 `.khy/...` 路径，磁盘上却找不到？**
A: 那些是文档口径，不是实测值。仓根 `.khy` 实测不存在（CLAUDE.md §二 B8 禁造
root-shadow-dir），`khy` 的读写一律经 `core/runtime/node/backend/src/utils/dataHome.js` 解析到
项目数据家 `works/data/khy`。真实路径见上一节「存储位置」的八行权威层级表。

**Q6: 记忆住在哪棵树？之前说是两棵？**
A: BP1/BP2 之后是一棵。BP1 删了 `paths.js` 的便携特判，BP2 让读侧也走「记忆根 + 四类子目录
各一层」，读写同指 `T1-domains/memory/memory`。

**Q7: `clear-memory.js` 报「没有需要归档的记忆文件」，是不是就安全？**
A: 不安全。见上一节 clear-memory.js 的高危警告：扁平过滤命中 0 个文件早退，但
`--apply` 下照样把 `MEMORY.md` 覆写成「暂无记忆」模板。

**Q8: `npm run memory:*` 这些脚本还能用吗？**
A: 能用，但前提是 `npm` 在 PATH 里（本机实测在：
`D:\Portable\2-tools\agent\nodejs-runtime\npm.ps1`，`npm run` 退出码 0）。它们只是
`node core/scripts/memory/*.js` 的包装，语义与坑同脚本本体一致。

**Q9: 归档里的 8 个文件，为什么 `khy memory distill restore` 一条都列不出来？**
A: 这 8 个文件 = 4 条旧 `.archived-<ISO>` 后缀归档 + 4 个 `.html` 孪生产物。旧归档没有
`manifest.json`。2026-11-27 起 `distiller.listArchived()` 已把它们 surfaced 为 `legacy-archive`
（`khy memory distill archived` 可见 4 条），但 restore 仍需要 manifest 记录，所以列得出、恢复不了。
不外迁不删除——其中 feedback 历史记忆属软著证据链。

**Q10: `node core/scripts/memory/restore-memory.js --file <filename>` 到底能不能用？**
A: **当前不可用，不要用**。三个原因（require 期建目录 / 恢复到扁平根 / 不读 distiller 的
manifest）见上一节 restore-memory.js 的口径修正。脚本本体不修，恢复请统一走
`khy memory distill restore`。

## 最佳实践

1. **定期维护**: 每月运行一次蒸馏，清理过期记忆
2. **备份优先**: 清空前确保有完整备份
3. **分批清理**: 按优先级分批清理，避免一次性清空所有
4. **验证恢复**: 清空后测试关键功能是否正常
5. **文档记录**: 记录清空原因和恢复方法

## 相关文档

- [记忆系统标准规范](../../docs/10_规范/DESIGN-MEM/[DESIGN-MEM-001]%20记忆系统标准规范.md)
- [记忆记录 schema 与层级表真源](../../docs/10_规范/registry/MEMORY-RECORD-SCHEMA.json) —— 本 README「存储位置」八行表的同源工件
- [记忆方案·一表一入口](../../core/works/design/memory-scheme/记忆方案-一表一入口-2026-11-26.md) —— 层级表的内容真源
- [记忆与维护元数据生命周期规范](../../docs/10_规范/DESIGN-MEM/[DESIGN-MEM-006]%20记忆与维护元数据生命周期规范.md)
- [记忆蒸馏规则](../../core/runtime/node/backend/src/services/domain/memory/memoryEngine/distiller.js)
- [记忆分层模型](../../core/runtime/node/backend/src/services/memoryTier.js)
- [记忆读写单点](../../core/runtime/node/backend/src/memdir/memdir.js) —— L1 的 carrier，`_safeWriteFileSync` 是唯一指定写入缝
- [数据家路径解析器](../../core/runtime/node/backend/src/utils/dataHome.js) —— `resolveDataPath` / `getDataDir`，所有路径口径的真源

## README.html 孪生：当前阻塞，未随本次改动手写

本目录有一份 `README.html` 孪生（页脚自称由 `core/scripts/docs/build_docs_site.js` 从本 `.md` 自动生成）。
本次**只改了 `README.md`，没有改 `README.html`**，因此孪生与正文已不同步。阻塞原因（2026-11-27 实测）：

- 重生命令是仓库既有的 `npm run docs:build`（= `node core/scripts/docs/mermaid-embed/ensure-mermaid.mjs && node core/scripts/docs/build_docs_site.js`）。
- 本机 `npm` **在 PATH 且可用**（`D:\Portable\2-tools\agent\nodejs-runtime\npm.ps1`，`npm run` 退出码 0），
  所以「无 npm 跑不通」不成立；真正的问题是它**不是单文件生成器**：`build_docs_site.js:776`
  的 `walkMarkdown(ROOT, [])` 遍历**整个仓库**的 `.md`，本次实测一把重写了 **610 个已存在的
  `.html`**（`docs/html/**` 423 个 + `core/delivery/**`、`apps/**`、`.github/**` 及
  `third_party/llama.cpp`、`third_party/quickjs` 的文档树），并重写
  `docs/19_资产/site/nav-data.js` / `dead-links.json`。这远超「只改一个文件」的批次范围。
- 且它在**中途就硬失败**，产不出完整站点：
  ```
  [docs-site] 生成失败: Error: UNKNOWN: unknown error, open 'D:\Portable\1-code\Khyaihub\docs\html\07_OPS_运维\OPS-MAN\[OPS-MAN-001] ai-快速通道.html'
      at Object.writeFileSync (node:fs:2483:20)
      at main (D:\Portable\1-code\Khyaihub\scripts\docs\build_docs_site.js:843:8)
  ```
  失败点在 `docs/html/07_OPS_运维/...`；`core/scripts/memory/README.html` 的排序键在**所有**
  `docs/**` 之后，所以本次运行**根本没走到它**（实测其 mtime 仍是改动前的 2026-11-26 20:45:04）。
- 结论：**不许手写 HTML**。`README.html` 交由一个专门的文档批次跑 `npm run docs:build`
  整体重生成；在那之前它以陈旧形态存在，读者应以本 `.md` 为准。

## 环境变量

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `KHY_DISABLE_MEMORY` | off | 全局记忆开关 |
| `KHY_MEMORY_DIR` | - | 自定义记忆目录 |
| `KHY_PROACTIVE_MEMORY` | on | 主动回忆层 |
| `KHY_MEMORY_TIERS` | on | 分层模型 |
| `KHY_MEMORY_TRIGGER` | on | 自动捕获 |
| `KHY_PROACTIVE_CAPTURE` | on | 主动捕获子层 |
| `KHY_MEMORY_STALENESS` | on | 过期判定 |
| `KHY_MEMORY_DISTILL_AUTO` | report | 自动蒸馏模式 |
| `KHY_MEMORY_SESSION_PRIME` | on | 会话启动填充 |
| `KHY_PROJECT_MEMORY` | on | 项目级记忆 |

---

*本脚本由 khy-os 记忆系统设计团队维护*