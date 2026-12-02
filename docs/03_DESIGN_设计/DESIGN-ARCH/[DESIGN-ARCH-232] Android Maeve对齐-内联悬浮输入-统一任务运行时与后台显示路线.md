<!-- 文档分类: DESIGN-ARCH-232 | 阶段: 设计 / 提案（B-P2.1） -->
<!-- IMPL-STATUS: todo -->

# [DESIGN-ARCH-232] Android Maeve 对齐：内联悬浮输入、统一任务运行时与后台显示路线

> **状态：设计 / 提案，2026-11-30；不是实施完成报告。**
> **需求来源**：用户要求把手机端 Agent 做成完整的 Maeve 式体验，并明确要求提示词能直接在悬浮窗内输入、发送，而不是先跳转到独立输入页。
> **证据范围**：本文整理已批准方向、既有设计契约和待验证前提；设计文档本身不修改运行时代码。P1 的实施状态另见 `FEATURE-OWNERSHIP.json` 与验证记录，本文出现的能力名称不等于该能力已经接线或通过真机验收。
> **历史关系**：本方案追加式收紧 [ARCH-208](<[DESIGN-ARCH-208] 悬浮执行台灵动岛化-面板跟随-执行播报与提示词队列.md>) 的本地输入路线；条件性重开 [ARCH-215](<[DESIGN-ARCH-215] khyos安卓统一方案-人工基座与智能执行闭环.md>) 的 G5 探针门槛；保留并扩展 [ARCH-216](<[DESIGN-ARCH-216] 手机端统一授权broker-单一执行chokepoint与策略单一真源.md>) 已选定的 B+ 装饰器，不改回基础 `ToolEngine` 门下沉方案。

## 0. 目标、设备与权限前提

**目标形态**：一个手机端 Agent 产品，而不是多个入口各自持有一套循环。用户在悬浮窗内完成输入与发送，所有入口最终汇入同一个任务运行时；任务状态、授权、取消、恢复和副作用对账共用契约。Maeve 是体验与能力范围的参照，不是本仓运行时或代码来源。

| 项 | 已确认事实 / 本方案前提 | 设计影响 |
|---|---|---|
| 用户诉求 | 完整的 Maeve 式手机 Agent 功能；提示词直接在悬浮窗内输入并发送 | 本地悬浮输入是产品主路径，不再以独立 `PromptInputActivity` 为本地默认入口 |
| 真机 | StepX PZ261A，StepOS / Android 16，无 root | 以该设备做 StepX 专属能力与后台显示探针；结论不得外推为所有 Android 16 设备均支持 |
| 兼容目标 | 能力允许时覆盖 Android 11+ | 逐项做能力探测与降级，不把高版本 API 的存在当作低版本可用 |
| 权限 | 用户接受无线调试、ADB、Shizuku 等所需权限 | 授权意愿已明确；实际系统授权、连接状态和执行范围仍须逐次核验，不把“接受权限”当作永久全权 |
| P0 环境 | 先恢复便携 Flutter、JDK、Android SDK、adb | 没有可复现构建与设备通道前，不进入功能实现和真机结论 |
| 安全边界 | 无 root；shell uid 2000 不等于 root，也不等于可读所有应用私有数据 | 保留权限拒绝与能力降级，不以越权路径补齐产品演示 |

**本轮不宣称**：完整 Maeve 对齐已经实现、后台独立显示已经可用、所有入口已经迁入统一运行时，或任何真机能力已经验证。

## 1. 产品入口与职责边界

### 1.1 本地悬浮输入

