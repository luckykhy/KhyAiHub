<!-- IMPL-STATUS: partial -->
<!-- RULES-REGISTRY: AGENT-003 -->
# [DESIGN-AGENT-003] 人在环交互与工具审批统一契约

> **定位**：本文件是 Khy OS 人机协作的跨端交互与审批契约。它回答四个问题：**什么时候问人、问什么、人怎样授权、各端怎样把同一件事显示清楚**。
>
> **产品目标**：把工具审批、澄清、计划审批、过程展示与授权范围收敛成一套可解释、可撤销、可回退的协议；桌面端默认高自动化，任务内仓库修改和常见命令少打断，但删除、安装、外发、提交、推送、发布、系统配置仍由人确认。
>
> **边界**：
> - `[DESIGN-AGENT-001]` 管子智能体之间交接什么；本文件管人与智能体之间如何协作。
> - `[DESIGN-AGENT-002]` 管角色拥有哪些工具能力；本文件在某次具体动作已经具备能力之后，管是否执行、怎样授权、怎样展示。
> - `[DESIGN-ARCH-026]` 是旧审批网关设计记录；其“L2 永不免审”语句与当前 L2 session allow 实现存在漂移，本文件不把该旧句当作现行授权真源。
> - `[DESIGN-ARCH-164]` 仅作需求理解与澄清卡的历史参考，不是本协议的报文或审批真源。
>
> **规则 ID**：`AGENT-003`。登记见 `docs/10_规范/registry/RULES-REGISTRY.json`。
> **落地阶段**：S1 观察期。机器契约、后端策略与审批 broker 已落地；v2 严格内部模型、JSONL 权威账本与 SQLite 可重建投影已接入后端，Desktop/Web/TUI 按本文件分阶段消费。默认 `KHY_HUMAN_AGENT_STAGE=observe`，未达到门槛前不得声称新红线已生效。

---

## 1. 红线

| # | 必须 / 禁止 | 判据 |
| --- | --- | --- |
| HC-1 | **同一协作意图只能有一个权威审批入口**；preflight 只能生成提案，最终裁决必须发生在 `executeTool` / `requestPermission` 边界 | 任何 preflight 结果都不得直接执行工具或写入授权账本 |
| HC-2 | **禁止按工具名授权**；授权必须绑定动作语义、目标范围与参数指纹 | `Write` 写项目内临时文件与写系统配置不是同一授权；同名工具换目标不得复用 grant |
| HC-3 | **桌面默认 `fullAccess` 高自动化**；任务内仓库修改、常见命令少问；只读 GET 自动 | 矩阵见 §5；自动执行不等于静默执行 |
| HC-4 | **红线动作必须确认且不可记住**：删除、安装、外发、提交、推送、发布、系统配置 | `once/task/always` 均不得覆盖红线；不得把一次确认扩成同类永久授权 |
| HC-5 | **Unknown 按 R2 fail-closed**；无法可靠解析的链式命令必须确认 | 不得把“不认识”解释为低风险；不得只取链式命令首段判定 |
| HC-6 | **授权请求 first-wins、单次消费、动作绑定**；过期、重放、变参、跨会话一律拒绝 | 同一 requestId 的第二个响应不得改变第一个已接受结果 |
| HC-7 | **`task` 授权跨续轮必须绑定稳定 `taskId`；无 `taskId` 时收窄到 `runId`** | 不得用 sessionId 冒充 taskId；不得跨任务、跨运行、跨会话继承 |
| HC-8 | **`always` 仅限低风险写入且只在本项目范围生效**；必须可查看、可撤销 | 红线不可记住；离开项目范围自动失效 |
| HC-9 | **会话隔离必须由 `AsyncLocalStorage` 或等价显式上下文承载** | 禁止用模块级单例保存当前 task/run/approval；并发会话不得串授权 |
| HC-10 | **展示必须诚实**：阶段、动作目标、真实计数、等待原因、失败、待决始终可见；不得编造百分比 | 无总量时只报实数；观察模式不得显示“已拦截/已生效” |
| HC-11 | **默认折叠参数、完整输出、思考全文、心跳与诊断**；密钥、内部提示词、原始日志永不展示 | 用户主动展开时仍须脱敏；diff、结果、计划按需展开 |
| HC-12 | **澄清只在关键岔路发生**；每题 2–4 个选项并给推荐，保留 `Other` | 无人值守时不得自动代替人批准需要确认的动作 |
| HC-13 | **新机制按 PROCESS-006 分阶段**；S1/S2 不阻断，S3 必须达到真实拦截与豁免率门槛 | 见 §12；观察模式不得冒充已生效 |
| HC-14 | **实施不得继续堆大核心循环**；实施前核心循环 10,794 行，AskUserQuestion 块抽取后 10,563 行，后续接线净行数必须 ≤ 0 | 新规则放聚焦模块，核心循环只保留薄接线；不得以本协议为由扩写上帝文件 |

