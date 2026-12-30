# 记忆方案导读（一页纸）

> 落款 2026-11-26。本文是提案的**导读**，全部结论、证据、复现命令在
> **`记忆方案-一表一入口-2026-11-26.md`**（同目录，88,883 字符 / 633 行 / 10 章；2026-11-27 已补「实施后更正」段）。
> 该数字设计稿原文写 87,301，是转述 agent 自报值，实测为 88,883——已按实测更正。
> 本文与那份文档**只读不改码**：本轮没有修改仓库里任何一行代码，没有 commit，没有 push。

## 你要解决的三件事，根因是同一个

| 你的话 | 真相（实测） |
|---|---|
| 不会主动记忆 | **假象。** 捕获侧是活的：`memoryTrigger.classify` 四样本全中，`aiSession.js:425` 经 `addStructuredMemory` 真落盘（799 条 `[Turn]` 日志为证） |
| 记忆层级混乱 | 四套状态轴互不感知：type（四类子目录）/ tier / stage（六段状态机全仓唯一 require 点是 `memoryDreaming.js:20`，只写本机不存在的 `dream-store.json`）/ staleness；再加两个默认 ON 的开关在便携下把统一关系倒过来 |
| 人找不到阅读和修改位置 | 两层：① 读写裂成两棵树；② 权威设计文档教人去一个**不存在的目录**——`docs/` 全树 **100 处** `.khy/memory` 路径（≥13 个文件、两棵并行的 DESIGN-MEM 文档树），而仓根 `.khy`/`.khyos`/`.khy-runtime` 实测都不存在 |

**根因一行**：`runtime/node/backend/src/memdir/paths.js:68-70` 的便携特判让 `getMemoryDir()` 解析到
`works/data/khy/memory/`（实测只有 `.distill.json`，0 个 `.md`），而写入侧走 `getDataDir('memory')` 指向
`T1-domains/memory/memory`（40 个 `.md` / 106,479 字节）。**`SAME=false`。**

连带后果（全部实测）：`listMemories()=0`；`loadMemoryPrompt()` 253 字符含 `currently empty`，模型每轮被告知记忆为空；
`SaveMemory` 连工具面都进不去（atomic 常驻集 46 个工具 0 个 memory 工具，还被 60 行字母序上限裁掉，排序 idx=64）；
`khy memory` 无参数只打印协作指令清单，零 `listMemories`；`getRouterSubCommands()` 129 个键里没有 `memory`，TAB 补不出来。

## 方案「一表一入口」三句话

1. **层级**：不新增第四套模型、不造新树。删掉那一行便携特判让两棵树合一，把**已经存在**的那棵树写成唯一权威层级表（L0–L6 + N 非层禁地）。
2. **主动记忆**：修"写下去读不回来"。顺序铁律 **BP7 → BP1 → BP2 → BP8 → BP4 → 人类入口 → BP5/BP6**；BP7 必须提到 BP1 之前，否则任何一次 dry-run 都会把蒸馏时钟刷成当天，"后移 3 天"当场变 0 天。
3. **人类入口**：一个命令 `khy memory layers`（读/改/删 = `list`/`show`/`path`/`forget`）+ 一类文件——**L1 的四类 frontmatter `.md` 本体是唯一允许人手改的记忆文件**。`MEMORY.md` 降级为**确定性可重建的派生索引、禁手改**（它已被实测是 `autoDream.js:256` 的整篇覆写目标）。

## 唯一权威层级表（缩略；完整七列见文档 §3）