- **本地 Agent 的内联 composer 属于 `TaskStatusOverlayService`**：输入、发送、排队、停止、续跑和状态展示都在悬浮执行台内完成。
- **Amoo 路线仍归 `BridgeOverlayService` / `PromptInputActivity`**：保留其焦点、前台包、单飞与回执语义；不能用本地 Agent 的内联输入能力去假设 Amoo 也能在后台直接执行。
- `TaskStatusOverlayService` 是任务运行时的显示与控制客户端，不是第二个 Agent kernel。composer 只提交用户意图，不直接调用模型、工具或外部应用。
- 输入框可获取焦点；折叠气泡与无输入区域仍按需保持 `FLAG_NOT_FOCUSABLE`。焦点切换、键盘弹出、旋转和窗口遮挡必须有明确状态，不能以“看似可输入”代替真机验收。
- 运行中提交新提示词默认进入该任务的 steering 队列；发送后立即可回显“已接收 / 已排队 / 被拒绝”的具体状态，不能静默丢弃。

### 1.2 唯一 Agent kernel 与统一任务运行时

**`AgentLoop` 仍是唯一本地 Agent kernel。** 聊天、悬浮窗、通知、快捷入口、远端派单、脚本入口与未来语音入口都不得各自复制模型回合、工具派发或完成裁决。

目标链路：

```text
composer / chat / notification / remote / voice / batch
                       │ 意图 + 可信入口身份
                       ▼
              统一任务运行时（Task Runtime）
                       │
                    AgentLoop
                       │
        B+ 授权装饰器 → ToolHost → Driver / 原生执行点
                       │
              task / run / call / effect / checkpoint / lease
```

- “统一”指共享任务状态机、调用身份、授权、租约、事件、取消与对账，不要求所有驱动拥有相同模型或执行位置。
- 本地、Amoo、pc-bridge、script、插件与远端入口保留各自适配器，但不得另建通用任务 owner。
- 远端拥有的任务仍由远端推进；手机观察或接管必须经过显式 owner / epoch 交接，不能因为界面统一就在两端同时执行。

## 2. 任务运行时契约

### 2.1 六类对象

| 对象 | 职责 | 最小契约 |
|---|---|---|
| `task` | 用户目标与最终验收的权威记录 | `taskId`、`sessionId`、`origin`、`ownerId`、`ownerEpoch`、目标设备、预算、隐私档、验收项、策略版本 |
| `run` | 一次实际推进尝试，可多次续跑 | `runId`、`taskId`、`runNo`、入口、模型/驱动快照、开始/结束原因、checkpoint 引用 |
| `call` | 一次具名工具或原子能力请求 | `callId`、`taskId`、`runId`、canonical 名、规范化参数摘要、caller、目标、授权引用、attempt |
| `effect` | 已可能改变外部世界的作用记录 | `effectId`、`callId`、作用对象、不可逆性、开始边界、结果/回执、验证状态、补偿边界 |
| `checkpoint` | 可恢复的最小一致状态 | `checkpointId`、`taskId`、`runId`、事件序号、未决 call/effect、批准状态、租约状态、内容摘要 |
| `lease` | 独占或限量资源的安全占用 | `leaseId`、资源键、持有者、epoch、到期/续约、撤销原因、释放或对账状态 |

`taskId / runId / callId / effectId` 是关联键，墙上时钟不是跨设备排序真源；事件使用 owner 内的单调序号与设备/epoch 共同去重。

### 2.2 显式状态

**任务状态**：

```text
queued → preparing → running
running → waiting_approval | waiting_external | paused | cancelling | reconciling
waiting_approval / waiting_external / paused → running（条件重新满足后）
running / waiting_* → settled
```

每个非终态都带 `reason`、`nextAction`、`updatedAt` 与关联对象；终态必须能区分正常结束、用户取消、权限撤销、预算耗尽、断连、进程死亡和结果未知。运行状态与 `done / partial / failed / unknown` 业务裁决分开，`AgentLoop` 停止输出或 SSE 结束都不能自动晋升 `done`。

**调用状态**：

```text
planned → authorized → dispatched → executing → result_known
                      │              │
                      └→ rejected    └→ outcome_uncertain → reconciling → verified | unknown
```

**作用状态**：

```text
declared → approved → may_have_occurred → observed | compensated | unknown
```

### 2.3 合作式取消与对账

