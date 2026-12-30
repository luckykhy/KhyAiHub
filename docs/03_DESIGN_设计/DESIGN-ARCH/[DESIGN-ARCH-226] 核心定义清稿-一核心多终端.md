<!-- IMPL-STATUS: todo -->
<!-- 文档分类: DESIGN-ARCH-226 | 阶段: 设计 -->
# [DESIGN-ARCH-226] 核心定义清稿：一核心多终端

> **定位**：回答**一个问题**——「khyaihub 生态项目的『核心』到底是什么、哪些算核心、哪些不算」。
> **本文不是施工总案**。施工总案是 `[DESIGN-ARCH-219]`（716 行），契约设计稿是 `[DESIGN-ARCH-220]`（1013 行），终端清单是 `[DESIGN-ARCH-221]`（475 行）。本文**不重复**它们的条款，只做它们之上的**一件事**：**把散在 6 份文档 + 1 个包里的「核心」定义收成一份能当尺子用的清稿**，并对每一处背离给出裁决。
>
> **上位法**：`[DESIGN-LAY-005]`（层级与依赖边）、`[DESIGN-TOOL-002]`（核=壳+漏斗+网关，拓展契约）、`[DESIGN-ARCH-077]`（核心任务循环）。
> **本文产出时的实测日期**：2026-11-25。**所有读数可复算**，命令见附录 B。
>
> **⚠ 阅读前置**：本文 §0 是一份**诊断书**，不是判决书。§0 说「现状有 7 处定义打架」；§3 才是清稿。§1–§2 是诊断证据，**赶时间可直接跳 §3**。

---

## 0 诊断：核心为什么理不清

### 0.1 结论先行

「核心理不清」不是概念问题，是**同一个词被 6 份文档分别定义、彼此没有对齐过**，而仓库里恰好已经有一个真实存在的 `core` 包，于是**词义和实物各走各的**。

实测：仓库中同时存在以下 6 套「核心」语义，**没有任何一份文档声明自己是唯一真源**：

| # | 来源 | 「核心」指什么 | 载体形态 | 文档状态 |
|---|---|---|---|---|
| 1 | `[DESIGN-ARCH-010]` 核心架构（100 行） | **5 层运行时**：应用层 / WASM 沙箱 / OS 组件 / IPC / 微内核 | 分层图 | `done`（2026-09 起未更新） |
| 2 | `[DESIGN-TOOL-002]` §1.1（= ARCH-069） | **核 = 壳 + 漏斗 + 网关**（三件套） | 三件套契约 | 强制规范，但 `IMPL-STATUS: todo` |
| 3 | `[DESIGN-ARCH-097]` 核心边界定稿 | **七核两层**：运行核 4（壳/漏斗/网关/智能体）+ 主张核 3（工作流/记忆/拓展契约） | 7 项词表 | `done`，但**基于 2026-09-14 的读数** |
| 4 | `[DESIGN-ARCH-220]` §3 | **CoreHandle 六成员**：gateway/events/storage/session/capabilities/plugins | TS 接口面 | 评审稿 v2，**未实现代码** |
| 5 | `[DESIGN-ARCH-220]` §1.1 | **物理 core 包** = `core/runtime/substrate/platform/packages/core` | npm 包 | **已落地**（实测存在） |
| 6 | `[DESIGN-ARCH-219]` D1/D2 | **core 落点 + 7 份终端清单 + 生态三形态** | 施工决策 | v2 收口稿，**多项 ABSENT** |

**理不清的机制**：第 2、3 套讲的是「**系统必须有的能力**」（职责视角），第 4、5 套讲的是「**一个可 import 的包**」（物理视角）。两个视角**各自自洽，但没有一座桥**。于是：

- 问「核心包含哪些能力」，`097` 答七核；`220` 答六成员。**两份都自称定稿。**
- 问「核心在哪个目录」，`220` §1.1 答 `packages/core`；但 `097` 的七核落点全在 `core/runtime/node/backend/src/` 里（实测全部存在），**没有一个在 core 包内**。
- 问「终端有几个」，`entries.json` 答 7 个；`221` 答 7 份 `khy.terminal.json`；而 `khy.terminal.json` **实测一份都不存在**。

### 0.2 实测：core 包已经在了，但几乎是空的

`core/runtime/substrate/platform/packages/core` 实测存在，含 7 个可解析子路径、24 个源文件（合计约 3700 行）、**282 个测试全绿**（实测 `node --test`，pass 282 / fail 0）。

但它的**真实完成度**与文档宣称有系统性差距：

| 能力 | 文档宣称 | 实测 | 判定 |
|---|---|---|---|
| 契约面（六成员 + schema） | 已设计 | 7 个 zod schema 全落地，`contracts/index.d.ts` 手写类型齐备 | **已实现** |
| 双模定位（embedded/attached） | 已设计 | `locator-host.js` 344 行：四段定位 + 锁 + epoch + 心跳 + fencing 全实现 | **已实现** |
| core server | 「本刀零业务，S4 起承接 HTTP/WS」 | `server/index.js` **已真起 HTTP**，`/core/hello` + `/core/health` 两个帧可用 | **已实现，但 README 描述过期** |
| 安全内核 | 设计稿未提 | `securityKernel.js` + `actionAuthority` + `matrixPolicy` + `matrixStore` + `securityAudit` 共 1117 行，**有实质业务** | **已实现，且未进任何设计稿** |
| 六成员实现 | 「随 S5 逐块迁移」 | `server/index.js:37-46` 是 `pendingMember` 占位 Proxy：缺谁的键就报 `member-pending` | **5/6 成员未接线** |
| 计量（UsageStore） | D4 要求收敛进 core | core 包内**无** UsageStore；实测 3 个活跃/休眠写者 | **未开始** |
| 会话（sessions.db 单写者） | 要求收敛 | core 包内**无**会话实现 | **未开始** |

