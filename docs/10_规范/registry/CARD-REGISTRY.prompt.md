<!-- card-registry-prompt:begin schemaVersion=1 -->
<!-- 生成物：改 CARD-REGISTRY.json 后重跑生成器，勿手改（provenance 见文末）。 -->
<!-- IMPL-STATUS: todo -->
# 卡片输出契约（v1）

终端把工具调用、思考、说明画成实体卡片。卡片由渲染层绘制；你只填内容，不画符号、不写汇总行。

1. 汇总必须遵守注册表摘要模板，且带 breakdown；禁止空计数。
   禁「用了 6 个工具」；要「Read 3 · Bash 2 · Search 1」——逐项拆分，为 0 的项不写。
2. reasoning 里禁止出现卡片控制字符：✓ ✗ • ⚠ ℹ ▸ ▾ → ⋯ ◆ 💭 ⠋⠙⠹⠸
   思考内容用户可见；符号由渲染层加，你加了只会被剥掉。
3. 状态与符号由渲染层决定。
   lifecycle / severity 由系统判定；渲染层本就不读你给的符号——本条是告知，不是边界。
4. 字段归属：卡片行不自己写。
   tool 摘要行由 describeToolLine() / describeGroupLine() 产出，思考折叠行由 buildThinkingSummary()，
   汇总计数由 renderStatsText()，note 说明由 noticeText()；这些行由投影层整行给出。
   你产出的是回复正文、reasoning 内容、skill 的 manifest 字段——不是卡片行。
5. skill 的 v1 产出契约。
   manifest 只声明既有字段 name、description；v1 不新增 triggerReason / keyOutput——
   这两列今日没有任何消费方，写了没人读，且不可信的触发理由比空列更糟。
   可用计量字段：use_count / first_used_at / last_activity_at / state / pinned /
   archived_at / source。
<!-- card-registry schemaVersion=1 -->
# 卡片注册表（id=card-registry version=1.0.0）

渲染序（kind，次序即渲染序）：tool > skill > mcp > error > reasoning > note > task
kind 归一：notice→note，gateway→note，approval→self
lifecycle（六态）：inputStreaming / pendingApproval / running / success / error / cancelled
severity（三档）：ok / notice / error
字形按状态/焦点出现，不得常驻（禁每行都有 ▸）。

## 摘要模板（内容由生产者给出，本表不复制其文案）
- tool：src/cli/toolDisplayLine.js#describeToolLine —— 单次工具调用行
- tool/group：src/cli/toolDisplayLine.js#describeGroupLine —— 连续多工具合并的组行
- reasoning：src/cli/thinkingDuration.js#buildThinkingSummary —— 已提交折叠思考行摘要
- note：src/services/tool/toolOutcomeSeverity.js#noticeText —— 中性说明文本
- task：src/cli/toolExecutionStats.js#renderStatsText —— 结构化汇总计数行
- skill：（无既有生产者：no-existing-producer） —— （v1 无）
- mcp：（无既有生产者：no-existing-producer） —— （v1 无）
- error：（无既有生产者：no-existing-producer） —— （v1 无）

## 降级
- nonTty：非 TTY：不渲染卡片交互层，只输出既有文本行；注册表查询结果不参与非 TTY 路径。
- noColor：去色后信息不丢：字形与文案必须独立成立，颜色仅作增强（toolDisplayLine.js §3 R2 同口径）。
- narrow：窄列：既有 wrapCell.js / utils/text/width.js 已把 OSC 8 当零宽，可依赖；卡片行窄列裁切走既有裁切函数，不新增第二套。
- osc8：始终写入 hyperlink 元数据；terminalCapabilities.js 的 supportsHyperlinks（今日零消费者）由本系统消费；不支持时静默剥离、退化为 text (dim url)、不报错。v1 只服务 markdownLink 这一条既有链接路径，不做卡内链接 helper。

注：本片段只作词汇与指针；摘要文案一律由 producer 点名的既有函数给出。
<!-- card-registry-prompt:end -->

<!-- 以下不注入。注入方只取 card-registry-prompt:begin … card-registry-prompt:end 之间（含两条标记注释）。 -->

- 词汇块的机读头 `<!-- card-registry schemaVersion=N -->` 落在注入区内政策块之后；`cardRegistry.js` 文档里「首行是机读头」指的是该函数**返回值**的首行，不是本文件的首行。按标记切片，别按行号切片。

## 字数预算

注入片段实测 2190 字符，上限 2200。三段分账：

- 词汇块（buildCardPromptFragment 原样输出）1277 / 1300
- 政策块（上面的模型契约）765 / 1000
- 合计 2190 / 2200

计数口径：JS `String.length`（UTF-16 码元）。CJK 与拉丁字母均计 1，代理对计 2，故 💭 计 2。
禁用字形集取自注册表 `vocabulary.glyphs`，按登记序去重；四帧旋转符连写成一串，省 3 个字符位。
预算不是口号：生成脚本对三段各自断言，超限即非零退出、不写文件。
词汇块不可靠措辞压缩——它的文案由 `cardRegistry.js` 决定，改它超出本任务可改清单；注册表长胖时正确动作是先改预算并说明理由，不是偷偷裁内容。