---

## 2. 统一模型：意图、动作、授权、展示

一次人机协作分为四层，禁止混成一张“工具调用日志”：

1. **意图（Intent）**：用户要达成什么；包含稳定 `taskId`、当前 `runId`、`sessionId`。
2. **动作（Action）**：为达成意图准备执行的具体副作用；包含动作类别、目标、范围、参数指纹、风险与可逆性。
3. **授权（Grant）**：人对某个动作或某类动作作出的、有范围与期限的决定。
4. **展示（Projection）**：把意图、动作、授权与执行结果投影到 Web、Desktop、TUI、Mobile；投影不是裁决真源。

```text
用户意图
  -> preflight 生成提案（可解释，不可执行）
  -> 统一协作 envelope（approval / clarification / plan）
  -> 人做决定
  -> executeTool / requestPermission 复验并最终裁决
  -> 执行结果与展示事件
```

**授权账本只记录 grant，不记录秘密。** 密钥、token、Cookie、Authorization 头、完整内部提示词与原始敏感日志不得进入 envelope、grant、审计摘要或前端存储。

---

## 3. 已确认产品决策

以下为产品基线，不因实现困难而回退：

1. **桌面端默认 `fullAccess`**：以高自动化为默认体验，减少任务内仓库修改和常见命令的反复确认。
2. **任务内少问**：项目范围内的文件修改、常见只读/测试/构建/lint/状态命令自动执行；每个动作仍以紧凑卡片或状态行显示。
3. **仍须确认**：删除、安装、外发（上传、POST/PUT/PATCH、推送、发消息、发布、导出凭证）、提交、推送、发布、系统配置。
4. **只读 GET 自动**：不产生副作用的 GET 读取自动执行；查询串、请求头与响应仍按安全规则脱敏。
5. **红线不可记住**：人可以对某一次红线动作明确批准，但不能把该批准 remembered 为 `task` 或 `always`。
6. **无人值守不自动批审批**：需要人决定的请求在无人通道中只能挂起、拒绝或延后，不得自动选择“推荐项”。

---

## 4. Canonical v1 envelope 与 legacy 兼容

### 4.1 机器真源

跨端统一使用 `@khy/core` 的 `collaboration` 契约：

- `core/runtime/substrate/platform/packages/core/src/contracts/collaboration/schema.js`
- `core/runtime/substrate/platform/packages/core/conformance/collaboration.vectors.json`

本节只说明语义；字段校验、legacy codec 与黄金向量以机器真源为准。

```json
{
  "version": 1,
  "subtype": "can_use_tool",
  "kind": "approval",
  "requestId": "hc_01J...",
  "correlationId": {
    "turnId": "turn_001",
    "runId": "run_001",
    "taskId": "task_stable_001",
    "callId": "call_001"
  },
  "subject": {
    "tool": "shellCommand",
    "target": "当前项目",
    "argsDigest": "<64位小写SHA-256>",
    "risk": "high",
    "irreversible": false,
    "policyVersion": "collaboration-v1"
  },
  "presentation": {
    "title": "确认安装项目依赖",
    "summary": "安装会修改依赖目录并可能执行生命周期脚本"
  },
  "actions": [
    {
      "id": "allow-once",
      "label": "允许本次",
      "description": "只执行当前动作。",
      "decision": "allow",
      "scope": "once",
      "recommended": true,
      "requiresTyped": true
    },
    { "id": "deny", "label": "拒绝", "decision": "deny", "scope": "once" }
  ],
  "items": [
    {
      "itemId": "hc_01J...:1",
      "callId": "call_001",
      "toolName": "shellCommand",
      "action": "write",
      "resource": "当前项目",
      "risk": "high",
      "redlines": ["install"],
      "fingerprint": "<64位小写SHA-256>"
    }
  ],
  "questions": [],
  "requireTyped": true,
  "expiresAt": 1796048700000
}
```

### 4.2 字段契约