**所以真实状态是**：**core 包是一副好骨架 + 一套真实的安全内核，但六成员里只有 `gateway` 被真正注入过。**

### 0.3 实测：终端没有接进来

全仓 `git grep "@khy/core"` 结果（排除 docs）：

| 终端 | 引用数 | 状态 |
|---|---|---|
| `desktop` | 3 | **唯一真消费者**，`src/host/index.ts:260` 走 `obtainCoreNode({mode:'embedded'})` |
| `core/runtime/node/backend` | 3 | 仅 `observability/eventBus.js:15` + `eventLog.js:16` 两处**懒加载**引用 `@khy/core/server/events` |
| `web/ai-frontend` | 0 | 未接 |
| `web/provider-hub` | 0 | 未接 |
| `core/delivery/channel/khyquant` | 0 | 未接 |
| `apk` | 0 | 未接 |
| `core/runtime/node/ai-backend` | 0 | 未接（且**自带第二套网关**，见 §0.5） |

**「一核心多终端」当前的实际形态是：一核、一端（desktop）、其余六端各自为政。**

### 0.4 实测：两套终端清单并存

| | `core/entries/entries.json` | `khy.terminal.json` × 7（`221` 计划） |
|---|---|---|
| 状态 | **存在**，7 个条目（cli / cli-node / desktop / desktop-provider-hub / web / web-quant / mobile），真源指向 ARCH-117 | **一份都不存在**（实测 `Get-ChildItem -Filter khy.terminal.json` 全仓 0 命中） |
| 角色 | 手写真源 | `221` §6.3 计划为手写真源 |
| 校验器 | `registry.js` 按 `kinds/statuses/modes` 校验 | `core/scripts/ci/check-manifests.js` **不存在**（实测） |

**冲突点**：`221` §6.3 要把 `entries.json` 降为**生成投影**，真源换成 7 份 `khy.terminal.json`；但 `entries.json` 的 `meta` 明确自称「多端入口矩阵的单一真源」。**两份文档对「谁是真源」的判断直接相反。**

### 0.5 实测：核心边界守卫是干净的，但外围是脏的

四个守卫实跑（2026-11-25）：

| 守卫 | exit | 结论 |
|---|---|---|
| `check-core-boundary.js` | **0** | ✅ 核心边界**零 error**。`core-boundary-import`/`core-private-path`/`core-carries-composer`/`core-dynamic-private-require` 全为 0 |
| `check-core-derivation.js` | 0 | ✅ 工具面派生一致性通过（1 条 warning：`shouldDefer-contradiction` 3 个成员自相矛盾，**待人裁决**） |
| `check-core-safety.js` | — | ⚠ 31 findings：2 high / 1 medium / 28 low，全是 `unbounded-cache` 类，**不是 core 包的问题**，是 backend 的 |
| `check-core-layers.js` | **1（红）** | ❌ 4 条 error：首屏冷闭包超预算（AppLayout 超 91.69%、Composer 超 65.49%、Transcript 超 7.71%）+ `visual-lazy-regression` |

**`check-core-boundary.js` 零 error 这一条，是本次诊断里最有价值的正面事实**：说明「core 不许被终端反向污染」的机制**已经落地并生效**。问题不在边界守卫，**在核心本身还很空、终端还没进来**。

### 0.6 实测：其余 5 处背离

| # | 背离 | 证据 |
|---|---|---|
| B1 | **core server 文档描述过期**：README 称「本刀零业务，S4 起承接 HTTP/WS」，实测已真起 HTTP 并实现两个帧 | `packages/core/README.md:13` vs `src/server/index.js:174-194` |
| B2 | **两套网关**：`ai-backend` 自带完整网关（含 `aiGateway.js`/`tokenUsageService.js`），与 core 的 gateway 成员并存 | `core/runtime/node/ai-backend/src/services/gateway/`；实测 `check-core-boundary` 报 `metering-dual-writer`（3 个写者） |
| B3 | **计量未收敛**：D4 要求「收敛完成前任何 single 断言一律报 `metering-dual-writer`」——该 finding 现在是**真在报**的 | `check-core-boundary.js --json` → `metering-dual-writer: 1`、`metering-unknown-writer: 2` |
| B4 | **core 包版本轨道游离**：`@khy/core` 版本 `0.1.0`，不在 G1/G2/G3 任一轨道，`check-version-sync.js` 的 10 源里没有它 | `packages/core/package.json:3` |
| B5 | **发布面不含 core**：`core/works/ship/npm/package.json` 的 `files` 只有 `bin/ bundled/ core/scripts/…`，**无 core** | 实测 `core/works/ship/npm/package.json` |
| B6 | **core 包不在 `check-repo-layout.js` 的 `WORKSPACE_ROOTS`**：219 D1 明确要求登记，实测 11 条里无 core | `check-repo-layout.js:310-322` |