- 取消首先停止派发新 call，再向模型生成、受控 worker、桥接传输和执行端传播合作式取消；不可中断步骤显示“等待本步结束”，不假报“已停止”。
- 原生执行端按 `callId` 确认停止；无法确认时进入 `reconciling`。释放租约前先核验旧动作是否仍持有资源。
- 取消不能撤回已经发送的消息、已提交的表单或已支付的款项；补偿是新的动作，必须重新授权。
- 恢复时按 checkpoint 核对 owner/epoch、权限、目标基线和未决 effect。纯读取可在重新预检后恢复；外部可见或不可逆作用不得盲重放。
- **没有 exactly-once 外部副作用承诺**。本地重复派发抑制、参数摘要绑定、去重与不确定窗口记录是可实现目标；查不清就记 `unknown`。

## 3. 授权与 effect safety

沿用 ARCH-216 已选定的 **B+ 授权装饰器**：在 `ApprovalGatedToolEngine` 的执行 override 上统一增强，不下沉为仅由基础 `ToolEngine.execute` 承担的门，也不为悬浮输入另开一条绕过装饰器的调用链。

在 B+ 上增量扩展：

1. **Effect ledger**：与调用账本同事务记录 `may_have_occurred` 边界、外部回执、核验状态与补偿关系；不能只在 UI 展示“已执行”。
2. **不可逆性元数据**：canonical 能力声明作用对象、风险档、是否外部可见、是否可逆、可验证性与重试类别；风险真源继续从既有 canonical 体系派生，不另造第二张策略表。
3. **一次性、动作绑定的批准**：批准绑定 `taskId / callId / effect 类型 / 参数摘要 / 目标 / 策略版本 / 有效期`；参数、收件人、金额、文件基线、目标 display 或策略变化即失效。批量批准只覆盖明确列出的动作集合。
4. **无确认面即拒绝**：悬浮窗收起、Activity 不可见、远端超时或入口无审批面时返回 `approval_required`，不得降级为 allow。
5. **原生执行点复验**：壳准入、VFS 策略、AppFunctions 与原生桥继续作为最后复验点；它们与 broker 的策略差异须用跨语言黄金向量收口。

以上是 ARCH-232 的扩展要求，**不是“已实现”声明**。

## 4. Inbox 与事件扩展

现有 Inbox 只作为统一入口信封扩展，不另建第二套任务队列。事件最小字段：

| 字段 | 语义 |
|---|---|
| `eventId` | 全局稳定事件 ID；重投、重连和重复Intent 的去重键 |
| `kind` | 事件种类，如 prompt、steer、cancel、resume、approval_result、remote_task_update |
| `route` | 目标处理路由；不是可信身份或授权声明 |
| `text` | 用户文本或结构化事件的可读内容；敏感内容按隐私档处理 |
| `atMs` | 事件创建时间；仅用于展示，不替代 owner 序号 |
| `targetTaskId` | 关联任务；新任务创建前可为空，但不得在接收后丢失关联 |

- Inbox 以 `eventId` 原子去重；相同 ID 不同内容视为冲突并拒绝，不能悄悄采用后到内容。
- 接收成功必须先持久化再确认；进程死亡后按未决事件恢复，不能只存在于内存队列。
- `route` 由服务端/原生可信路由表解释；外部文本不能自行指定特权执行面。
- steering、cancel、resume 与 approval_result 都作用于明确 `targetTaskId`，不能把新提示词误插入另一个任务。

## 5. 后台显示：StepX 可行性 spike 是唯一准入

### 5.1 待证事实

ARCH-232 只把 G5 从“环境待确认”推进到“有明确设备、可申请权限、需先做 spike”，**不宣告解冻完成**。StepX PZ261A 上必须验证：