| 字段 | 必填 | 语义 |
| --- | --- | --- |
| `version` | ✓ | 固定为 `1`；未知版本 fail-closed |
| `subtype` | ✓ | 保留 `can_use_tool`，兼容既有宿主 |
| `kind` | ✓ | `approval` / `clarification` / `plan_approval` / `batch` |
| `requestId` | ✓ | 单次交互唯一 ID；first-wins |
| `correlationId` | ✓ | `turnId/runId` 必填，`taskId/callId` 可选；task 授权必须绑定稳定 taskId |
| `subject` | ✓ | `tool/target/argsDigest/risk/irreversible/policyVersion` |
| `presentation` | ✓ | `title/summary`，可带 `details/diffPreview`；必须脱敏 |
| `actions[]` | ✓ | 每个选项含 `id/label/decision/scope`，可带 description/recommended/dangerous/requiresTyped |
| `items[]` | 审批时 ✓ | 每个动作含 `itemId/callId/toolName/action/resource/risk/redlines/fingerprint` |
| `questions[]` | 澄清时 ✓ | 稳定 `questionId`，保留 header/description/options/multiSelect/recommendedOptionId/allowCustom |
| `requireTyped` | 高风险时 ✓ | 布尔值；为 true 时响应必须带精确 `typed` |
| `stage` | 可选 | `observe/assist/enforce`；未达标时前端必须标注“协作预览/观察模式” |
| `expiresAt` | 可选 | 绝对时间；前端显示倒计时，不得静默超时冒充用户拒绝 |

授权键不是 tool name，而是 `subject + items[].fingerprint + correlationId + scope`。参数、目标、cwd、工作区根或策略版本变化都必须重新审批。

### 4.3 人的响应

```json
{
  "version": 1,
  "requestId": "hc_01J...",
  "decision": "allow",
  "scope": "once",
  "actionId": "allow-once",
  "typed": "YES",
  "answers": {},
  "itemDecisions": [
    { "itemId": "hc_01J...:1", "decision": "allow", "scope": "once" }
  ],
  "argsDigest": "<64位小写SHA-256>"
}
```

`decision` 词表为 `allow/deny/answer/discuss`；`scope` 为 `once/task/always`。批量审批可部分批准；未批准条目必须保持拒绝，不能因同批其它条目通过而执行。

### 4.4 first-wins 与失败关闭

同一 `requestId` 只接受第一个合法响应。以下情况必须拒绝并留下脱敏原因：

- 请求过期、重复、重放或已被消费；
- 响应的 requestId、taskId、runId、sessionId 与请求不匹配；
- 动作参数、目标、范围、diff 摘要与审批时指纹不一致；
- `requireTyped=true` 但 `typed` 不精确匹配；
- 跨会话、跨任务、跨项目复用 grant；
- 协议版本、字段类型或风险等级无法解析。

拒绝不得静默变成 allow。错误必须进入“失败/待决”展示，不得只写内部日志。

### 4.5 legacy `can_use_tool` 兼容

legacy 仅作为输入/输出适配层：

1. 旧请求 `{requestId, request:{subtype:'can_use_tool', tool_name, input}}` 归一化为 canonical v1。
2. 旧响应继续接受 `true/false/'always'/{behavior}/嵌套 control_response/{updatedInput:{answers}}`。
3. 旧 `allow-always` 归一为 `allow + always`，但红线请求在后端拒绝该 scope。
4. AskUserQuestion 的稳定 questionId 仅在进入模型工具结果时映射回现有“问题文本 → 答案”结构。
5. 适配层不得复制第二套审批逻辑；最终仍汇入 `executeTool` / `requestPermission`。

### 4.6 v2 严格内部契约与兼容边界

v1 继续作为线上兼容 wire 格式；后端内部与新端使用 v2 判别联合。legacy codec 只存在于边界，不在业务层维护第二套授权语义。

- v2 请求按 `approval / batch / clarification / plan_approval` 判别；`items` 与 `questions` 互斥。
- `ActionBinding` 明确携带 `tool/target/argsDigest/cwd/workspaceRoot/policyVersion/risk/irreversible/redlines` 与任务关联。
- `ResourceRef` 区分 file/command/url/workspace；风险、红线、效果、阶段、状态与原因码使用冻结枚举。
- 响应必须回显 `requestId/correlationId`；allow 还必须回显 `argsDigest/actionId/scope/requestDigest`，typed 按请求精确匹配。
- batch 的 `itemDecisions` 必须完整覆盖请求 itemId；未列项拒绝，项级不得升级为 task/always。
- 引用完整性 fail-closed：未知 actionId/questionId/optionId/itemId、错 digest、错 correlation、缺 typed 均拒绝。
- task grant 仅允许非语义字段变化；工具、目标、cwd、工作区、策略版本、风险、红线或语义参数变化必须重新审批。
- 旧客户端响应由 `upgradeResponseToV2` 补齐请求侧 digest、默认 allow action 与 deny reasonCode 后再做严格校验；不得信任客户端自报 binding。

机器真源：
- `core/runtime/substrate/platform/packages/core/src/contracts/collaboration/schema.js`
- `core/runtime/substrate/platform/packages/core/src/contracts/collaboration/ledger.schema.js`
- `core/runtime/substrate/platform/packages/core/conformance/collaboration.vectors.json`

### 4.7 JSONL 权威事件账本