### 0.7 诊断小结：真正没理清的是什么

不是「核心有几个零件」，而是这四件事：

1. **词义没有唯一真源**（6 套定义并存）→ 导致任何一句「核心是什么」都能被另一份文档反驳。
2. **职责视角与物理视角没有桥** → 「核 = 壳+漏斗+网关」和「core = 一个 npm 包」各说各话。
3. **词义与实物脱节** → 097 的七核全在 backend 里，core 包里却几乎什么都没有。
4. **没有一句话说清「一核心多终端」的终局** → 现在只有「一个包 + 一个消费者」。

**本文 §3 给出的清稿，就是把这四件事一次性钉死。**

---

## 1 诊断附录：现有 6 套定义的全量对照

### 1.1 逐条对照表

| 维度 | ARCH-010 | TOOL-002 §1.1 | ARCH-097 | ARCH-220 §3 | ARCH-220 §1.1 | ARCH-219 |
|---|---|---|---|---|---|---|
| **视角** | 运行时分层 | 职责边界 | 职责词表 | 接口面 | 物理落点 | 施工决策 |
| **「核心」实体** | 5 层 | 3 件套 | 7 项 | 6 成员 | 1 个 npm 包 | 落点+清单+形态 |
| **扩展方向** | 向上加应用 | 加扩展 | 加能力 | 加成员 | 加子路径 | 加终端 |
| **判据** | 无 | 删除判据 | 删除判据（两种） | 无 | 无 | 三形态验收 |
| **机判** | 无 | `check-repo-layout` 2 条 | 无 | `check-core-boundary` | `check-repo-layout` | 多守卫 |
| **含「智能体」** | 否（OS 组件层） | 否 | **是**（运行核） | 否 | 否 | 否 |
| **含「记忆」** | 否 | 否 | **是**（主张核） | 否 | 否 | 否 |
| **含「智能体循环」** | 否 | 否 | **是** | 否 | 否 | 否 |
| **文档状态** | done | todo | done | 评审稿 | 评审稿 | v2 收口 |

**读法**：越往下越具体，越往下越没覆盖「系统必须有的能力」。`097` 覆盖了 AI 平台真正的核心（智能体循环、记忆），`220` 只覆盖了「进程间共享什么」。**两者是互补的，但没有任何文档说它们互补。**

### 1.2 两个「核」的交与差

```
        职责视角（097 七核）              物理视角（220 六成员 + core 包）
        ┌────────────────────┐           ┌──────────────────────┐
        │ 壳    ─────────────┼───▶ shell │  launcher / cli/     │  ← 在 backend，不在 core 包
        │ 漏斗  ─────────────┼───▶ tools │  services/tool*/    │  ← 在 backend，不在 core 包
        │ 网关  ─────────────┼───▶ gateway│  gateway/ + B8 子集 │  ← 220 §5 计划迁入 core，未迁
        │ 智能体 ────────────┼───▶ ❌ 无对应成员 │ toolUseLoopCore  │  ← **六成员里没有智能体！**
        │ 工作流 ────────────┼───▶ ❌ 无对应成员 │ taskClosure 等    │  ← **六成员里没有工作流！**
        │ 记忆  ────────────�┼───▶ session │ memoryEngine      │  ← 名称相近，语义不同
        │ 拓展契约 ─────────┼───▶ plugins │ extensions/       │  ← 计划迁入，未迁
        └────────────────────┘           └──────────────────────┘
                     ▲
                     └── 097 已判 4/6 成员「未接线」，1 个仅名字相近
```

**这张图是本文的核心洞察**：

- 六成员里**没有「智能体」**——而智能体是 `097` 判定的**运行核**。也就是说，**按 220 的口径，一个能跑通工具调用的系统可以没有智能体**。
- 六成员里**没有「工作流」**——按 097，工作流是主张核。
- `session` 成员 ≠ 记忆。`session` 是会话 CRUD（220 §3.2：`create/list/messages/append/rename/remove/search/groups`），记忆是向量召回 + RAG（097：`memoryEngine/vectorRecall/vectorStore/distiller`）。**名字像，职责不同。**

**所以「核心」这个词现在有两把长度不同的尺子。** 必须选一把。

---

## 2 诊断附录：core 包实况详表

### 2.1 导出面（实测 `package.json`）

| 子路径 | 类型约束 | 消费者 | 实测状态 |
|---|---|---|---|
| `.` / `./contracts` | 零 `node:` | 所有端 | ✅ 7 schema + errors + health + core-env |
| `./contracts/core-env` | 零 `node:`，零副作用 | backend + 浏览器 | ✅ `KHY_CORE_*` 键名真源 |
| `./client` | 零 `node:`，只 attach | 浏览器 / 第三方 | ✅ `obtainCore()`，含 fetch 缺失时的 `CORE_LOCATOR_FAILED` |
| `./locator-host` | **包内唯一允许 `node:`** | Node 宿主 / CLI / daemon | ✅ 344 行全实现 |
| `./server` | Node | embedded 宿主 | ⚠ 骨架 + 安全内核，5/6 成员占位 |
| `./server/events` | Node | backend observability | ✅ **唯一被 backend 消费的子路径** |
| `./package.json` | — | 工具链 | ✅ |

