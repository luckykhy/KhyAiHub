# registry

> 本夹由 [MGMT-PLAN-009] B10「二级根目录清空归夹」生成（2026-09-18）。
> 父目录：[../](../00_INDEX_规范-总目录.md)　收录 0 篇。

## 文件清单

- `AESTHETICS-TOKENS.json` —— 软件美学令牌真源（语义名/必需性/跨端映射），语义真源 `[DESIGN-FE-012]` §3
- `API-SURFACE.json` —— **对客端点清单**，五要素（版本 / 请求响应字段 / 认证方式 / 错误码 / 迁移说明）逐端点登记；`[DESIGN-API-002]` §4「先登记后实现」的机读落点，§7 目录表的真源形态；由 `[DESIGN-ARCH-190]` §五 P1-0 建立（2026-10-15）
- `ARCHITECTURE-POLICY.json`
- `CORE-LAYERS.json` —— **洋葱分层契约**：运行时按**加载时机**分 L0 芯 / L1 膜 / L2 皮（不是按目录名切），登记各层的**重量预算**（冷闭包 = 仅顶层 require 边的文件数与行数）、边缘方向矩阵、已知倒挂清单、视觉层分层与守卫覆盖盲区；守卫 `check:core-layers` 消费，规则 `TOOLING-012`，语义真源 `[DESIGN-ARCH-197]`。补的是仓库此前缺失的**重量轴**（位置轴 LAY-005 / 域方向 DOMAIN-DEPS / 模块边界 ARCHITECTURE-POLICY 均不管重量）
- `ATOMIC-CAPABILITIES.json` —— **原子能力（L1）总清单**，6 个暴露面 337 个暴露名归一到 124 个原子能力，逐个登记唯一 canonical 与**参数契约**（726 条参数归一 + 3 组已登记的平台/粒度差异）；`[DESIGN-ARCH-194]` 的机读落点，守卫 `check:atomic-capabilities` 消费。**本文件是生成物**，改能力分组请改 `core/scripts/lib/atomicCapabilityRegistry.js` 后重跑 `node core/scripts/ci/gen-atomic-capabilities.js`
- `BUILD-OUTPUTS.json`
- `CAPABILITY-VOCAB.json` —— **core 能力词表**（「哪端接了 core 的哪条能力」的唯一真源）：六成员逐条登记 `id` / `description` / `state`（`available` / `degraded` / `missing`，随 `packages/core` 实测）+ `consumers`；`core/entries/entries.json` 各端条目的 `capabilities` 字段引用本表 id；守卫 `check:core-boundary` 的 `terminal-capability-gap` 判据消费。词表条款取自 `[DESIGN-ARCH-221]` §3（该部分未被 `[DESIGN-ARCH-226]` §4.2 撤销），DATA-SSOT fact `capability-vocab-size` 锁其条目数
- `CARD-REGISTRY.json` —— **实体卡片 + 渐进式披露输出系统的单一真源**：冻结 kind 词表（tool/skill/mcp/error/reasoning/note/task 七种，次序即渲染序）、kind/lifecycle/severity 别名归一、字形表（每项带 `source` 文件:行）、`(lifecycle,severity)→字形` 矩阵、逐 kind × 逐工具类型的摘要模板指针（`producer` 点名既有函数，**不复制其文案**）、合并策略、交互绑定、降级规则。运行时由 `terminal/src/cli/cardRegistry.js` **按 path 读 JSON、不 require**；守卫 `check-card-registry` 消费。**fail-soft 语义禁止写反**：加载失败 ⇒ 消费方根本不查本表，逐字节回到今日行为（**不得**写成「退回 defaults 简化子集」那种假回退）。语义真源 `[DESIGN-ARCH-224]`
- `CARD-REGISTRY.prompt.md` —— 上表的**提示词片段投影（生成物，不要手改）**：由 `cardRegistry.js` 的 `buildCardPromptFragment(reg)` 从 JSON 渲染，改 JSON 后重跑生成器。约束模型在生成 summary 时遵守注册表摘要模板、禁空计数、不在 reasoning 里输出卡片控制字符、状态与符号归渲染层
- `COPYRIGHT-MATERIALS.json` —— 软著登记材料候选清单（哪两端进材料），守卫 `check:copyright` 消费
- `COPYRIGHT.json` —— 软著登记真源（软件全称/简称/登记版本/著作权人），守卫 `check:copyright` 消费
- `DATA-LOCATIONS.json`
- `DATA-SSOT.json` —— **数据事实单一真源登记表**（规则 LAYOUT-008）：登记每条数据事实的**真源位置 / 取值方式 / 授权镜像 / 影子副本锚点**，**不登记值本身**；守卫 `check:ssot-data` 消费，判据真源 `[DESIGN-LAY-009]`
- `DIST-SYNC.json` —— 分发同步表（发布渠道之间的同步关系）
- `DELIVERY-SIZE.json` —— **交付体积预算线**（用户真正下载的那一坨有多大）：五渠道逐条登记 `measurePaths` / `measureCommand` / `ratchetBytes`（实测锚点，只许降不许升）/ `ceilingBytes`（硬天花板，只许降不许升且必须写得出出处）；守卫 `check:delivery-size` 消费。**与 `check-repo-size` 分工**：后者管仓库与工作目录，本表管分发物本体 —— 仓库瘦了用户无感、安装包胖了用户有感，而后者此前没有任何一道门
- `DOMAIN-DEPS.json` —— 五域（D1–D5）名义边界与允许依赖方向，守卫 `check:layout` 的 `domain-direction` 规则消费（真源 `[RESEARCH-018]` §2.1/§4 C-7，说明见 `[DESIGN-LAY-005]` 四b）
- `FEATURE-OWNERSHIP.json`
- `FLAG-SURFACE.json` — **`KHY_*` 门控面盘点真源**（生成物，勿手改）：
  一条记录 = 一个互异 `KHY_*` 名，带 首次出现位置 / token 命中数 / env 读取数 /
  三个分母口径的成员布尔（A 全 token、B `process.env` 真实读取、C 全仓）/
  是否已在 flagRegistry 登记 / 是否被文档提及。
  **已定案口径 = B**（`process.env.KHY_*` 真实读取名）：互异 **1,274**，
  已登记 **53**，覆盖 **4.16%**，未登记 1,221。定案理由见 JSON 的 `adoptedCaliber.rationale`
  ——A 把注释/文档串算成 flag，C 的未登记 Top 聚集区是 `bundle.mjs` 里的字符串（1,026 个）
  和一份文档提到的名字（773 个），都不是开关。**A/C 读数全部保留，可一键改回**
  （`alternativeRoutes`：A 61 批 / C 74 批）。
  **收敛路线（验收第 3 项）**：目标 ≤150 ⇒ 需收敛 1,124 个（−88.2%），
  **23 批**（每批 ≤50）。每批内部逐条判「登记」还是「判死代码删除」属 **P2-B**，
  按卡红线须有 grep 证据。
  由整改任务卡-架构债 **P1-A** 产出；重新生成用
  `works/data/khy/T4-transient/tmp/land-flag-surface.cjs`。
  **仍未决**（见 JSON `openDecisions`）：`IMPL-STATUS` 语义、逐条方言展开。
- `MEMORY-RECORD-SCHEMA.json`
- `PROPOSAL-ARTIFACT-INDEX.json`
- `RULES-REGISTRY.json`
- `SOURCING-PROVENANCE.json`
- `VERSION-MODE.json` —— **版本态机读真源**（开发态 / 发布态双态切换），由 `core/scripts/release/version-mode.js` 消费

## 跨分类关联指引

- 上级分类索引：[00_INDEX_规范-总目录.md](../00_INDEX_规范-总目录.md)