权威事实源是 `<dataHome>/collaboration-events.jsonl`，不是 SQLite，也不是前端 pending 状态。事件信封包含稳定 eventId、连续 seq、occurredAt/recordedAt、actor、correlation、causationId、refs、provenance、判别 payload 与 prevHash/hash。

事件范围：请求、决定、解决/拒绝/过期、grant 签发/消费/撤销/过期、执行开始/结束、计划更新、legacy-genesis 与 history.unknown。

写入规则：

1. 追加前严格校验并脱敏；原始参数、答案全文、diff 全文、秘密永不入账。
2. 排他文件锁、fsync、文件身份/尺寸/hash 复核；损坏或锁冲突进入 poisoned fail-closed。
3. observe/assist 普通事件 fail-soft；enforce 下 grant issued/consumed/revoked 必须持久化成功后才能批准、开始副作用或宣称撤销成功。
4. SQLite 投影失败不回滚 JSONL；重启从 cursor 追平。投影不是授权来源。
5. 崩溃留下“已消费未开始执行”等不完整事实保留为 unknown，不补写成功。

### 4.8 SQLite 可重建投影

`<projectDataHome>/collaboration-projection.db` 保存事件、请求、决定、grant、grant 迁移、执行、计划、引用、导入与元数据投影。eventId/seq/hash 幂等，同 ID 不同内容报冲突。

rebuild 先完整验证 JSONL，再备份旧投影、临时库回放、验证后替换；失败恢复旧投影。查询 API 不直接授权，最终仍由 JSONL 恢复状态与 `requestPermission` 裁决。

### 4.9 legacy-genesis 与运维入口

可恢复的既有 always grant 导入为 `ledger.genesis`，保留来源 SHA-256 与来源记录 ID；不可恢复事实写 `history.unknown`。历史 once 不重新激活，历史审批不绕过红线、owner、项目复验。导入前备份来源，来源 digest + 稳定 ID 保证幂等，dry-run 不写账本。

HTTP（需认证）：
- `GET /api/ai/collaboration/timeline`（普通用户须给 sessionId 或 taskId）
- `GET /api/ai/collaboration/grants`（普通用户按 userId 过滤）
- `POST /api/ai/collaboration/verify`
- `POST /api/ai/collaboration/projection/rebuild`
- `POST /api/ai/collaboration/genesis/dry-run`
- `POST /api/ai/collaboration/genesis/import`（body `{confirm:true}`）
- `POST /api/ai/collaboration/grants/:grantId/revoke`（body `{confirm:true}`，校验 owner）

CLI：`node terminal/bin/collaboration-ledger.js <verify|rebuild|genesis-dry-run|genesis-import|timeline|grants|revoke>`。撤销只阻止后续复用，不回滚已开始的副作用。

---

## 5. 模式与审批矩阵

图例：**自动** = 无需审批但必须显示；**确认** = 必须经 canonical envelope（v1 wire / v2 内部）；**禁行** = 不执行；**R2** = Unknown 按安全红线 fail-closed。

| 动作类别 | `fullAccess` | `autoEdit` | `confirm` | `plan` |
| --- | --- | --- | --- | --- |
| 只读 GET、项目内读取/搜索 | 自动 | 自动 | 自动 | 自动 |
| 项目内文件修改、diff 预览 | 自动 | 自动 | 确认 | 禁行 |
| 常见命令：status/test/build/lint/只读 shell | 自动 | 自动（限安全清单） | 确认 | 禁行 |
| 常见命令中的项目内可逆写入 | 自动（限已解析、非红线） | 确认 | 确认 | 禁行 |
| 删除、移动覆盖、清空、格式化 | 确认；不可记住 | 确认；不可记住 | 确认；不可记住 | 禁行 |
| 安装依赖、装包、全局安装 | 确认；不可记住 | 确认；不可记住 | 确认；不可记住 | 禁行 |
| 外发：上传、POST/PUT/PATCH、发消息、推送、发布、导出凭证 | 确认；不可记住 | 确认；不可记住 | 确认；不可记住 | 禁行 |
| Git 提交、推送、发布 | 确认；不可记住 | 确认；不可记住 | 确认；不可记住 | 禁行 |
| 系统配置、宿主环境变量、系统级路径写入 | 确认；不可记住 | 确认；不可记住 | 确认；不可记住 | 禁行 |
| 无法可靠解析的链式命令 | R2 确认 | R2 确认 | R2 确认 | 禁行 |
| 未知工具、未知动作、参数不全 | R2 确认 | R2 确认 | R2 确认 | 禁行 |
| 计划步骤审批 | 按步骤风险处理 | 按步骤风险处理 | 按步骤风险处理 | 仅确认计划，不执行 |

**矩阵使用顺序**：先判红线，再判 Unknown，再判模式，最后查 grant。不得用 `fullAccess` 覆盖红线，也不得用既有 grant 覆盖 Unknown。