**实测无 `exports` 逃逸**：深导入一律 `ERR_PACKAGE_PATH_NOT_EXPORTED`（`test/exports.test.js` 覆盖）。

### 2.2 双模实现（`locator-host.js`）

| 机制 | 实现 | 位置 |
|---|---|---|
| 四段定位 | 显式注入 > 宿主 bundled 入口 > `node_modules/@khy/core` > 诚实报错 | `:145-166` |
| 独占锁 | `openSync(wx)` 原子创建；`EEXIST` → 判活 → stale 判定 | `:82-122` |
| stale 二次确认 | 30s 无心跳 + 再等 10s 复判，避免 GC 停顿误杀 | `:76-113` |
| epoch fencing | 接管时 epoch+1；写 locator 前比对 epoch，防旧写者覆盖 | `:61-74`, `:119` |
| 心跳 | 10s；`coreId` 不符即 `CORE_TAKEN_OVER` 降级 attach | `:124-136` |
| 锁释放 | 幂等（别人的锁/无锁都不动） | `:138-143` |

**评价**：这套锁实现**质量高于一般水平**，是真懂分布式单例语义的设计（fencing + 二次确认 + 降级而非崩溃）。**它是 core 包里最值得保留的资产。**

### 2.3 六成员接线实况

`server/index.js:23` 定义 `MEMBER_KEYS = ['gateway','events','storage','session','capabilities','plugins']`。

`:37-46` 的 `pendingMember(label)` 返回一个 Proxy：任何方法调用都抛 `CORE_UNAVAILABLE`，`details.reason = 'member-pending'`。**设计上是诚实的**（不假装可用），但也意味着：

- 实测唯一注入的成员是 **`gateway`**（desktop `host/index.ts:263-269` 注入 `members: { gateway: localGateway }`）。
- `events` 有独立实现（`eventBus`/`eventLog`，1 个 backend 消费点），但**未走成员注入**，是 backend 直接 import 子路径。
- `storage` / `session` / `capabilities` / `plugins` **全部是占位**。

### 2.4 安全内核（设计稿里没有，代码里已有）

`server/` 下 5 个文件共 1117 行，构成一套**有实质业务的安全体系**：

| 文件 | 行数 | 作用 |
|---|---|---|
| `securityKernel.js` | 150 | 权限内核：绑定身份、发券、收束 |
| `actionAuthority.js` | 328 | 动作授权：票据签发/校验/吊销 |
| `matrixPolicy.js` | 203 | 策略矩阵 |
| `matrixStore.js` | 219 | 矩阵持久化 |
| `securityAudit.js` | 217 | 审计（**不可抵赖**：测试覆盖「最终执行事实二次校验，变更目标不得越权」） |

**实测测试覆盖强**：`test/security-lifecycle.test.js` 等用例覆盖了「终端提权冻结绑定身份」「attached 客户端不能自建权威」「启动失败释放锁且不激活配置」等场景。

**这与 220 §13.1 的「core 负责 / 不做」清单是背离的**——220 把安全列为宿主职责，但代码里 core 已经有了自己的安全内核。这不是 bug，是**代码跑在了设计稿前面**，需要补进设计。

---

## 3 清稿：核心是什么

### 3.1 一句话定义

> **Khyaihub 的核心，是「一组被多个终端共同消费、且必须只有一份的能力与状态」。**
>
> 它有两个不可分割的侧面：**职责侧面**（这个核心必须提供哪些能力）与**物理侧面**（这些能力在哪个包里、由谁实现）。
>
> 两者用**同一把尺子**量：**删掉它，多个终端还能不能各自活下去？**
> - 能各自活下去，只是少了一种共享能力 → **不是核心**，是拓展。
> - 不能 → **是核心**。

这把尺子就是 `[DESIGN-TOOL-002]` §1.1 的删除判据，**本文只做两件事**：把它从「三件套」推广到「全系统」，并给出**逐条裁决**。

### 3.2 核心的两个侧面（把 097 与 220 合并）

**这一节是本文对「理不清」的正面回答**：097 与 220 不冲突，是**两个侧面**，此前没人把它们并排放过。

```
                        ┌─────────────────────────────────┐
   职责侧面             │  能力视角：核心必须提供什么        │  ← 097 的领域
   (核心有哪些能力)     └─────────────────────────────────┘
                                     │
                        每个能力都要有一个物理归属
                                     │
                        ┌─────────────────────────────────┐
   物理侧面             │  落点视角：能力住在哪个包          │  ← 220 的领域
   (能力在哪里)         └─────────────────────────────────┘
```

**职责侧面的核心（6 项，来自 097，经本文复核后调整）**：

| # | 能力 | 删掉会怎样 | 现状归属 | 目标归属 |
|---|---|---|---|---|
| K1 | **壳**（启动/路由/进程承载） | 没有任何进程能承载拓展 | backend | backend（**不迁**） |
| K2 | **漏斗**（工具调用唯一出口 + 权限裁决） | 拓展可绕过安全边界 | backend `services/tool*` | backend（**不迁**） |
| K3 | **网关**（模型路由/密钥池/协议转换） | 无 AI 能力 | backend + ai-backend **两套** | **core**（220 §5 计划） |
| K4 | **智能体循环**（工具调用引擎） | 不能自主完成一次任务 | `toolUseLoopCore.js` | backend（**不迁**） |
| K5 | **共享状态**（会话/计量/事件） | 多终端各持一份、状态分裂 | 分散在三处 | **core**（220 §6 计划） |
| K6 | **能力发现与插件生命周期** | 拓展无法被发现 | backend `domain/extensions` | **core**（220 §7 计划） |