| 层 | 放什么 | 位置（相对 `works/data/khy`） | 人手可改 |
|---|---|---|---|
| L0 索引 | `MEMORY.md`，只放指针不放事实 | `T1-domains/memory/memory/MEMORY.md` | **否（禁手改）**，改完跑 `khy memory layers --rebuild-index` |
| L1 持久记忆 | 四类 frontmatter `.md`：`user`/`feedback`/`project`/`reference` | `T1-domains/memory/memory/{user,feedback,project,reference}/*.md` + 同根扁平 `*.md`（存量，不搬移） | **是（唯一）** |
| L2 短期会话 | 进程内单例数组，**明确登记"无文件"** | 无文件（`sessionMemory.js:25`） | 否 |
| L3 冷卸载 | 认知快照 offload JSON | `T1-domains/memory/cognitive_snapshots/offload/` | 否 |
| L4 归档 | `.archive/` + `manifest.json`，忘记=归档、可恢复 | `T1-domains/memory/memory/.archive/` | 否（feedback 历史记忆属软著证据链，不外迁不删除） |
| L5 派生 | `logs/<YYYY>/<MM>/<date>.md`、`.distill.json`、`.vectors.json`，**是缓存不是记忆** | 同根 | 否（人只读排查） |
| L6 每项目 | `PROGRESS.md` 跨会话检查点 | **默认按现状冻结 + 登记为已知断链**：读写落 root 树（48 目录 / 40 `MEMORY.md` / **0 `PROGRESS.md`**），写入方写 T1 树（317 目录 / 218 `MEMORY.md` / **2**） | 否 |
| N 非层禁地 | ① 孤儿 `memory/`（仅 `.distill.json`）② 越级 `projects/<hash>/memory` ③ `sessions.db`（0 字节死桩）④ 仓根 `.khy/memory/`（只存在于文档）⑤ `.html` 孪生 12 个 / 328 `[Turn]`（归属待裁决，清理前视同禁地） | — | 否 |

## 今天就能跑的第 0 步（纯只读，不改任何东西）

```bash
# 1. 亲眼看到两棵树合一（BP1 已落地，此命令现在是「证明已修」而非「证明有病」）
node -e "const p=require('./runtime/node/backend/src/memdir/paths');const d=require('./runtime/node/backend/src/utils/dataHome');const n=require('path');
const a=p.getMemoryDir(), b=d.getDataDir('memory');
console.log('memdir  =',a);console.log('dataHome=',b);
console.log('SAME',a===b, '| 归一化后', n.normalize(a)===n.normalize(b))"
# 期望：SAME true，两侧同为 works/data/khy/T1-domains/memory/memory
# 注意：直接比字符串可能因尾分隔符（memory vs memory\）得到 false，那是伪影不是裂脑；
#       判裂脑要看归一化后的结果。设计稿原写的「SAME false（memory\ vs T1-domains/memory/memory）」
#       是 BP1 实施前的旧闻，照它跑会误判没修。

# 2. 亲眼看到读侧不再是空的、模型不再被告知空
node -e "const m=require('./runtime/node/backend/src/memdir/memdir');
console.log('listMemories=',m.listMemories().length, JSON.stringify(m.listMemories().map(x=>x.filename)));
const p=m.loadMemoryPrompt();
console.log('promptLen=',p.length,'hasEmpty=',/currently empty/.test(p))"
# 期望：listMemories= 2（含 user/zlibrary-access.md）/ promptLen=407 hasEmpty= false

# 2b. 人类入口（BP1/BP2/命令面 已落地）
node runtime/node/backend/bin/khy.js memory layers          # 七行层级表 + L6 断链 + clear-memory 警告
node runtime/node/backend/bin/khy.js memory list            # L1 全部条目
node runtime/node/backend/bin/khy.js memory path <name>     # 绝对路径（拿去编辑器改）
node runtime/node/backend/bin/khy.js memory show <name>     # 全文
node runtime/node/backend/bin/khy.js memory layers --rebuild-index   # 确定性重建索引（动前自动备份、幂等）

# 3. 建立数据无损对拍基线（任何一步之后只许不变或增加）
Get-ChildItem works/data/khy/T1-domains/memory/memory -Recurse -Filter *.md |
  Measure-Object -Sum Length
# 期望（2026-11-27 实测）：Count 41 / Sum 106889（40 个存量 + 1 个 MEMORY.md.before-rebuild-* 备份）
# .html 13 个 / 90,868 字节；.archive 8 个文件 / 19,355 字节；core/works/record/evidence 62 文件 / 2,374,940 字节
```

## 最卡的四件事，需要你拍板（全文共 19 项，见 §8）