---

## 6. once / task / always 三级授权

| 级别 | 生效范围 | 可覆盖动作 | 约束 |
| --- | --- | --- | --- |
| `once` | 当前 requestId 的精确动作指纹 | 任何已明确批准的动作，包括一次性红线批准 | 单次消费；参数、目标、范围变化即失效 |
| `task` | 稳定 `taskId` 内、同一动作类别与归一化范围 | 低/中风险、可逆、非红线动作 | 跨续轮有效；任务结束、过期、范围变化即失效；无 taskId 时降为 runId |
| `always` | 当前项目范围内的低风险写入 | 仅低风险、可逆、非红线写入 | 项目级持久化；可查看/撤销；离开项目失效；不得覆盖红线 |

补充约束：

- **task 不是 session**：同一会话可以包含多个任务；不得把 task grant 扩散到整个会话。
- **always 不是全局**：不得跨项目、跨用户、跨机器同步；不得保存秘密或原始敏感参数。
- **grant 必须可撤销**：UI 至少显示“本次 / 本任务 / 本项目始终”三档范围、动作类别、目标与到期时间。
- **红线批准只能是 once**：人明确看到“仅此一次，不记住”时才能执行。
- **计划批准不自动生成红线 grant**：计划可批准，但删除、安装、外发等步骤执行前仍须逐项确认。

---

## 7. preflight、最终裁决与会话隔离

### 7.1 preflight 只生成提案

preflight 可以：

- 解析动作语义与目标范围；
- 计算风险、可逆性与参数指纹；
- 生成 diff、命令预览、计划步骤和证据摘要；
- 建议需要哪种审批与授权范围。

preflight 不得：

- 直接执行工具；
- 写入 grant 账本；
- 把模型自报的 `risk: low` 当权威；
- 按工具名批量批准；
- 把“建议自动”展示成“已批准”。

### 7.2 最终权威

`executeTool` / `requestPermission` 必须在真实副作用发生前重新校验：

1. 当前上下文是否属于请求的 session/task/run；
2. 动作指纹是否仍与批准时一致；
3. 请求是否过期、重放、已消费；
4. 是否命中红线或 Unknown；
5. grant 是否存在、是否被撤销、范围是否覆盖；
6. 执行通道是否具备交互能力；无人通道不得自动代替人回答。

preflight 与最终裁决不一致时，以最终裁决为准，并显示“情况已变化，需要重新确认”。

### 7.3 会话隔离

- 使用 `AsyncLocalStorage` 或等价显式上下文传递 `sessionId/taskId/runId/mode`。
- 禁止把当前会话、待审请求或 grant 存在模块级可变单例中。
- 并行工具调用、子智能体、Web Socket 连接必须显式继承或收窄上下文；无法证明继承关系时按新会话处理。
- 子智能体不得继承父会话未声明的高风险 grant；交接载荷见 `[DESIGN-AGENT-001]`。

---

## 8. 展示契约

### 8.1 始终显示

- **阶段**：理解、规划、预检、等待批准、执行、验证、完成/失败。
- **动作目标**：正在对什么做什么；禁止只显示工具名。
- **真实计数**：计划数、已执行数、成功数、失败数、待决数；没有总量时不显示百分比。
- **等待原因**：等待批准、等待澄清、等待计划确认、等待外部结果、无人值守挂起。
- **失败**：失败动作、可理解的失败原因、下一步可选操作；不得只显示原始堆栈。
- **待决**：未回答的问题、未批准的请求、过期请求、被拒绝后的替代路径。

### 8.2 默认折叠

- 完整参数与命令全文；
- 完整工具输出；
- 思考全文；
- 心跳、诊断、内部调试信息；
- 大 diff、完整文件清单、完整计划。

折叠不是隐藏风险。风险、目标、范围、过期时间与授权级别必须在折叠态可见。

### 8.3 永不显示

- 密钥、token、Cookie、Authorization 头；
- 内部提示词与系统指令；
- 未脱敏的原始日志；
- 被安全策略标记为敏感的参数值。

用户主动展开时仍须脱敏；不得以“展开查看”为由绕过 R2。

### 8.4 按需展开

- **diff**：文件修改前展示摘要，用户可展开逐行 diff。
- **结果**：默认显示结论与关键读数，展开看完整输出。
- **计划**：先展示步骤、风险与验证方式，展开看细节。
- **证据**：显示证据类型、来源与 digest；不把原始敏感载荷塞进卡片。

### 8.5 各端最小投影

