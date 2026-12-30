# Khy-OS 架构债整改（改架构层前激活）

本 skill 是一套**已实测的整改提示词**。激活它不是让你"再加个守卫"，而是让你
**按顺序把已经量化的架构债还掉**。

**完整任务卡**：`docs/17_AI协作预设包/给AI看/整改任务卡-架构债.md`（14 张卡，
9 张架构 + 5 张体积 V 档，带精确文件:行号、验收数字、红线）。
**治理提示词**：`docs/17_AI协作预设包/给AI看/整改治理提示词.md`（派活 / 验收 / 降级 /
基线防篡改巡检 / 整改台账，5 张 G 卡）。
本文件是**速查与纪律**，卡在那个文件里。

> ⚠ **卡里的坐标会被实测校正**。2026-11-25 有一轮实测校正推翻了原卡 7 处数字
> （巨型环 210→213/214、flag 覆盖 1.8%→实登 547+、services/backend 29 处→2,587 处…）。
> **派活前先读卡开头的「实测校正」节**，别照着过期数字干活。

---

## 先认清你在还什么债（实测基线，2026-11-26）

| 维度 | 实测值 | 判词 |
|---|---|---|
| 治理代码 : 产品代码 | core/scripts/ 94,250 行 + docs md 191,503 行 vs backend 生产 855,937 行 | **1 : 3** |
| CI 守卫脚本 | `core/scripts/ci/` 123 个 / 37,353 行；根 `check:*` 159 个 | 治理在替产品上班 |
| 上帝文件 | **31 个** > 2500 行；`replSession.js` 14,606 行 | R4 红线在涨高 |
| 分层纯度 | **202 处** D3→D1 逆向依赖（`constants/` 反向 require 运行时） | 契约只活在 JSON 里 |
| 巨型环 | require 图最大强连通分量 **213 节点**（执行 P0-A 后；原为 214） | 「单边杠杆砍 90 节点」叙事**已被实测否掉**（只 −1） |
| 旗舰产品面 | `isCcPreview()` 恒 `true`；助手回复是 `收到: <文本>` 回声桩 | 216 文件 / 54,431 行养一个 echo |
| **交付体积** | 桌面端 node_modules **644.8 MB / 18,521 文件**；electron 基座 **321.5 MB**（electron.exe 单文件 **234.8 MB**）；monaco **94.2 MB** | **五个交付渠道，零个体积预算** |
| 体积守卫覆盖 | `check-repo-size` 管 git 跟踪源码 411.8 MB + bundle 75.1 MB | **它测 repo，不测 release** |

**两句话**：
治理纪律接近满级，旗舰产品面是回声桩，真实分层是 213 节点的毛线球；
而你有一个专职管体积的守卫，**它管的是仓库里的美术资源，不是用户下载的安装包**。

---

## 六条整改纪律（R-A1 ~ R-A6）

- **R-A1 顺序不可换**：P0-A（拆巨型环接缝）是所有卡的地基。
  那条 `services/healEscalationService.js:487 → ../cli/handlers/publish` 的反向
  require 不拆开，后面每张卡都在同一个环里打转。

- **R-A2 基线棘轮是资产，不是障碍**：`arch-debt-baseline.json` /
  `repo-size-baseline.json` / `STRUCTURE-LOCK.json` 都是**只许降不许升**。
  **绝不用 `--update-baseline` 把新增违规降级成基线内**——那等于给体检报告造假。
  绝不用 `git --no-verify` 跳过守卫。

- **R-A3 搬运不是重写**：拆环、拆巨石一律**只搬移、不改逻辑、不改文案、
  不改门控默认值**。搬完的函数体必须与搬前逐字节等价（除 require 路径）。
  原文件用**同名 re-export** 保对外契约不变。

- **R-A4 改善必须有数字**：每张卡收尾要给**改动前后的实测对比**
  （SCC 节点数 / 行数 / 守卫计数 / 体积）。"应该好了"不算数。

- **R-A5 对外可见的判断归人**：CC 模式的产品定性、flag 的批量废弃、
  第三方代码（`core/entries/apk-unpack/`、`core/entries/research/`）的去留、
  基线阈值调整——**都要人点头**。AI 只出决策材料。