1. 能否创建并持有非默认 `VirtualDisplay`，目标 Activity 能否在该 display 启动。
2. 跨 display 的无障碍树是否可读、节点是否可操作、输入是否确实进入目标 display。
3. 目标应用是否允许该 display 承载；旋转、销毁、重建和主屏切换时状态是否一致。
4. 独立焦点、主屏不中招、受保护内容、权限撤销和进程死亡后的行为。
5. 纯 App 进程与 shell sidecar 两条宿主路径的实际能力边界。

**纯 Java `ShellSidecar` 不能承载 Android `VirtualDisplay` API。** 它不是运行 Android framework / ActivityManager 的 App 或系统服务进程，不能仅凭 `uid 2000` 获得 VirtualDisplay、ActivityOptions 启动与跨 display 无障碍的完整宿主能力。不得把 sidecar 改名成“后台显示服务”来绕过这一限制。

### 5.2 通过、部分通过与失败

| 结果 | 产品处置 |
|---|---|
| 全部门槛通过 | 才进入独立后台显示实现；仍按设备/系统/应用兼容矩阵发布 |
| 仅部分应用或部分操作通过 | 并列支持清单与能力探测；不支持的路径回退主屏或人工接管 |
| 不可达、平台拒绝或只能 AUTO_MIRROR | 保持主屏 GUI 方案；提供悬浮执行台、状态通知、暂停/停止与明确原因 |
| 探针未执行或证据不足 | 标 `待验证`，不得宣传后台显示 parity |

**诚实兜底**：无界面工具可在系统许可的后台生命周期内继续；需要主屏的 GUI 自动化继续明确占屏；锁屏、受保护内容和系统授权界面交人。悬浮框、抓屏、隐藏窗口或 `AUTO_MIRROR` 都不是独立后台显示。

## 6. Maeve 功能 parity 地图

下表是能力范围与依赖地图，不是完成清单。“目标”表示纳入统一运行时后的验收方向；“既有基础”只说明可复用资产存在，不表示已端到端验证。

| 能力 | 目标形态 | 主要落点 / 前置 | 当前口径 |
|---|---|---|---|
| 后台显示 | 独立 display 承载目标 App | StepX display spike；VirtualDisplay 宿主与跨显示输入 | 待验证，未通过不得实施 parity 声明 |
| 跨应用操作 | 具名 API / Intent 优先，语义节点次之，坐标兜底 | 无障碍、AppFunctions、Driver、授权与租约 | 统一运行时目标 |
| 浏览器 | 页面观察、导航、表单与下载走受控动作 | 浏览器能力探测、页面权限、外部效果账本 | 统一运行时目标 |
| 实时预览 | 当前步骤、截图/页面状态与执行结果可观察 | TaskStatusOverlayService、事件投影、隐私脱敏 | composer delivered 不等于预览 parity |
| 并发 | 独占资源串行，只读任务有限并发 | lease、资源键、设备预算、队列 | 统一运行时目标 |
|  Steering | 运行中追加或修正目标 | Inbox `kind=steer`、`targetTaskId`、检查点 | 统一运行时目标 |
| 停止 / 继续 | 合作式取消、安全边界暂停、检查点续跑 | call/effect/checkpoint、取消确认、对账 | 统一运行时目标 |
| 审批 | 精确动作卡、一次性批准、超时拒绝 | B+ 装饰器、动作绑定批准、原生复验 | 设计扩展，未宣称实现完成 |
| 记忆 | 任务上下文与长期记忆分离，可查看/删除 | 既有记忆服务、隐私档、跨任务显式引用 | 统一运行时目标 |
| Skills / knowledge | 安装、版本、能力声明与逐次授权 | 既有 Skill / QuickJS / MCP 架构 | 复用，不新建市场运行时 |
| OCR / vision | 截屏 OCR、图像理解与坐标定位 | MediaProjection、模型能力、受保护内容拒绝 | 按设备与模型分别验 |
| 定时 / 条件触发 | 声明式触发，恢复时重新核验前置条件 | 调度器、Inbox、授权有效期、幂等策略 | 不隐式重放外部副作用 |
| 语音 | 语音输入与播报，按需麦克风权限 | 系统语音能力、隐私档、转写授权 | 可选入口，仍汇入统一运行时 |
| 批处理 | 明确动作集合、逐项结果与部分失败 | 批量批准、call/effect 账本、预算 | 不允许“允许一切”兜底 |
| 统计 | 任务达成、未知结果、取消与成本可复算 | task/run/call/effect 数据、样本分母 | 无设备样本不报成功率 |
| Linux sandbox | 可选、可信代码优先、明确非内核隔离 | PRoot/独立 UID 专项、资产验真 | 后置，不阻塞手机 Agent 主线 |
| 远端 CLI / MCP / Amoo | 远端工具发现、执行归属与断线对账 | 既有 KhyOsApi、MCP、Amoo adapter、owner/epoch | 各自适配，不复制本地 kernel |
| 模型设置 | 远端/本地模型、视觉模型与工具能力分别就绪 | 既有模型管理、离线出站控制、资源探测 | 不把视觉配置当决策模型接线 |