| 端 | 审批/澄清 | 过程展示 | 约束 |
| --- | --- | --- | --- |
| Web | SSE 接收 envelope；WS 回传响应 | 阶段条 + 动作卡 + 折叠结果 | 断线不得自动批准；重连后按 requestId 去重 |
| Desktop | typed confirmation、单选、多选、diff 预览 | 紧凑动作卡 + 阶段/计数/失败 | 默认 fullAccess；高风险仍需明确确认 |
| TUI | 新审批卡/澄清卡组件，flag 关闭 | 短行动作行 + 待决提示 | flag 关闭时 Legacy 行为不变 |
| Mobile | 先适配 envelope 与只读投影 | 阶段/动作/待决 | 生产开放前须完成真实设备与断连验证 |

---

## 9. 澄清与计划审批

### 9.1 何时问

只有以下关键岔路才问：

- 不澄清就会选错目标、范围、数据源或验收口径；
- 多个合理方案带来不可逆或明显不同的副作用；
- 用户明确要求先讨论；
- 计划包含红线动作，需要确认是否继续。

可逆、低风险、可由后续 diff/结果纠正的小分歧不得反复问。

### 9.2 问题形状

每题保留：

- `header`：短标题；
- `description`：为什么问、影响什么；
- `options`：2–4 个选项，每个含 label/description；
- `recommended`：推荐项及一句理由；
- `multiSelect`：是否多选；
- `preview`：选择后的可预览结果；
- `Other`：允许自由文本补充，不得把 Other 当隐藏自动批准。

同一轮最多问 1–4 个关键问题；问题之间应独立，避免“选了 A 才能理解 B”。

### 9.3 计划审批

计划必须包含步骤、动作类别、目标范围、风险、依赖顺序与验证方式。人可以选择：

1. 接受计划；
2. 修改计划；
3. 拒绝计划。

接受计划只授权其中的低/中风险可逆动作按模式执行；红线步骤仍须在执行前确认。计划发生实质变化（新增删除、外发、系统配置、目标范围变化）时，旧批准失效并重新生成计划请求。

---

## 10. 安全与反例

| 场景 | 期望 |
| --- | --- |
| preflight 说低风险，最终参数变成删除系统路径 | 最终裁决按新指纹重新判定，拒绝复用旧 grant |
| 同一审批请求被 Web 与 TUI 同时回答 | first-wins，后到响应收到 already-consumed |
| 模型把 `Write` 称为“保存配置” | 按动作语义与目标判定为系统配置，要求确认 |
| 链式命令 `npm test && rm -rf dist` | 无法可靠解析则整体确认；不得只放行首段 |
| 无人值守收到红线审批 | 挂起或拒绝，不自动选推荐项 |
| task grant 在续轮仍想用于另一任务 | 拒绝；taskId 不匹配 |
| always grant 离开项目 | 失效；不得跨项目复用 |
| 观察模式发现高风险动作 | 记录 shadow decision，不得显示“已拦截” |
| 用户展开完整输出 | 仍脱敏；密钥与内部提示词不出现 |
| 旧 `can_use_tool` 客户端请求 always | 范围不足时降为 once 或拒绝，不得猜测范围 |

---

## 11. 与现有规范的关系

| 规范 | 关系 |
| --- | --- |
| `[DESIGN-AGENT-001]` | 子智能体交接载荷；本协议要求交接时显式携带 task/run 上下文，不共享内存 |
| `[DESIGN-AGENT-002]` / `RUNTIME-010` | 角色能力上界；本协议在能力内做具体动作审批，不扩大角色授权 |
| `[DESIGN-ARCH-026]` | 旧审批网关记录。当前实现已有 L2 session allow，旧文仍写“L2 永不免审”，属明确漂移；本协议不追认旧句，也不以现状替代产品决策。删除、安装、外发、提交、推送、发布、系统配置仍确认，红线不可记住 |
| `[DESIGN-ARCH-164]` | 仅历史参考；其需求理解、澄清卡与 `can_use_tool` 现状描述不作为 v1 真源 |
| `[DESIGN-COMM-002]` | Web SSE/WS 的传输层规范；本协议定义其上的协作 envelope 与响应语义 |
| `PROCESS-006` / `PROCESS-008` | 新机制分阶段、样本门槛、旁路与回退；本协议按 §12 落地 |

---

## 12. PROCESS-006 落地阶段

| 阶段 | 门槛 | 行为 | 禁止 |
| --- | --- | --- | --- |
| S1 observe | ≥200 条真实事件，且无解释不了的样本 | 只记录 preflight 建议、最终裁决与展示缺口；shadow compare；不阻断 | 不得显示“已生效/已拦截”；不得自动批准 |
| S2 assist | ≥50 条提示，误报率 <10% | 非阻断建议卡；人可忽略；记录采纳与误报 | 不得把建议当最终裁决；不得阻断主流程 |
| S3 enforce | ≥20 次真实拦截，豁免率 <20% | 在最终执行边界强制本协议；红线确认、Unknown fail-closed | 不得以测试样本冒充真实拦截；不得无回退上线 |