- **R-A6 诚实收尾**：没跑过的检查不要说成跑过；跳过的要说清为什么跳过；
  发现卡里的坐标与实际不符，**以实际为准并指出偏差**——提示词会过期，事实不会。

---

## 派发顺序（照抄，不要并行派超过 3 张）

```
P0-A 拆巨型环接缝（最高 ROI，半天）
  → P0-B 分支收口（3 道门当前是红的）
  → P0-C CC 模式定案（人拍板，AI 出材料）
  → P1-C 文档真源化（依赖 P0-C 的结论）
  → P1-A flag 盘点 → P2-A flag 分批退役
  → P1-B 守卫瘦身（放在新增守卫之后）
  → P1-D 仓库清仓（放最后，会大改目录结构）
  → P2-B/C/D 结构性收尾
```

**为什么不能并行**：这些卡会互相改同一片文件（gateway / publish / restore /
docs 索引），并行派必然冲突。

---

## 动手前的只读体检（每张卡都先跑）

```bash
# 1) 上帝文件排名 + 现成拆分缝
npm --prefix core/runtime/node/backend run arch:god

# 2) 巨型环与单边杠杆（找最高 ROI 的接缝）
npm run check:cycle-deps

# 3) 架构债是否超出基线
node core/scripts/archDebtScan.js

# 4) 层级 / 根目录 / 索引
node core/scripts/ci/check-repo-layout.js

# 5) 改动安全性
node core/scripts/ci/check-change-safety.js --changed
```

**当前实测基线**（2026-11-25，仓库既有状态，非本次整改引入）：
`archDebtScan` exit 1（35 项超基线）、`check-repo-layout` exit 1
（dangling-task 104>101、domain-direction 202>199）、`check-change-safety` exit 1
（252 改动文件 > 阈值 20）。**先把这些红项分清归属，再动新东西。**

---

## 最高 ROI 的一刀（先记住这个）

```
core/runtime/node/backend/src/services/healEscalationService.js:487
  const { handleRestore } = require('../cli/handlers/publish');
```

**全仓被 `check:cycle-deps` 标为"单边杠杆"的边**（P0-A 已于 2026-11-25 执行）。

> ⚠ **实测修正**：该边切掉后巨型环只 214→213（**−1**，不是预期的 −90）。
> **「一条边能砍 90 个节点」这个叙事已被实测否掉**——真正的大头是 200+ 节点的
> 互连整体，不是单边。**别再拿"删一条边能省 90"当收益依据去承诺工期。**
>
> P0-A 的真实收益：反向边 4→3、R1 14→13、publish.js −795 行、未新增架构债。
> 接缝拆法（沿用本仓库已在走的路径）：
> `cli/handlers/publish.js` 顶层**已经** require 了
> `../../services/domain/deploy/publish/projectState.js` —— 说明「把 publish 的实现
> 下沉到 services 层」这条路本仓库已经在走。restore 相关的纯叶子也已在
> `services/` 顶层就位（restoreArchiveExtractCheck / restoreCompletenessCheck /
> restorePathPortabilityCheck / restorePreflightCheck / restoreProvenanceCheck /
> sourceSnapshotCrypto）。

**不要另起一套**。

---

## 体积档：ZCode 的那张表你没抄

参照物**就在你自己的仓库里**：
`desktop/docs/[DESIGN-ARCH-092] ZCode 1：1 复刻设计文档.md`

| | ZCode | KhyAiHub（实测 2026-11-26） |
|---|---|---|
| asar / 基座 | asar **307 MB** / 27,281 文件 | electron 基座 **321.5 MB**（electron.exe 单文件 234.8 MB） |
| 依赖大户处置 | **有一张带处置方案的预算表（§3.11）**：shikijs 20→按需、echarts 22→只留 min、mermaid 14→只留 core、world-atlas 15→按需 | **无任何预算** |
| 自定目标 | **asar ≤ 120 MB** | 无 |
| 业务代码占比 | asar 里 < 6 MB，其余全是依赖 | — |

**khy 抄了 ZCode 的 572 条设计令牌、18 张页面截图，唯独没抄它最该抄的那张体积表。**

---

## 各卡速查（细节看完整任务卡文件）