**相对 097 的三处调整（本文的裁决）**：

1. **「记忆」从核心降为拓展**。理由：记忆是 `memoryEngine`（向量召回 + RAG），它服务的是**单条会话线**，不是「多终端共享且必须唯一」。`097` 把它列为主张核的判据是「删掉产品主张塌一角」，但这把尺子**不可机判、不可证伪**。本文主张：**凡判据是「产品主张塌一角」的，一律不叫核心**。否则「核心」会无限膨胀。
2. **「工作流」从核心降为拓展**。理由同 K5：任务闭环是**一个终端内的事**，多终端共享的是「任务状态」，不是「任务收尾的 20 道门」。真正要进 core 的是**任务状态的读写**（session/storage 成员），不是裁决流程本身。
3. **「拓展契约」保留为 K6 的机制部分**（发现/激活/生命周期），但**拓展的具体实现一律不是核心**——这是 `[DESIGN-TOOL-002]` §1.2 已有裁决，本文只是把它并进 K6。

**物理侧面的核心（1 个包 + 3 个不迁的域）**：

```
core（物理核心）= core/runtime/substrate/platform/packages/core  →  @khy/core
├── contracts/     契约面（零 node:，所有端可 import）
├── client/        attached 客户端（零 node:，浏览器/第三方用）
├── locator-host/  Node 宿主定位器（唯一允许 node:）
└── server/        核心进程（锁/epoch/HTTP 帧/安全内核）
    ⚠ 当前 5/6 成员为 pendingMember 占位

不迁入 core 的三块（**在 backend，但属于职责核心**）：
├── K1 壳  → backend/src/cli/
├── K2 漏斗 → backend/src/services/tool*/
└── K4 智能体循环 → backend/src/services/tool/toolUseLoopCore.js
```

> **这条裁决是本文最关键的一条**：**「核心」不等于「core 包」。**
> K1/K2/K4 是核心能力，但它们**不搬进 `packages/core`**。理由有三：
> 1. **搬不动**：K2 漏斗是安全边界，核心的其它部分（事件、会话）**要经过漏斗**才被允许做事——把漏斗放进 core，等于让 core 自己既是运动员又是裁判。
> 2. **不该搬**：K4 智能体循环是 backend 的业务引擎，`toolUseLoopCore.js` 有 3 万行级复杂度，且依赖大量 backend 私有状态（`_taskStore` 被 4 处直接读、`cronScheduler` 被 3 处 import —— 见 TOOL-002 §1.5 的「硬入向」三档）。
> 3. **不需要搬**：这些能力是**单终端自足**的。core 的意义是**多终端共享**，共享不成立的东西不该进 core。
>
> **一句话**：`packages/core` 是**核心的共享面**，不是核心的全部。把它叫「核心」会让 K1/K2/K4 看起来「不在核里」，这是术语误用。

### 3.3 核心与终端的边界（终局形态）

```
   ┌──────────┐ ┌──────────┐ ┌──────────┐ ┌──────────┐ ┌──────────┐
   │ CLI/TUI  │ │ desktop  │ │ ai-      │ │ provider-│ │  mobile  │
   │          │ │          │ │ frontend │ │ hub      │ │          │
   └────┬─────┘ └────┬─────┘ └────┬─────┘ └────┬─────┘ └────┬─────┘
        │            │            │            │            │
        │      ✗ 不直接互引（终局） ✗ 不直接互引（终局）      │
        │            │            │            │            │
        └────────────┴──────┬─────┴────────────┴────────────┘
                            │
                     ┌──────┴───────┐
                     │  @khy/core   │  ← 唯一共享面
                     │  embedded    │  （本进程内起核心）
                     │  或 attached │  （连已起的核心）
                     └──────┬───────┘
                            │
        ┌───────────────────┼───────────────────┐
   ┌────┴─────┐      ┌──────┴──────┐      ┌─────┴────┐
   │ gateway  │      │  events     │      │ storage  │
   │ 共享模型 │      │  共享事件流  │      │ 共享数据  │
   │ 路由/密钥│      │  跨端广播   │      │ 引用/版本 │
   └──────────┘      └─────────────┘      └──────────┘
                     ┌─────────────┐      ┌──────────┐
                     │  session    │      │ plugins  │
                     │ 共享会话    │      │ 能力发现 │
                     └─────────────┘      └──────────┘
```

**三条硬边界**（终局态，违反即背离）：

| # | 边界 | 机判依据 |
|---|---|---|
| B1 | **终端之间不直接互相引用**。desktop 不 import TUI，TUI 不 import web | `check-core-boundary.js` 的 `terminal-cross-reference`（实测 **0**，✅ 已生效） |
| B2 | **终端不直接 import 网关**。所有模型调用经 `handle.gateway` | 同守卫 `terminal-direct-gateway-import`（实测 **7 处**，⚠ 已知遗留基线，收敛中） |
| B3 | **core 不 import backend**。core 是被依赖方，不是依赖方 | 同守卫 `core-boundary-import`（实测 **0**，✅） |

**当前离终局有多远**（实测）：