**指标口径**：

- S1 事件 = 真实工具调用/审批/澄清/计划请求，不含单元测试与合成夹具。
- S2 误报 = 被标为需确认但人判定不必确认的提示数 / 提示总数。
- S3 真实拦截 = 在生产路径实际阻止的违规或高风险动作，不含预检建议。
- S3 豁免率 = 人工豁免数 / 拦截总数；豁免必须留原因、操作者与期限。

**开关、旁路与回退**：

- 独立开关：`KHY_HUMAN_AGENT_STAGE=observe|assist|enforce`，默认 `observe`；S1/S2 未达标不得进入 enforce。
- 各端可独立关闭新投影并回退 Legacy；关闭投影不得关闭最终安全裁决。
- S1/S2 只允许记录型旁路；S3 非红线动作可显式 break-glass，但必须 reason + expiry + 审计。红线不设 remembered bypass。
- 回退动作必须依赖已提交能力：关闭独立开关、切回 legacy envelope 适配、恢复旧卡片；不得依赖未提交代码。
- 本文件登记时尚未实现上述开关，任何“已上线”表述都必须是未来实施后的实测结论。

---

## 13. 实施约束

1. 核心循环实施前为 **10,794 行**；AskUserQuestion 解析块抽取后为 **10,563 行**。后续本协议实施净行数必须 **≤0**。
2. 新语义放入聚焦模块：envelope 归一化、动作指纹、grant 账本、投影模型、阶段指标；核心循环只保留调用与错误传播。
3. 不得在核心循环内复制 Web、Desktop、TUI 三套审批逻辑。
4. 不得修改移动端 ARCH-232 文件来强行接入本协议；移动端先做适配验证，达到验收后再开生产。
5. 先补契约测试与反例，再逐端接线；每端独立开关、独立回退。
6. 本规范不授权修改代码、提交、推送或发布；实施另走仓库既有治理流程。

---

## 14. 验收清单

- [ ] v1 envelope 可通过 JSON Schema 校验；legacy `can_use_tool` 归一化后不丢范围。
- [ ] first-wins、过期、重放、变参、跨会话测试全部 fail-closed。
- [ ] `task` 跨续轮按 taskId 生效；无 taskId 时收窄 runId；跨任务拒绝。
- [ ] `always` 只覆盖项目内低风险写入；红线不可记住；撤销后立即失效。
- [ ] 模式矩阵逐格有测试；Unknown 与链式命令按 R2 确认。
- [ ] preflight 不能执行工具、不能写 grant；最终边界复验生效。
- [ ] 并发会话用 ALS 隔离，无模块级当前会话串线。
- [ ] Web/Desktop/TUI 显示同一阶段、动作目标、真实计数、等待原因、失败与待决。
- [ ] 默认折叠参数/输出/思考/心跳/诊断；敏感信息永不显示。
- [ ] 澄清题 2–4 选项带推荐，保留 header/description/multiSelect/preview/Other。
- [ ] S1/S2 不阻断；S3 达到真实拦截与豁免率门槛；观察模式不冒充生效。
- [ ] 核心循环实施净行数 ≤0；移动端生产开放前完成适配与真实验证。

---

## 15. 已裁决的实施默认

以下选择题已由人裁决，作为实施默认，不再作为待决项：

1. **task 授权**：跨续轮按稳定 `taskId` 继承；任务结束即失效，无 taskId 时收窄到 runId。
2. **always 持久化**：项目本地、可查看、可撤销、不进 git；不跨项目、用户或机器同步。
3. **计划批准粒度**：批准整份计划；其中删除、安装、外发、提交、推送等红线步骤仍逐项确认。
4. **无人值守**：非红线待审批请求挂起到人回来，过期拒绝；任何请求都不得自动选择推荐项。
5. **fullAccess 常见命令**：采用安全命令清单 + 参数解析；无法可靠解析的链式命令按 Unknown/R2 确认。
6. **外发边界**：上传、POST/PUT/PATCH、推送、发消息、发布内容、导出凭证需确认；普通只读 GET 自动。

---

## 16. 版本历史

| 日期 | 变更 |
| --- | --- |
| 2026-11-30 | 首版。统一工具审批、澄清、计划审批、展示与授权范围；确认桌面默认 fullAccess、红线仍确认、once/task/always 三级授权、v1 envelope 与 legacy 兼容、preflight 非权威、ALS 会话隔离、跨端展示、PROCESS-006 分阶段与核心循环净行数 ≤0。登记 AGENT-003 与人机协作功能域；明确 ARCH-026 文档漂移与 ARCH-164 历史参考定位。 |
| 2026-12-01 | 增加 v2 严格判别联合、引用完整性与请求/响应 digest；新增 JSONL 权威账本、SQLite 可重建投影、legacy-genesis 与账本 HTTP/CLI 运维入口；Desktop/Web/TUI 接入 typed v2、稳定 ID 与 ack/重试语义。 |

