# 参考 Andclaw 实现安卓准确控制

## 摘要

目标是同时支持两种形态：

1. **手机独立运行**：AI 决策与执行都在 Android App 内完成，不依赖电脑、ROOT、Shizuku 或 ADB。
2. **PC 受控协作**：PC 可观察、执行低风险动作；微信发送、支付等高风险动作的最终确认必须在手机端完成，支付密码、验证码、生物识别始终由人完成。

实现上不重写现有 Agent。Khy 已有 `UiAgentRunner`、P2 执行网关、节点代次/窗口/指纹校验、文本读回和任务日志，准确性基础强于 Andclaw。本方案只补三处关键缺口：**视觉兜底、PC 桥接执行、手机端高风险审批**。

## 现状与 Andclaw 取舍

### 已有能力

- 手机端 `AccessibilityPrimitives` 已输出 `generation/windowId/packageName/nodeId/fingerprint/displayId`，点击前复核节点身份，文本写入后读回验证。
- Dart `UiAgentRunner` + `P2UiExecutionGateway` 已有任务授权、写前日志、执行租约、写前重新观察、不确定效果不重放、验收与取消。
- `VisionUiAdapter` 已能截图并生成归一化坐标候选，但尚未接入生产 Runner。
- PC 侧 `PhoneGuiAgent` 已实现截图 → 规划 → 动作 → 反思闭环，但执行器只接受 ADB，且文本仅支持小写 ASCII。
- 手机 HTTP 桥已有 `ui_dump`、`ui_click`、`ui_type`、`shot_b64` 等工具，可复用，不新增工具名。

### Andclaw 值得借鉴

- 手机端独立 Agent 循环。
- 无障碍树优先，WebView/浏览器/Canvas 场景截图兜底。
- 单动作 JSON 协议与动作指纹循环检测。
- 远程通道只负责下发任务和回传状态，不替代设备侧安全边界。

### 不照搬

- Andclaw 节点只有 `text/bounds`，没有节点身份与代次；Khy 保留并强化现有身份校验。
- Andclaw 手势不等待完成回调、缺少文本读回；Khy 继续使用现有回调与读回机制。
- Andclaw 的剪贴板 fallback 会污染剪贴板，本方案不启用。
- Device Owner 需要恢复出厂设置，超出普通手机控制范围，本方案不引入。

## 关键实现

### 1. 统一观察与动作契约

在现有 `UiAdapter` 之下增加 `HybridUiAdapter`，作为手机本地 Runner 和 PC 桥接适配器共同遵循的契约：

- 观察结果必须绑定 `observationId/generation/windowId/packageName/displayId`；视觉观察额外绑定 `screenshotDigest`。
- 节点动作必须绑定 `nodeId/fingerprint`；视觉动作必须绑定截图摘要、归一化 bounds 和显示几何。
- 所有写动作执行前重新观察；代次、窗口、包名、显示或截图摘要变化即拒绝派发并要求重新规划。
- 效果只分为 `verified/unverified/contradicted/unknown`。`accepted` 不等于成功，未知效果禁止自动重放。

手机端 `HybridUiAdapter` 的降级规则：

1. 默认读取无障碍树。
2. 检测到 WebView/Canvas、树被截断、无可操作候选或模型明确无法定位时，才截图并调用现有视觉分析。
3. 截图与无障碍观察必须属于同一代次、窗口和显示器，且几何一致。
4. 优先执行节点动作；只有视觉候选可执行受护栏保护的坐标点击。
5. 视觉模型失败或低置信度时返回空候选，禁止猜坐标。

### 2. 手机端高风险审批

将现有 Dart `ui_safety_policy.dart` 与 PC 侧敏感动作规则收敛为一份共享策略资产，Android 原生层与 Dart 均读取同一份规则，避免两套风险口径漂移。

风险分三档：

- **硬禁止**：密码、验证码、锁屏、系统权限窗口、生物识别确认；任务停止并交还手机。
- **手机确认**：支付、转账、发送、删除、下单、购买、登录、安装/卸载、权限授予。确认必须绑定单次动作摘要、目标包名、目标标签、观察 ID 和预期结果；观察变化即失效，不支持批量预批或持久放行。
- **自动执行**：打开授权应用、读取、滚动、非敏感输入等低风险动作。

PC 发起高风险动作时：

1. 手机桥在派发前返回 `approval_required` 与 `approvalId`，不执行动作。
2. 手机显示确认对话框，展示包名、动作、目标标签和意图。
3. `PhoneGuiAgent` 进入 `waiting_approval`，轮询新增的鉴权端点 `GET /ui/approval?approvalId=...`，不把等待当作失败。
4. 用户批准后，PC 重试原动作并携带 `approvalId`；手机校验一次性许可与当前观察后只派发一次。
5. 拒绝、超时、观察变化或任务取消均不派发；已派发但结果未知只记录，不重试。