| 终局要求 | 现状 | 差距 |
|---|---|---|
| 7 端都经 `handle` 消费能力 | **只有 desktop 接入** | 6 端未接 |
| 六成员全部接线 | **1/6**（gateway） | 5 成员占位 |
| 终端不直连网关 | 7 处遗留 | 收敛中 |
| 计量单写者 | 3 个写者 | D4 未执行 |
| core 可独立发布 | `files` 不含 core | B8 未做 |

### 3.4 三个形态（终局三问）

沿用 `[DESIGN-ARCH-219]` §15.2 的三问，但本文**重新标注每问的真实状态**（实测 2026-11-25）：

| 形态 | 问 | 定义 | 实测状态 |
|---|---|---|---|
| **独立态** | 拆得开吗 | 每端自带一个 core（embedded），互不干扰 | 🟡 **未验证**：core 存在且能起，但只有 desktop 试过；且锁是**按 dataHome** 互斥的——**两端共用同一 dataHome 会撞锁**，独立态多端并存的前提未成立 |
| **组合态** | 合得拢吗 | 一个窗口 + 单一 core，多端 attached 共享 | 🔴 **未开始**：`apps/suite` 不存在，web/desktop 无组合态装配 |
| **生态态** | 接得上吗 | 第三方 `npm i @khy/core` + attached 连真核心 | 🔴 **未开始**：`@khy/core` 未发布（不在 `files`），`@khy/plugin-sdk` 不在任何发布面 |

**⚠ 一处实测发现的新问题**：独立态的「多端并存不被互斥」这条硬判据，与 `locator-host.js` 的**按 dataHome 单实例锁**在语义上**直接冲突**——所有端默认用同一个 `~/.khy` 数据家 ⇒ 第二个端起 embedded 时会撞 `CORE_LOCKED`。

219 §15.2 写的是「N 个独立态终端并存不被任何全局锁互斥」。**实测锁是全局的（按 dataHome），不是按端的。** 这意味着：
- 要么独立态每端用**独立 dataHome**（需要显式设计，目前无）；
- 要么锁改成**按 (dataHome, terminalId)** 粒度（需要改锁语义，且会削弱「同一数据家单写者」这个正确的不变量）。

**本文的裁决建议**：**锁保持按 dataHome 单写者**（这是数据安全的不变量，不该为多端并存放松），独立态多端并存的实现方式改为**每端独立 dataHome**。理由：同一份会话数据被两个进程写，比两个进程各写各的更危险。这个取舍需要人确认（见 §5 待拍板 P2）。

---

## 4 现状与目标差距台账

### 4.1 逐项台账

| # | 项 | 现状（实测） | 目标 | 差距 | 归属文档 |
|---|---|---|---|---|---|
| G1 | core 包存在 | ✅ 24 文件 / 282 测试全绿 | 同 | **0** | — |
| G2 | 契约面六成员定义 | ✅ 7 schema + 手写 d.ts | 同 | **0** | — |
| G3 | 双模定位与锁 | ✅ 344 行全实现 | 同 | **0** | — |
| G4 | core server HTTP | ✅ 已起 `/core/hello` + `/core/health` | 同 | **0**（但 README 描述过期） | B1 |
| G5 | 安全内核 | ✅ 1117 行 | 补进设计稿 | **文档缺口** | 本文 §3.2 已补 |
| G6 | 六成员接线 | 1/6（gateway） | 6/6 | **5 个** | 220 §12 S5 |
| G7 | 终端接入 | 1/7（desktop） | 7/7 | **6 个** | 220 §12 S5/S6 |
| G8 | 终端清单真源 | `entries.json` 7 条（手写） | 二选一 | **两套并存** | 本文 §4.2 裁决 |
| G9 | 终端清单校验器 | ❌ `check-manifests.js` 不存在 | 存在 | **缺 1 个** | 221 §5 |
| G10 | 计量收敛 | 3 个写者 | 1 个 | **2 个待并** | 219 D4 |
| G11 | 第二套网关 | `ai-backend` 自带 | 归并或明确豁免 | **未处置** | 220 §5.3 |
| G12 | core 独立发布 | 不在 `files` | 档 1 可 npm 安装 | **未做** | 219 D1 / 220 §14 |
| G13 | 版本轨道 | 游离（0.1.0） | 归组 | **待人定** | 219 §16-B-1 |
| G14 | WORKSPACE_ROOTS 登记 | 无 core | 有 core | **缺 1 条** | 219 D1 |
| G15 | 核心边界守卫 | ✅ 0 error | 0 error | **0** | — |
| G16 | core-layers 守卫 | ❌ 4 error | 0 error | **4 个**（非 core 问题） | — |

### 4.2 裁决一：终端清单真源 —— 二选一，现在就定

**冲突**：`entries.json` 自称唯一真源；`221` §6.3 要把它降为生成投影。

**本文裁决：维持 `entries.json` 为唯一手写真源，反转 `221` §6.3。**