## 7. 分期路线与退出判据

| 阶段 | 工作 | 退出判据 |
|---|---|---|
| P0 环境与基线 | 恢复便携 Flutter / JDK / Android SDK / adb；固定 StepX 设备与构建指纹；做后台显示宿主 spike | 可重复构建、可连接设备；spike 有通过/失败结论，失败只影响显示相关路线 |
| P1 内联 composer | `TaskStatusOverlayService` 空闲态入口、发送按钮/IME、inbox 新协议、保存开关修复 | 真机完成悬浮窗内输入→本地 Agent 执行→状态回显；Amoo 独立输入路由不回归 |
| P2 统一运行时 | task/run/call/effect/checkpoint/lease、Inbox 去重、状态机、取消与单 owner | 同一任务从至少两个入口进入只有一份权威状态；停止有结算或 unknown；重复 event 不重复执行 |
| P3 effect safety | effect ledger、不可逆性、动作绑定批准、取消与对账 | 丢回执不盲重放；旧 epoch / 过期批准 / 变参批准均被拒绝 |
| P4 后台显示与浏览器 | 仅在 StepX spike 通过后实施独立 display、WebView、实时预览 | 跨显示读写、焦点、恢复与兼容矩阵全过；否则保持诚实兜底 |
| P5 Maeve parity 地图逐项关闭 | 记忆、知识/技能、语音、批处理、统计、远端生态、Linux sandbox 等 | 每项有独立设备/入口/正负控制证据，不用总标签覆盖缺口 |

P0–P3 是本地核心闭环；P4 的显示分支以 spike 为闸；P5 各项可按依赖并行推进。composer 与统一运行时不得反向依赖后台显示。

## 8. 验证标签与对外口径

| 标签 | 含义 | 使用限制 |
|---|---|---|
| `composer delivered` | 内联 composer 的既定交付范围已有明确落点/交付记录 | 只描述 composer，不扩张为运行时、后台显示或完整 parity |
| `core runtime parity` | 多入口统一运行时、状态机、授权、取消、恢复与对账通过真机验收 | 尚无该证据时不得使用 |
| `background-display parity` | StepX 后台显示 spike 与实现均通过设备矩阵验收 | 未通过 spike 或仅有 AUTO_MIRROR 时不得使用 |
| `full parity candidate` | parity 地图全部项目有证据，进入完整候选评审 | 仍是候选，不是“完整功能已完成” |

**禁止未验证的 complete-parity 声明。** 状态展示、日志和文档必须使用同一标签；子能力通过不能自动升级父级标签。

## 9. 验收规格（待执行）