| 卡 | 做什么 | 关键验收 | 风险 |
|---|---|---|---|
| **P0-A** | 拆巨型环接缝 | 反向边 4→3；R1 14→13；publish.js −795 行 | 中 |
| **P0-B** | 分支收口 | 3 道门 exit 0 | 中偏高 |
| **P0-C** | CC 模式定案 | 接真网关，或不再自称产品 | 中（需人拍板） |
| **P1-A** | flag 盘点 | **先定分母口径**（注册表实登 547+，env 读取 1,274 个名字；<br>原卡「3,160 个字面量 / 覆盖率 1.8%」已被实测否掉） | 低 |
| **P1-B** | 守卫瘦身 | core/scripts/ci 123→≤20 | 中 |
| **P1-C** | 文档真源化 | **先定 services/backend 的分流判据**（docs/ 下 .md 就有 2,587 处 / 462 文件，<br>原卡「29 处」严重低估）；机械全改会毁掉历史迁移记录 | 低-中 |
| **P1-D** | 仓库清仓 | 123MB 吉祥物 / 5.2MB patch / 第三方代码 | 中（需人拍板） |
| **P2-A** | SCC 进 CI | **巨环已是 archDebtScan 的 R3 阻断项**（197 成员基线，现 214）——<br>这是"补齐既有基线"不是"新建门"，验收标准须重写 | 低 |
| **P2-B** | flag 分批退役 | 每批 ≤50；grep 证据 | 低-中 |
| **P2-C** | 宪法数字真源化 | 改数字守卫就红 | 低 |
| **P2-D** | commit 意图可读化 | trailer 缺失即拦（**注意：校验在 commit-msg 钩子，不在 pre-commit**） | 低 |
| **V-A** | 建交付体积预算表 + 棘轮挪到交付物 | DELIVERY-SIZE.json 有实测来源；check-repo-size 报交付体积 | 低 |
| **V-B** | monaco 裁剪 | asar 前后对照；**允许得出"无需裁剪"的否定结论** | 低-中 |
| **V-C** | 构建期依赖分层 | asar 内不含构建期依赖（给出 asar 内容清单证据） | 中 |
| **V-D** | 四份 bundle 收敛 | 4→1；check:repo-size 绿 | 中 |
| **V-E** | 五渠道统一体积清单 | 发布门禁拦超预算 | 低 |
| **G-1** | 派活（派活人用） | 每卡填齐 验收判据 / 回滚方式 / 影响面 | — |
| **G-2** | 验收（验收方用） | 独立复核 + **查基线是否被放宽** | — |
| **G-3** | 降级与止损 | 前提被证伪即停，不硬扛 | — |
| **G-4** | 基线防篡改巡检 | 只巡检不改；红旗给行号 | — |
| **G-5** | 整改台账 | 只追加不重写；遗留项不许写空 | — |

**体积档为什么可与 P 档并行**：P 档改源码组织与治理，V 档改交付物构成，
除 **V-D 与 P1-D** 外不碰同一片文件（V-D 与 P1-D 都处理重复产物，**合并做**）。

---

## 环境注记（Windows 本机实测，别的机器可能没有）

本机 `npm run docs:build` 会**间歇性**报
`Error: UNKNOWN: unknown error, open '...html'`（errno -4094）。

已定位根因：**Defender 实时扫描在写入瞬间短暂持有句柄**，与仓库代码无关；
失败点每次漂移（第 1 / 379 / 414 / 448 次不等），加 150ms 延迟后重试即恢复
（1596 次写入、5 次抖动、0 次放弃）。

绕法（不改仓库代码）：

```powershell
node --require <一个把 fs.writeFileSync 包上重试的垫片> core/scripts/docs/build_docs_site.js
```

若你在本机做 P1-C（文档真源化），改完 md 后用上面的方式生成 html 孪生，
再跑 `npm run docs:verify` 确认「每个 md 都有 html、所有本地链接可达」。

---

## 做完

改完跑相关单测 + 提交前守卫全绿（`check-agent-rules --changed` / `check:layout` /
`check:change-safety --changed`），然后按 `/khy-honest-closure` 诚实收尾。

**不 commit、不 push**（红线 R1：需人明确点头）。