理由三条：
1. **实物已经存在且被消费**：`entries.json` 有 7 个条目、`kinds/statuses/modes` 三块枚举、且 `registry.js:322-333` 按 `registry.kinds/registry.statuses` 校验它。`khy.terminal.json` **一份都不存在**，`check-manifests.js` 也不存在。**为一个不存在的方案改一个在用的方案，是典型的纸面重构。**
2. **7 份清单的表达力没有优势，反而有害**：7 份文件要保持同步，是新的「多真源」风险；而 `entries.json` 是 1 份。`221` 的理由是「7 份更贴近端」，但端矩阵的每条信息（kind/status/mode/launch/build/artifact）**跨端高度同构**，拆开写的边际收益是零。
3. **D2 的原始动机已失效**：D2 说「entries.json 降为生成投影」的理由是「手写真源易漂」——但 `entries.json` 的 `meta.status` 已经写明「`status` 是人工定档，`khy entry probe` 是机器检活，两者不一致以 probe 为准」。**漂移问题已经用「人工定档 + 机器检活」解决了，不需要再引入一层投影。**

**但 `221` 里有一件东西该保留**：**能力词表**。`221` §3 的 capabilities 词表（每个端声明它消费哪些 core 能力）是 `entries.json` 目前**没有**的维度，而它正是「终端 ↔ core」接线的依据。

**因此本文裁决**：
- `entries.json` = 端矩阵真源（**不动**），**增补** `capabilities` 字段（消费哪些 core 能力）。
- `221` 的能力词表 → 落到 `docs/10_规范/registry/CAPABILITY-VOCAB.json`（新登记件），`entries.json` 引用它。
- `khy.terminal.json` × 7 + `check-manifests.js` → **不建**（本文撤销 D2 的这部分）。
- `221` §0.3 的「`entries.json` 降为投影」→ **作废**，在 221 里标注被本文取代。

### 4.3 裁决二：core 包 vs 097 七核的关系 —— 收编，不废弃

**裁决**：`097` 的七核**不废弃**，但**降格为「职责核心清单」**，编号从「七核两层」改为本文 §3.2 的 **K1–K6**。变更点：

| 097 原项 | 本文处置 | 理由 |
|---|---|---|
| 壳 / 漏斗 / 网关 / 智能体 | → K1 / K2 / K3 / K4，**全部保留** | 实证成立，无争议 |
| 工作流 | → 降为拓展（§3.2 裁决 2） | 单终端内的事，判据不可机判 |
| 记忆 | → 降为拓展（§3.2 裁决 1） | 同上 |
| 拓展契约 | → 并入 K6 | TOOL-002 §1.2 已有裁决 |
| 「主张核」这一层 | → **取消** | 判据是「产品主张塌一角」⇒ 不可证伪 ⇒ 不能当边界用 |

**「主张核」的取消是本文最有价值的一条清理**：它让「核心」从 7 项收到 6 项，且每一项都能被删除判据回答。

### 4.4 裁决三：`ARCH-010` 的位置 —— 退役

`[DESIGN-ARCH-010] 核心架构.md` 是 **2026-09 的产物**，讲的是「受 Alpine 启发的启动分层」，5 层模型里有「微内核层（仓库范围之外）」——而**仓库里现在有 `core/runtime/boot/kernel/`**（实测存在，含 C 内核 + MoonBit 绑定）。它对当前形态的描述已大面积失真。

**裁决**：`ARCH-010` **退役**（标记为历史文档 + 指向本文）。理由：它的标题是「核心架构」，但内容与本文/097/220 全部冲突，且没有任何文档引用它作为真源。**一个叫「核心架构」却与三份核心文档冲突的文档，是「核心理不清」的最大帮凶。**

---

## 5 待人拍板（AI 不代拍）

按 `[DESIGN-ARCH-219]` §16-B 的先例，这几项**会改对外契约或改变已有行为**，必须人明示：

| # | 待拍板 | 为什么 AI 不能定 | 本文倾向 |
|---|---|---|---|
| **P1** | `@khy/core` 的**版本轨道归组**（并 G2 / 单列 G4 / 并 G1） | 版本号是用户判断升级的唯一依据（R-2a / B7）。219 D1 只裁决「本批不并 G2」 | 单列 G4——它有自己的协议版本 `CORE_PROTOCOL_VERSION`，与 ai-backend 的发布节奏不同 |
| **P2** | **独立态多端并存的锁语义**：改锁为按端粒度，还是每端独立 dataHome？ | 改「同一数据家单写者」这个数据安全不变量 | **每端独立 dataHome**（§3.4 已给理由） |
| **P3** | **第二套网关**（`ai-backend` 自带）归并进 core，还是明确豁免为独立网关进程？ | 改既有部署形态 | 豁免 + 明确登记：ai-backend 是**网关服务**，core 是**能力宿主**，两者可同进程但职责分离 |
| **P4** | **`khy.terminal.json` 方案撤销**（§4.2）——是否接受 | 这是对一份已定稿设计稿（D2/221 §6.3）的**反向裁决** | 接受。实物证据充分（0 命中 vs 1 份在用） |
| **P5** | **「工作流」「记忆」降出核心**（§4.3）——是否接受 | 这动的是 `097` 的 `done` 定稿 | 接受。理由是判据不可机判 |
| **P6** | `ARCH-010` 退役（§4.4） | 退役一份 `done` 文档 | 接受 |
| **P7** | 计量收敛的**落盘形态**：单文件 + 跨进程锁，还是按 writerId 分文件 + 读侧合并 | 改数据文件格式（T 档语义 + 备份归属） | 沿用 219 D4 原案，不在本轮重开 |
| **P8** | `apps/suite` 是否进 LAYERS `apps` 释义 | 顶层语义/注册表变更须人批准 | 维持 219 D8 的「须人批准」前置 |