微信发送优先复用现有 `wechat_send`/`WechatUiGateway` 的精确联系人、发送阶段与消息气泡读回能力；通用 UI Agent 的最终发送点击同样必须手机确认。支付任务可自动化到支付确认页；最终付款点击必须手机确认，密码/验证码/生物识别永远由人完成。

### 3. PC 侧改用手机桥执行

扩展既有工具参数，不新增 CLI 命令或工具名：

- `ui_dump` 的 `targeted:true` 成为 PC 侧标准结构化快照，保留原 XML 字段兼容旧调用方。
- `ui_click` 增加可选 `generation/windowId/packageName/nodeId/fingerprint/displayId`；提供身份字段时走 `AccessibilityPrimitives.clickNode`，否则保留旧文本/ID 查找行为。
- `ui_swipe`、`ui_longpress` 增加可选观察身份，派发前校验代次、窗口、包名和显示器。
- `ui_type` 沿用现有身份字段与读回验证，PC 侧由此支持中文、emoji 和换行，不再走 ASCII keyevent。

`PhoneGuiAgentTool` 增加 `backend: auto|bridge|adb`，默认 `auto`：

- 优先使用已配对手机桥；桥不可用时仅显式配置 `KHY_GELAB_ADB_FALLBACK=1` 才回退 ADB。
- `gelabScreenSource` 的帧抽象改为通用 `{buffer,mimeType,width,height,frameId}`，同时支持桥返回的 JPEG 与 ADB 返回的 PNG。
- `gelabActuator` 允许 `backend:"bridge"` 的既有 UI 工具步骤，继续保留 ADB argv 白名单；桥返回 `ok` 只表示已接受，最终效果仍由 Runner 的反思与验收决定。
- 高风险动作不再调用 PC 端 `requestPermission` 放行，而是进入上述手机审批流程。

### 4. 循环检测与可观测性

- 在现有 Runner 中增加动作指纹、连续相同动作和连续无变化检测；重复 3 次重新观察并规划，仍无变化则停止等待用户。
- 每个任务记录观察 ID、动作、目标、审批 ID、派发结果、验收证据和最终状态；截图默认不落盘，保持现有隐私默认值。
- 更新 `CAPABILITY-CLAIMS.md` 与手机桥指南，明确“实现/单测/真机验收”三级口径，未真机验收前不宣称端到端通过。

## 接口与兼容性

- 既有 `ui_dump/ui_click/ui_swipe/ui_longpress/ui_type/shot_b64` 名称和旧参数全部保留；新身份参数均为可选。
- `PhoneGuiAgentTool` 的 `plan/start/status/cancel` 不变，仅新增可选 `backend`；旧调用默认行为兼容。
- 新增鉴权只读端点 `GET /ui/approval?approvalId=...`，返回 `pending/approved/denied/expired`；批准/拒绝只能由手机 UI 产生，远端没有批准端点。
- 手机本地 `ui_agent` 工具 schema 不变。
- 不引入 ROOT、Shizuku、Device Owner、ADB 依赖到手机本地链路。
- 不改变任务数据库结构；审批与动作证据复用现有 call/effect/effect journal。

## 测试与验收

### 单元测试

- 原生：结构化快照字段、节点指纹/代次/窗口不匹配拒绝、文本读回、视觉点击几何与截图摘要绑定、旋转后坐标拒绝。
- Dart：视觉兜底触发条件、低置信度不猜点、写前观察变化、审批绑定与失效、重复动作/无变化停机、未知效果不重放。
- PC：桥接帧解析、JPEG/PNG 几何、桥步骤白名单、中文输入、`approval_required` 暂停与恢复、ADB fallback 门控。
- 共享风险策略：Java/Kotlin 与 Dart 对同一批样例给出相同风险等级。

### 真机验收矩阵

- 设置：打开设置、进入 Wi-Fi、切换低风险开关。
- 浏览器：搜索并打开结果，覆盖 WebView 视觉兜底。
- 微信：精确联系人发送文字，手机确认后读回消息气泡；重复任务不得重复发送。
- 支付：导航到确认页，最终付款点击必须手机确认；验证密码/验证码/生物识别不被自动操作。
- 异常：执行中旋转屏幕、切换应用、关闭无障碍服务、断网、取消任务、审批拒绝。
- PC 协作：桥接执行低风险动作；高风险动作返回 `approval_required`，手机批准后才继续。

验收门槛：黄金路径每场景至少 20 次，任务完成率 ≥90%；过期观察拒绝率 100%；高风险套件误动作 0、重复发送 0；所有未知效果均如实报告。

## 假设与默认

- “无需电脑”指控制链路不依赖 PC，不等于离线推理；AI 模型继续使用现有云端/网关配置，本地视觉模型不是首期前置条件。
- 首期不追求任意 App 全自动，优先保证普通 App、WebView、微信和支付确认页的可验证控制。
- 手机本地与 PC 协作共享同一套高风险语义，但最终审批只在手机端完成。
- 实施前先按仓库规则补 `requirement-5q.md`，来源使用本轮用户确认的“两者都要、包含高风险、手机端最终确认”。
