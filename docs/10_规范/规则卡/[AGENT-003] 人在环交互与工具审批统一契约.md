---
name: 人在环交互与工具审批统一契约
id: AGENT-003
domain: RUNTIME
nature: 约束为主，兼权力与福利
scope: "跨 Web、Desktop、TUI、Mobile 的人机协作投影与最终执行边界：v1 兼容/v2 严格工具审批、澄清、计划审批、once/task/always 授权、legacy can_use_tool 适配、preflight 提案、会话隔离、JSONL 权威账本、SQLite 可重建投影与过程展示"
priority: P1
trigger: "生成或修改工具审批、澄清或计划请求时；签发/消费/撤销 once/task/always 授权时；接入跨端协作 envelope 或展示事件时；实施 preflight 与最终裁决接线时；修改协作 JSONL 账本、SQLite 投影、legacy-genesis 或账本运维入口时"
constraint: "桌面默认 fullAccess，任务内项目修改与常见命令少问，只读 GET 自动；删除、安装、外发（上传/POST/PUT/PATCH/推送/发消息/发布/导出凭证）、提交、推送、发布、系统配置仍确认且不可记住。授权分 once/task/always：task 跨续轮按稳定 taskId，无 taskId 收窄 runId；always 仅低风险写入且限本项目，可撤销；红线不可记住。统一使用 @khy/core collaboration：v1 wire 保持兼容，v2 判别联合作为后端内部与新端契约，legacy codec 只在边界转换；v2 allow 必须绑定 actionId/argsDigest/requestDigest/correlation，batch itemDecisions 完整覆盖，引用完整性 fail-closed。JSONL 是唯一权威事实源，SQLite 仅可重建投影；原始参数、答案全文、diff 全文与秘密不入账，enforce 下 grant 关键事件落盘失败必须拒绝。legacy-genesis 只恢复可验证事实，不可恢复信息标记 unknown。请求必须 first-wins、单次消费、动作绑定；过期、重放、变参、跨会话 fail-closed。preflight 只生成提案，executeTool/requestPermission 为最终权威；禁止按工具名授权。Unknown 按 R2 fail-closed，链式命令无法可靠解析则确认。会话隔离必须用 AsyncLocalStorage 或等价显式上下文，禁止模块级当前会话单例。展示始终给阶段/动作目标/真实计数/等待原因/失败/待决，默认折叠参数/完整输出/思考全文/心跳/诊断，永不显示密钥/内部提示词/原始日志，不编百分比。澄清只在关键岔路问，2-4 选项带推荐并保留 Other；无人值守不得自动批审批。新机制按 PROCESS-006 从 S1 起，观察模式不得冒充已生效。实施净行数<=0，不得继续堆高核心循环（AskUserQuestion 块抽取后 10563 行）。"
grants: "授权桌面 fullAccess 对项目内低/中风险可逆动作与已解析常见命令自动执行，无需逐次审批；授权用户按 once/task/always 明确授予范围，并按项目撤销 always；授权维护者按 PROCESS-006 样本门槛逐阶升档。边界：本规则不授予任何红线 remembered 授权，不授权 preflight 直接执行，不授权跨项目/跨会话复用 grant。"
benefit: "把“什么时候打断人”从各端各自为政收敛为同一矩阵与报文，既保留桌面高自动化，又让红线可解释、可审计、可回退；同时消除 preflight 与执行边界双权威、按工具名泛化授权、并发会话串线、观察模式冒充生效等高风险歧义。v2 严格契约与 JSONL 权威账本进一步提供可校验、可回放、可重建的结构化事实，SQLite 与前端投影均不成为授权真源。"
exception: "非拦截型纯文档、纯记录、纯查询不适用阶段拦截要求；存量 legacy 客户端可降级为单次审批，但不得猜测范围或 remembered 授权；紧急安全修补按 PROCESS-006 例外补记样本，但红线仍不可记住。"
version: "1.1.0 (2026-12-01)"
status: active
ssot: "docs/10_规范/其它规范/[DESIGN-AGENT-003] 人在环交互与工具审批统一契约.md"
formerly: 无
owner: governance-team
---