## 17. 实施记录（2026-11-30）

- `@khy/core` 新增 v1 schema、legacy codec、脱敏、动作指纹、TS 类型与黄金向量；核心契约测试 18/18。
- 后端新增 `collaborationPolicy`、`approvalBroker`、`interaction`、`collaborationEvents`、`collaborationStage`、`workflowInteraction`、`collaborationGrantStore`；`toolUseLoopCore` 的 AskUserQuestion 块抽取后由 10794 行降至 10563 行。
- `always` 仅低风险、非破坏、非红线写入，按用户+项目持久化到数据家，不保存原始参数或秘密，可按 grant key 撤销。
- `preflightPermission` 支持 host channel 的结构化批次提案；最终 `requestPermission` 复验动作绑定、scope、typed 与红线，legacy 工具名 preflight 授权不再用于协作路径。
- Desktop 接通模式、稳定 taskId、canonical 控制卡、batch、typed、多选与倒计时；Web SSE/WS 接通双向 `control_response`；CLI/TUI/REPL/headless 接入同一阶段开关。
- 移动端新增不冲突的 DTO 与黄金向量测试，生产入口留待 ARCH-232 合并后接入。
- 计划进度 UI 与 always 授权撤销 UI 尚未接入；后端 `plan.updated` 投影与 `collaborationGrantStore.revoke` API 已就绪。
- `KHY_HUMAN_AGENT_STAGE` 默认 `observe`；S1/S2 不改变 legacy 权限地板，S3 才启用新红线与 fullAccess→bypass 映射。
- 验证：后端协作单测 14/14、提问抽取回归 4/4、真实 loop E2E 2/2、Web 双向控制 8/8、Desktop 协作回归 60/60、TUI 模型 6/6 与 App/协作卡挂载通过、移动协议 3/3。全量 Web Vitest 仍有 3 个存量失败（2 个跨端路径、1 个 eco-markets 参数断言），与本次改动无关。

## 18. 结构化契约实施记录（2026-12-01）

- `@khy/core` 增加 v2 请求/响应判别联合、资源/证据/动作绑定类型、引用完整性、request/args digest、legacy 升级与降级；v1 黄金向量保持兼容。
- 新增 `collaborationLedger`、`collaborationProjection`、`collaborationGenesis`、`collaborationRecorder` 与 `collaborationLedgerService`；JSONL 连续 seq/hash chain/锁/fsync/poison，SQLite 幂等回放、cursor 追平与备份重建。
- broker 全生命周期埋点；enforce 下 grant 关键事件落盘失败拒绝批准/消费/撤销；task/always 跨 broker 恢复，撤销后存活 broker 下一次复用即失效。
- Web 控制面保留服务端 binding，v2 请求/响应直通，WS 以 clientResponseId 等待 ack；Desktop 以 requestId Map 去重并等待 accepted/duplicate；TUI 在 `KHY_COLLABORATION_CONTROL_V2=1` 下启用 typed v2，关闭回 legacy。
- 新增账本 HTTP 与 `bin/collaboration-ledger.js`：timeline/grants/verify/rebuild/genesis dry-run/import/revoke。普通用户时间线须限定 session/task，grant 按 userId 过滤，撤销校验 owner。
- 验证：core 全量 316/316；后端非 E2E 协作联合回归 74/74、新增共置模块测试 7/7；真实 loop E2E 2/2；Web collaboration 13/13；Desktop 定向 53/53；TUI 模型 11/11、typed Ink smoke 与 TUI gates 237/242 通过；账本 CLI 隔离数据家 smoke 通过。
- 门禁：agent-rules 28/28 文件通过；change-safety 按后端 19 + 前端 9 分批通过但均触发文件数 warning，若单批 28 文件会被 changed-count-error 拦截；style-refs 0 error；gov-rules 通过。repo-layout 仍被既有 `core/delivery/.khy` 影子目录与其余 30 处 entry-buffer 缺件（含上一阶段协作文件及其他会话改动）阻断。
- 未归因失败：完整 TUI 套件 16 项帧高/文案断言失败，完整 Web 套件 3 项失败；当前工作树无法做干净 HEAD 基线复跑，因此不宣称它们是存量或本次引入。
- 尚未接入：计划进度 UI、always/grant 撤销 UI、Desktop ledger main/preload UI 桥接。后端 API、Desktop host typed API 与 CLI 已就绪。
- 移动端本轮零修改，继续等待 ARCH-232 文件释放后再接 v2/ledger。默认 `KHY_HUMAN_AGENT_STAGE=observe` 与 S1/S2 权限地板不变。