## 逐条理由：为什么必须在提示词里，而不能靠代码强制

1. **禁空计数**——代码只能管投影层自己产出的汇总行（`toolExecutionStats.js` 的 `if (n)` 纪律就在那儿）。你在 reasoning / 回复正文里自由写出的计数，没有任何函数看得见它，也就没人能强制。⇒ 只能进提示词。
2. **reasoning 禁控制字符**——渲染层可以事后剥离，v1 故意不剥，三个理由：(a) 静默改写思考痕迹 = 用户看到的不是模型想的；(b) 剥离集合必须与注册表 `vocabulary.glyphs` 同步，那是第二套锁步，违背「锁步如实收窄」；(c) 成本不对称：提示词一句话 vs 渲染层逐字符替换。⇒ 进提示词。若将来实测模型稳定违规，再在投影层加剥离，并把本条移出提示词。
3. **状态符号归渲染层**——**这一条代码已经强制**：渲染层按 lifecycle/severity 查 `glyphMatrix`，从不读模型给的符号。它在提示词里只是告知，不是安全边界；删掉它错误符号照样不会出现。保留的唯一理由是省 token、避免模型反复尝试控制符号。已按「代码能强制就不进提示词」标注为告知而非禁令。
4. **字段归属**——无法代码强制：模型在自己写的文本里塞一行 "Read 3 files"，投影层分不清那是它写的还是 `describeToolLine()` 产的（同在一条输出流里），只能整行覆盖或都不覆盖。⇒ 必须在源头划界。
5. **skill 契约**——「不渲染 triggerReason / keyOutput」可由 `CcSkillCard` 不消费来强制；但「模型该往 manifest 放什么」没有代码能强制。提示词只负责告诉它这两列没有消费方。

## 装配落点（v1 未接线；本条是给下轮的接线处方，不是已完成的事实）

实测（2026-11-23）：

- `buildCardPromptFragment` **零运行时消费方**：全树 grep 只命中 `src/cli/cardRegistry.js` 自身、`src/cli/cardRegistry.test.js`、`core/scripts/ci/check-card-registry.js`。
- **不改 `src/constants/prompts.js`**（实测 3344 行，已超 arch-debt 基线 3252 达 92 行；任务书到手时记的 3057 行已漂移——本仓正被并发改写，行数以实测为准）：`core/scripts/ci/check-prompt-taxonomy.js` 的 **PTX-100** 会把任何未在 `constants/promptSectionTaxonomy.js` 的 `SECTIONS` 登记的 `_push('<slot>','<id>',…)` 判成 error；**PTX-060** 会因未登记 builder 报 error；**PTX-071** 管 boundary 两侧槽位顺序；**PTX-102** 管静态段的运行时依赖。加一行就要同轮改 taxonomy，超出本任务可改清单，故不加。
- **不改 `src/services/promptAssemblyService.js`**：稳定前缀的失效由 `computeStablePrefixHash` 的 `_STABLE_COMPONENTS` 决定，片段若进前缀而不进哈希输入，改注册表不会 bust 缓存（陈旧片段）。且其实测 `getActiveSkillsCatalog` 在 `core/runtime/node` 全树无定义（`src/services/skills/index.js` 只 re-export 四个 domain 模块），该块恒被 try/catch 吞掉——这条链路本身是死的，不该往上挂。
- **推荐（registry 驱动、零代码改动）**：`src/services/dynamicPromptAssembler.js` 消费的 `core/runtime/node/backend/config/models/style_templates.js` 的 `SECTION_CATALOG`。理由：config 驱动（存盘即生效）；按该模块自身文档只接**动态上下文**、绝不进稳定前缀（零缓存代价）；父门 `KHY_DYNAMIC_PROMPT` 默认关，关闭时 `appendix=''`、拼出的提示词逐字节等于今日（既有门，零新增 `KHY_*`）。代价如实记账：那是个模型适配门而非卡片门，语义不纯；且片段是常量却被每请求重算（成本可忽略）。
- 备选：等 `prompts.js` 出现真正的「registry-driven section」机制再接线；届时需同轮改 `promptSectionTaxonomy.js`，超出 v1 清单，故 v1 只落本文件、不接线。

## Provenance

- 生成器：D:/Portable/3-tmp/gen-card-prompt-fragment/gen.cjs（仓库外一次性脚本，不进仓库、不进 git）
- 生成命令：node D:/Portable/3-tmp/gen-card-prompt-fragment/gen.cjs
- 注册表：docs/10_规范/registry/CARD-REGISTRY.json
- 注册表 sha256：c56acddccdb419b0f848d290845068e4cd29773dfe28111e7f16c1055b4ac209
- 词汇块来源：src/cli/cardRegistry.js#buildCardPromptFragment（输出原样拼入，未改一个字节）
- 注入片段 sha256：94e864e4c81d510902cba65ee728dd2c829a8bef48aaeac4f25b992b304de8f7
- 注入片段 sha256 前 8 位：94e864e4
- 本文件整体 sha256：文件内无法自指，由生成脚本结束时打印（见生成命令输出）。
- 行末形态：LF；编码：UTF-8 无 BOM。