---

## 6 施工路线建议（只列序，不代替 219）

本文**不改** `[DESIGN-ARCH-219]` 的施工总案。以下是**在 219 之上追加的一条收敛线**，理由是：219 的 A 阶段已过（core 包在位），B 阶段（S2–S6）卡在「先做什么」上，而实测显示**最缺的不是搬代码，是先定词**。

| 序 | 动作 | 产出 | 完成判据（机判） |
|---|---|---|---|
| **0** | **本文落地**（含 §4.2–4.4 三条裁决的文档改动） | 097 改写、221 标注、010 退役、索引登记 | 文档评审通过 |
| **1** | **口径对齐**：`entries.json` 增 `capabilities` 字段 + 新建 `CAPABILITY-VOCAB.json` | 终端 ↔ 能力接线表 | `check-core-boundary.js` 能报出「哪端缺哪能力」 |
| **2** | **补文档缺口**：core README「零业务」表述订正；安全内核补进 220 §13.1 | 文档与代码一致 | `check-repo-layout.js` 的 `root-uncatalogued` 不因本次新增变红 |
| **3** | **第二端接入**（选 web/ai-frontend 或 CLI/TUI，先易后难） | 第二条真实消费路径 | 该端 `@khy/core` 引用数 > 0，且 core 边界守卫仍 0 error |
| **4** | **六成员逐块接线**（events → storage → session → capabilities → plugins） | 成员从 pendingMember 变真实实现 | 每个成员的测试从「报 member-pending」变「真实行为」 |
| **5** | **计量收敛**（219 D4） | 单写者 | `metering-dual-writer` 归 0 |
| **6** | **发布面**（B8 + core 档 1） | `npm i @khy/core` 可用 | 第三方空目录 tarball 跑通 attached |

**第 3 步为什么先做「第二端」而不是继续接线**：实测 `check-core-boundary.js` 的 24 项里，最有价值的 3 项（`terminal-cross-reference`/`core-boundary-import`/`core-private-path`）实测全是 **0**——**边界机制已经证明有效**。现在缺的不是守卫，是**第二个真实消费者**。一个消费者证明不了「多终端共享」这个命题。**第二个端接上，「一核心多终端」才第一次成为事实而不是设计。**

---

## 附录 A 术语对照（本文新增词）

| 词 | 含义 | 与既有词的关系 |
|---|---|---|
| **职责核心** | 删掉后多端无法各自活下去的能力（K1–K6） | 097「七核」的收窄版 |
| **共享核心** | `packages/core` 这一个包 | 220 §1.1 的物理核心 |
| **核心 = 职责核心 ∩ 共享面** | 二者的交集 | **本文对「理不清」的正面回答** |
| **主张核** | ~~删掉产品主张塌一角的能力~~ | **本文取消** |
| **接线** | 某端是否经 `CoreHandle` 消费能力 | 220 §13 的机判基准，本文按端清点 |
| **端** | `entries.json` 里的一条目 | 117 的词，本文沿用 |

## 附录 B 复算命令（2026-11-25 实测）

```bash
# 1. core 包存在与测试
ls core/runtime/substrate/platform/packages/core/src
cd core/runtime/substrate/platform/packages/core && node --test "src/**/*.test.js" "test/**/*.test.js"
#   实测：tests 282 / pass 282 / fail 0

# 2. core 边界守卫（S1 观察者，恒 exit 0）
node core/scripts/ci/check-core-boundary.js --json
#   实测：core-boundary-import=0, terminal-cross-reference=0, core-private-path=0,
#        terminal-direct-gateway-import=7, metering-dual-writer=1, metering-unknown-writer=2

# 3. 其余三个守卫
node core/scripts/ci/check-core-derivation.js --json   # exit 0（1 warning: shouldDefer-contradiction）
node core/scripts/ci/check-core-safety.js               # 31 findings（2 high/1 medium/28 low，均 unbounded-cache）
node core/scripts/ci/check-core-layers.js --json        # exit 1（4 error，均为 V0 冷闭包超预算）

# 4. 终端接入实况
git grep -c "@khy/core" -- apps runtime delivery
#   实测：仅 desktop(3) 与 core/runtime/node/backend(3)，其余 0

# 5. 终端清单现状
ls core/entries/entries.json && node -e "console.log(require('./core/entries/entries.json').entries.length)"
#   实测：7 条
find . -name "khy.terminal.json" -not -path "*/node_modules/*"   # 实测：0 命中
ls core/scripts/ci/check-manifests.js                                # 实测：不存在

# 6. 核心包是否在发布面
node -e "console.log(require('./core/works/ship/npm/package.json').files)"
#   实测：["bin/","bundled/","core/scripts/postinstall-compress.js","core/scripts/install/enable-fs-compression.sh"]（无 core）
```

---

## 修订记录

- **2026-11-25 初版**。基于 2026-11-25 仓库实测（core 包 24 文件 / 282 测试全绿；四守卫实跑；全仓 `@khy/core` 引用清点；终端清单 0 命中核实）。产出：核心双侧面定义（§3.2）、终局边界三条（§3.3）、三形态真实状态（§3.4）、差距台账 16 项（§4.1）、三条裁决（§4.2–4.4）、八项待人拍板（§5）。