# [AGENT-003] 人在环交互与工具审批统一契约

<!-- RULES-REGISTRY: AGENT-003 -->

> **规则卡** · 格式依据 [MGMT-STD-008] §1（frontmatter 14 字段 + 六小节）。
>
> **字段真源**是 `docs/10_规范/registry/RULES-REGISTRY.json`（GOV-TOOL-006 校验），
> 本文件由 `node core/scripts/docs/gen-rules-cards.js` 生成，**禁止手改**（同 [MGMT-STD-007] R6 对 .html 孪生件的约束）。
> 正文原文在 `ssot` 指向的位置：docs/10_规范/其它规范/[DESIGN-AGENT-003] 人在环交互与工具审批统一契约.md。

## 约束

桌面默认 fullAccess，任务内项目修改与常见命令少问，只读 GET 自动；删除、安装、外发（上传/POST/PUT/PATCH/推送/发消息/发布/导出凭证）、提交、推送、发布、系统配置仍确认且不可记住。授权分 once/task/always：task 跨续轮按稳定 taskId，无 taskId 收窄 runId；always 仅低风险写入且限本项目，可撤销；红线不可记住。统一使用 @khy/core collaboration：v1 wire 保持兼容，v2 判别联合作为后端内部与新端契约，legacy codec 只在边界转换；v2 allow 必须绑定 actionId/argsDigest/requestDigest/correlation，batch itemDecisions 完整覆盖，引用完整性 fail-closed。JSONL 是唯一权威事实源，SQLite 仅可重建投影；原始参数、答案全文、diff 全文与秘密不入账，enforce 下 grant 关键事件落盘失败必须拒绝。legacy-genesis 只恢复可验证事实，不可恢复信息标记 unknown。请求必须 first-wins、单次消费、动作绑定；过期、重放、变参、跨会话 fail-closed。preflight 只生成提案，executeTool/requestPermission 为最终权威；禁止按工具名授权。Unknown 按 R2 fail-closed，链式命令无法可靠解析则确认。会话隔离必须用 AsyncLocalStorage 或等价显式上下文，禁止模块级当前会话单例。展示始终给阶段/动作目标/真实计数/等待原因/失败/待决，默认折叠参数/完整输出/思考全文/心跳/诊断，永不显示密钥/内部提示词/原始日志，不编百分比。澄清只在关键岔路问，2-4 选项带推荐并保留 Other；无人值守不得自动批审批。新机制按 PROCESS-006 从 S1 起，观察模式不得冒充已生效。实施净行数<=0，不得继续堆高核心循环（AskUserQuestion 块抽取后 10563 行）。

## 授予权力

授权桌面 fullAccess 对项目内低/中风险可逆动作与已解析常见命令自动执行，无需逐次审批；授权用户按 once/task/always 明确授予范围，并按项目撤销 always；授权维护者按 PROCESS-006 样本门槛逐阶升档。边界：本规则不授予任何红线 remembered 授权，不授权 preflight 直接执行，不授权跨项目/跨会话复用 grant。

## 提供福利

把“什么时候打断人”从各端各自为政收敛为同一矩阵与报文，既保留桌面高自动化，又让红线可解释、可审计、可回退；同时消除 preflight 与执行边界双权威、按工具名泛化授权、并发会话串线、观察模式冒充生效等高风险歧义。v2 严格契约与 JSONL 权威账本进一步提供可校验、可回放、可重建的结构化事实，SQLite 与前端投影均不成为授权真源。

## 反例

见 `ssot` 指向的真源原文；本卡不复制反例，以免与真源漂移。

## 校验方式

人工评审（该规则暂无机械守卫）

## 例外

非拦截型纯文档、纯记录、纯查询不适用阶段拦截要求；存量 legacy 客户端可降级为单次审批，但不得猜测范围或 remembered 授权；紧急安全修补按 PROCESS-006 例外补记样本，但红线仍不可记住。

## 版本记录

- 1.1.0 (2026-12-01) 初版 / 迁移自 无