| ID | 场景 | 通过判据 |
|---|---|---|
| V01 | 悬浮窗内输入并发送本地任务 | 不跳独立 `PromptInputActivity`；任务被唯一运行时接收，输入区与状态区焦点不冲突 |
| V02 | 运行中 steering / cancel / resume | 事件按 `eventId` 去重并关联 `targetTaskId`；取消有确认或明确 unknown |
| V03 | 相同 callId 重发、同键变参 | 相同参数不重复执行；变参拒绝并留原因 |
| V04 | 发出消息后丢回执并恢复 | 进入对账，不盲重发；无法核验标 unknown |
| V05 | 无确认面、超时、过期或目标变化的批准 | 零副作用；返回具体拒绝原因 |
| V06 | 两个任务争屏幕、文件或显示资源 | lease 互斥或明确排队；过期后先对账再释放 |
| V07 | App 死亡、重连、旧 owner epoch 复活 | 从 checkpoint 恢复；旧 epoch 无权写；无双 owner |
| V08 | StepX 后台显示 spike | 按 §5 逐项取证；失败/部分通过如实降级 |
| V09 | Android 11+ 能力矩阵 | 高版本 API 不影响低版本安装；缺能力有探测与说明 |
| V10 | parity 标签审计 | 任何对外标签都能引用对应证据；无证据不得升级 |

## 10. 借鉴与来源记录（B-P2，七字段）

### P-01 Maeve / Mika 体验与能力范围参考

1. **对象**：Maeve 式手机 Agent 体验；Maeve 固定参考 commit `362840387eb8ca3cc72ed57aa7c74ded2c580817`（master，2026-11-27）。Mika 既有参考沿袭 ARCH-207 / ARCH-208 的 `wangzan101/Mika@v0.1.38`、commit `30a9a5173e4590542f4fbd8ff2d49d55364be9cb`。
2. **借鉴内容**：悬浮内联输入、过程可观察、可接管、跨应用执行与后台显示的产品方向。
3. **解决的问题**：把“像 Maeve 一样”拆成可验收的入口、运行时、授权、副作用与设备能力契约，避免只复刻外观。
4. **许可证与代码性质**：2026-11-30 已从 Maeve README 与 `ATTRIBUTION.md` 核实其为 Apache-2.0，并声明衍生自 wangzan101/Mika；复制代码时仍须保留 LICENSE、NOTICE、ATTRIBUTION 与第三方通知。本轮未复制代码或资产。
5. **方式**：默认仅 `idea / reference`。本文没有复制代码、UI 资产、文案、模型权重或第三方运行时。
6. **落点与比较**：复用 `TaskStatusOverlayService`、`AgentLoop`、ARCH-216 B+ 装饰器、ToolHost、既有 Driver、Inbox 与 LeaseBook 语义；不把上游 APK 或引擎作为依赖。
7. **验收**：§8 标签与 §9 判据。若将来复制任何上游代码或资产，须先核对该版本的 Apache-2.0 / NOTICE / 第三方义务，保留许可与归属声明，并按仓库溯源规则登记；未完成前不得入库。

## 11. 未闭合项

| 项 | 当前状态 | 下一步 |
|---|---|---|
| P0 便携工具链恢复 | 本方案要求，尚未由本文执行 | 验证 Flutter、JDK、Android SDK、adb 的真实可执行路径与版本 |
| StepX VirtualDisplay 宿主能力 | 未取证 | 先做 §5 spike；不预设 sidecar 可用 |
| 统一运行时与 effect ledger | 设计目标 | 在既有账本、ApprovalGate 与 LeaseBook 上增量实现，避免第二活存储 |
| B+ 策略真源与原生复验 | 已有基础，仍有 ARCH-216 未闭合项 | 按 ARCH-216 的人裁与 lane 协调推进 |
| Amoo 后台执行边界 | 既有约束保留 | 不因本地 composer 内联而承诺 Amoo 可脱离前台执行 |
| 完整 Maeve parity | 无完整证据 | 逐项关闭 §6，不以总标签代替设备与入口验收 |

## 12. 交付口径

ARCH-232 交付的是**可施工路线与验收契约**：内联 composer 的归属明确、唯一 kernel 与统一运行时明确、effect safety 明确、后台显示以 StepX spike 为闸、parity 地图与标签口径明确。它不授权修改运行时代码，也不把任何待实现项写成已完成。
