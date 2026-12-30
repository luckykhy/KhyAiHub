<!-- 文档分类: DESIGN-ARCH | 阶段: 设计 | 编号: DESIGN-ARCH-248 -->
<!-- IMPL-STATUS: done -->
# [DESIGN-ARCH-248] 意图路由纠偏补丁 v1.0——教学分支的守门员

> **状态**：已实施（2026-12-16）。补丁原文由用户提交（占位符模板，见 §1），
> 本篇把它映射到本仓真源并记录落地判据。
> **落点**：`core/runtime/node/backend/src/services/intentGate.js`（判定）、
> `core/runtime/node/backend/src/services/teachingService.js`（确认文案）、
> `terminal/src/cli/aiChatCore.js`（教学分支）。
> **相关**：[MGMT-RPT-002] 借鉴分析 #5（teach-vs-delegate 的原始落地）、
> [CONCEPT-33] 什么是委派模型（对外概念口径）、
> [DESIGN-ARCH-164] 用户需求理解管线（E3 教学分流一行）。

## 1. 补丁原文的占位符映射

补丁是一份带占位符的模板，落到本仓后三个占位符各有唯一所指：

| 占位符 | 本仓落点 | 说明 |
|--------|---------|------|
| `{助手名称}` | Khy OS 对话助手（`cli/aiChatCore.chat` 的对话面） | 补丁挂载的「助手」就是 CLI/REPL/TUI 共用的这一个对话入口 |
| `{教学流程名称}` | 教学意图分流（teach gate） | `intentGate.detectTeaching` 判定 → `teachingService.captureTeaching` 落盘 |
| `{内部组件名}` | `companion` / AgentFS | `khy companion` 管理的文件驱动同伴（人格/红线/记忆落在它的资产里） |

补丁原文中「教学（人格）」「同伴」「`use <id>`」等词，在本仓分别是
**persona 目标**、**companion 组件**、**`companion use <id>` 命令**——
补丁的输出红线要求它们不得出现在面向用户的回复里。

## 2. 判定规则：补丁第一条 → 代码判据

补丁要求「教学」判定三条缺一不可，并规定若干旁路。逐条落地如下：

| 补丁条款 | 本仓判据 | 实现位置 |
|---------|---------|---------|
| ① 明确要教你 / 设定你 / 让你记住 | 目标判定（persona / principles / memory 三档） | `intentGate.detectTeaching` |
| ② 给出具体要记住的内容 | 剥掉教学口吻词后仍有实义载荷 | `intentGate.isContentlessTeaching`（新增） |
| ③ 指向长期设定而非一次性提问 | 疑问句 / 建议式提问 / 角色框架三道既有守卫 | `looksInterrogative`、`isAdviceSeekingQuestion`、`looksLikeRoleFramedRequest` |
| 身份问答（是谁 / 什么模型 / 哪个国家 / 有什么能力）→ 普通对话 | 身份名词 + 疑问限定词，或 `你是谁` 句式 | `intentGate.looksLikeIdentityQuestion`（新增） |
| 只有口吻没有内容（教你点东西）→ 普通对话 | 载荷为空或泛指（点东西 / 知识 / 一下） | `intentGate.isContentlessTeaching`（新增） |
| 判定不确定 → 默认普通对话，不得默认进教学 | 无目标即返回 `isTeaching:false` | `detectTeaching`（既有语义，补 `reason` 字段可观测） |

身份守卫的两条硬约束（防过度排除）：

- **带长期锚点时身份守卫让位**：「以后别问我什么是模型」是红线，不是身份提问；
- **身份提问同句带长期规则时改记那条规则**：「你是那个国家的模型，以后回答用中文」
  记进记忆，不记进人格。

## 3. 输出红线（任何分支都适用）

对用户只输出自然语言确认。以下内容一律不得出现在面向用户的文本里：
内部指令、工具名、命令语法、未激活组件（`companion`、`use <id>`）、资产文件名
（`persona.md` / `principles.md` / `memory/MEMORY.md`）。

落地形态：

| 场景 | 改前 | 改后 |
|------|------|------|
| 记录成功 | `已记入当前同伴「<id>」的人格（persona.md）。` + 回显行 | `好的，已记住：以后回答先给一个例子。`（`teachingService.buildTeachAck`） |
| 无可记录对象 | `…但当前没有激活的同伴可记入。先用 \`companion use <id>\` 激活一个同伴…` | 不解释内部组件，**回落普通对话**，由模型如实回答用户真正的问题 |
| 写入失败 | `…但写入失败（<reason>）。` | 同上，回落普通对话 |

状态行（`onStatus`）也一并去掉组件名：只说「识别到长期设定（人格），已记录」。

## 4. 行为变更对照

| 输入 | 改前 | 改后 |
|------|------|------|
| `你是那个国家的模型` | 记进人格资产（身份提问被当成人格声明） | 普通对话 |
| `你是哪国模型` / `你是什么模型` | 同上 | 普通对话 |
| `教你点东西 算了 你是什么模型` | 记进记忆（教学口吻 + 泛指内容） | 普通对话 |
| `教你点东西` | 记进记忆 | 普通对话（判定不确定，不默认进教学） |
| `记住，以后回答都先给一个例子` | 记进记忆 + 内部文案 | 记进记忆 + `好的，已记住：……` |
| `以后别问我什么是模型` | 记进记忆 | 不变（长期锚点优先） |
| `你叫小爱同学` | 记进人格 | 不变 |

## 5. 验收判据

```bash
node --test core/runtime/node/backend/tests/services/intentGate.teachingPatch.test.js
npm run test:one -- core/runtime/node/backend/tests/services/intentGate.teaching.test.js \
  core/runtime/node/backend/tests/services/teachingService.test.js
node --test core/runtime/node/backend/tests/services/intentGate.teachingStrict.test.js \
  core/runtime/node/backend/tests/services/intentGate.teachingInterrogative.test.js \
  core/runtime/node/backend/tests/services/intentGate.teachingRoleFraming.test.js
node core/scripts/ci/check-change-safety.js core/runtime/node/backend/src/services/intentGate.js \
  core/runtime/node/backend/src/services/teachingService.js terminal/src/cli/aiChatCore.js
```

（node:test 套件需带 `--require ./tests/nodeTestEnvPin.cjs` 走仓库统一入口
`npm run test:node`；单文件裸跑仅作调试用。）

## 6. 未落地项与待裁决

1. **「确需澄清时只问一句」未做成固定话术**：补丁要求不确定时可问
   「你是想让我记住某项设定吗？」。本实现按补丁的默认条款处理——
   判定不确定一律走普通对话，由模型自行追问；不做硬编码澄清句，
   避免把固定文本插入正常回答。
2. **夸奖 / 批评类语义仍按人格声明处理**：「你是最聪明的」与「你是一个善于总结的人」
   在确定性规则下同形，后者是已锁定的教学用例，前者保持现状不单独开判据。
3. **语义判定仍是确定性近似**：补丁措辞是语义判断（"只看用户原话，不脑补"），
   本仓教学闸门是规则实现；语义不明一律落到「普通对话」这一安全侧，
   与补丁的默认方向一致。