- **Q1 项目记忆两棵树**：root 树 48 目录 / 0 个 `PROGRESS.md`，写入方写 T1 树。48 个旧目录怎么处置（冻结/清空/搬移）必须你定——本方案不自行处置任何既有目录。
- **Q2 `MEMORY.md` 降级**为"禁手改的派生索引"是对原方案的语义反转。若坚持让人手改它，必须同时给 `autoDream.js:256` 加互斥锁，否则人的修改会被 dream consolidation 静默冲掉。
- **Q3 token 代价**：把 `SaveMemory`/`SaveInstruction`/`LocalMemoryRecall` 提进 atomic 常驻集换来"模型看得见写入口"，现记账 42 defs / 17,652 token，增量未测。接受到多少？
- **Q18 `routerDispatchTail.js` 门禁红**：该文件 2120 行 / 244 个 console / 单函数，`check-file-ratchet.js` 对它任何加行必新增一条 error（该守卫当前已因工作树脏报 618 error / exit 1，本就零信号）。接受为已知代价吗？

## 纪律声明（分两段：设计阶段与实施阶段）

**设计阶段（2026-11-26）**：只读，未改一行码、未 commit、未 push；本文与提案均为 untracked 新文件。
提案里每一条代码断言都带 `file:line`，经过两轮对抗式核验（claimsChecked=42 与 88，均 pass-with-fixes）；
9 处需改断言与 15 处门禁风险已逐条应用回文档，修正记录见提案 §9，复测命令与输出见 §10；
未测量的判断一律进提案 §2.3「未测清单」，没有写成结论。

**实施阶段（2026-11-26 深夜 ~ 11-27，已获人授权逐批 commit，不含 push）**：
- 已提交 2 批：`f2465506b`（BP7 + BP2 修复 + schema 工件行号）、`ecb83ecee`（BP1 + BP2）。
- 已实现未提交：BP8、BP4、命令面（`khy memory layers/list/show/path/forget` + 守卫 MEMORY-005 + README 口径）、
  docs 全树路径修正、BP5/6，以及三轮回归修复（含 `permissions` case 被误改的阻断级回归）。
- 分支 `feat/terminal-form-unification` 上**有并发会话的提交**（gateway / desktop 那几条不是本线的），提交前必须核对。
- 提交铁律：显式列路径 → `git add` → 数一遍 `--cached` → 才 commit；**绝不 `git add -A`**；提交信息不带 AI 署名。
- 本文与提案这两个文件本身**仍是 untracked**，从未提交。

---

## 环境注记（2026-11-26 收尾时发现，务必先读）

**本仓工作树里有并发未提交改动，与本文无关但会影响落地。** 近 3 小时被改动的文件里有一批属于**体积治理**那条线
（`src/utils/dataHome.js` +108/-4、`scripts/lib/tierRoots.js`、`scripts/maintenance/migrate-tier-roots.js`、
`scripts/ci/check-litter.js`、`docs/其它设计/[DESIGN-SIZE-002] khy-os 体积治理方案（实测基线版）.md`、
`docs/10_规范/registry/DATA-LOCATIONS.json`）。其中 `dataHome.js` 的改动把 `resolveDataPath` / `getDataDir`
从 `path.join(getDataHome(), ..._applyDataPaths(segments))` 改为 `_resolveUnder(...)`，并新增 **T3/T4 档位根外迁**
（`KHY_ARCHIVE_HOME` / `KHY_TRANSIENT_HOME` → 仓内 `tier-roots.json` 标记文件 → 系统盘指针 → 默认）。

对本文的三点影响：

1. **本文所有实测数字都是在含这批改动的工作树上测的**（`dataHome.js` mtime 16:50，本文首轮复测在其后），
   不是对 HEAD 测的。行号口径 = 工作树 `fs.readFileSync(...).split(/\r?\n/)` 定位。
2. **BP1 与它有交集**：BP1 的修法是让记忆改走 `dataHome.resolveDataPath(MEMORY_DIR_NAME)`，
   而该函数现在经 `_resolveUnder` 解析。落地 BP1 前必须确认 `_resolveUnder` 对 `memory` 段
   **不套用 T3/T4 外迁规则**（按语义它只动 `T3-archives` / `T4-transient`，但这是推断，未实测）。
3. `git status` 现有约 900 个 modified 跟踪文件（含并发会话的改动）。提交时绝不许 `git add -A`；
   本文与提案这两个文件本身是 untracked（`?? core/works/design/memory-scheme/`），从未提交。
4. **本条的两处推断已被实测证实或推翻**：`_resolveUnder` 对 `memory` 段确实不套用 T3/T4 外迁规则
   （实测 `resolveDataPath('memory')` = `T1-domains/memory/memory`，而 `T3-archives`/`T4-transient`
   已改指仓外）——BP1 因此安全落地。
