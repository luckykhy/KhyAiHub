# [DESIGN-ARCH-241] 统一 Amoo 提供商入口与原生自动化边界

> 状态：已实施；56 项定向 JVM 与主要真机验收通过，Flutter widget 测试被 WDAC 阻断（2026-12-03）。
> 上游：[DESIGN-ARCH-237] Amoo MITM 单 APK 双后端与 Apex 内迁；[DESIGN-ARCH-240] Khyaihub APK Amoo 连接保活与安全恢复。
> 需求存证：`works/data/khy/feedback/amoo-unified-entry-20261203/requirement-5q.md`。

## 1. 问题定义

当前 Khyaihub Android 同时存在两个 Amoo 对话入口：

1. 设置页的 `Amoo · 本机助手` 提供商，走 8899/AgentBus/OpenAI 兼容路径。
2. AI 页的 `问 amoo` 卡片、目标切换与 ModelPicker driver 组，部分路由仍依赖当前提供商配置。

两者已部分共用 8899，但 UI、状态与路由分裂：可能出现两个输入框；目标 `amoo` 可能实际发给非 Amoo 提供商；主输入直连路径先建消息再被 `_busy` 拒绝；禁用 Amoo driver 也不会阻止直接访问 8899。

用户选择“统一入口，保留原生能力”：把 Amoo 收敛为助手模式的一个提供商目的地；Apex/无障碍保留为模型可显式调用的高级设备自动化工具，不再作为第二个聊天入口。

## 2. 最终架构

### 2.1 普通 Amoo 对话

唯一路径：

```text
AI composer
  -> ChatDestinationResolver
  -> AppConfig(exact Amoo provider)
  -> AmooStreamClient
  -> 127.0.0.1:8899/v1
  -> AmooOpenAiServer
  -> AmooAgentBusClient
  -> AgentBus
```

继续复用现有 SSE、idle watchdog、取消、401 reload、connection-refused 重试、歧义不重放、保活与重启锚点。

### 2.2 高级 Amoo 原生自动化

唯一入口：

```text
model/tool call
  -> amoo_ask / loop_* tools
  -> AmooChatService / MainActivity.amooAsk
  -> Apex first
  -> accessibility/screen fallback
```

该路径保留 LoopModes、LoopVerify、AmooMemory、审批与本机工具执行，但不作为聊天目的地，也不作为 AgentBus 的静默 fallback。

## 3. 用户界面

- AI 页只保留一个 composer。
- 删除欢迎页与消息列表头的 `AmooTaskCard` 生产挂载，以及卡片专用发送/轮询/回显状态。
- 删除 AI 页“分享到 Amoo”快捷动作；设备页/系统分享保留显式非对话用途。
- `ModelPickerSheet` 增加一个 Amoo 模型组，含四个 `openclaw/*` 模型；driver 组不再包含 Amoo。
- 当前提供商是 Amoo 时不重复渲染普通模型列表。
- 目的地按钮只显示真实目的地并打开模型选择器，不再是第二个发送路径。
- 忙碌时禁止切换目的地；发送前快照配置，后续设置变化不能重定向已接受轮次。

## 4. 目的地解析

新增 `ChatDestination` / `ChatDestinationResolver`：

- `kind`: provider 或 driver。
- `targetId`: assistant 或真实 driver id。
- `providerId`: amoo、普通内置提供商或 custom。
- `baseUrl` / `model` / `runtimeCredential`。
- Amoo 解析必须满足：
  - `disabledDrivers` 未包含 amoo；
  - URL 精确等于 `kAmooLocalBaseUrl`；
  - model 属于 `kAmooLocalModels`；
  - 使用 native 运行时凭据，不持久化 bearer。
- 普通 assistant 保持现有提供商逻辑。
- 非 assistant target 保持现有 driver 路由。
- 任何 Amoo 校验失败都明确报错，不替换成其它提供商。

不新增持久化目的地或 Amoo 模型字段；Amoo 模型继续使用既有 `AppConfigData.model`。

## 5. 唯一发送路径

- `_dispatchSend()` 成为唯一创建用户消息与 assistant 占位的地方。
- 配置加载、目的地解析与总开关校验发生在创建消息和清空输入之前。
- Amoo 路径强制本地/独立执行，忽略家庭保险库与远程后端。
- `onSubmitted` 与发送按钮统一调用 `_sendMessage()`，`_mainSendInFlight` 防重入。
- `ChatMessage.source='amoo'` 由实际提供商推导，不由入口推导。
- 混合历史序列化时增加 `[Amoo]` / `[Provider]` 轻量标记，避免跨助手上下文混淆。
- 旧 `AmooTurnStore` 未结算轮次在启动时标记 interrupted，不自动重发。

## 6. Driver 与高级工具边界

- `Driver` 增加 `selectableAsDestination`，默认 true；`AmooDriver` 为 false。
- `DriverRegistry` 增加 `selectableDrivers` 视图；AmooDriver 仍在册，供兼容与内部测试，但不出现在聊天目的地。
- `hasStatusCard('amoo')` 为 false。
- 保留 `amoo_ask/amoo_result/amoo_stop/loop_*` 工具族与 Apex/无障碍实现。
- 更新 `amoo_ask` 描述：高级设备自动化，可能前台 Amoo、唤醒屏幕、耗时数分钟；普通对话不调用。

## 7. Amoo 总开关

复用 `disabledDrivers['amoo']`，不新增第二布尔：

- 覆盖 AI 页 Amoo 模型组、旧 Amoo 提供商配置、8899 新请求、高级工具族、后台保活。
- 设置页改名「Amoo 助手与设备自动化」，保留原 switch key。
- 关闭时隐藏 Amoo 组；当前配置是 Amoo 则发送前明确阻塞；进行中的 SSE 本地等待按“执行未知”取消。
- `AmooOpenAiServer` 在 start 与 handle 两处检查 DriverGate：禁用时不绑定或返回 403 `amoo_disabled`。
- `MainActivity.setDriverEnabled('amoo', false)` 停止 Apex/loop ask 与 8899 listener；启用后按需/保活恢复。
- 保活 opt-out 与 MITM 保持独立；总开关不自动开启 MITM，也不删除其偏好。

## 8. 迁移与兼容

- 旧 `disabledDrivers:['amoo']` 自动成为总开关。
- 旧精确 Amoo 提供商配置继续有效；非法模型明确失败，不静默 fallback。
- 普通提供商配置不变。
- 对话库无 schema 变化；旧 source 值继续可读。
- `AmooTaskCard` 暂留 deprecated 兼容代码，但不再挂载生产聊天页。
- 外部 8899 客户端在总开关关闭时被拒绝，这是“全部 Amoo 访问”语义的一部分，需在文档中说明。

## 9. 验证

### 自动测试

- `chat_destination_test`：精确 URL、lookalike、总开关、非法模型、旧配置、普通 provider/driver、无 fallback、凭据不落盘。
- `model_picker_sheet_test`：Amoo 组唯一、driver 组无 Amoo、选中状态。
- `app_driver_registry_test`：Amoo 仍在册但不可选。
- `amoo_ui_test`：无生产卡片、无旧 send 路径、单 composer。
- 设置页测试：通用下拉无 Amoo、旧配置迁移提示、总开关范围、保活/MITM 偏好保留。
- 发送测试：校验失败保留输入、只建一对消息、重复发送一次 dispatch、source 来自实际提供商。
- 原生总开关测试：8899 禁用拒绝/不绑定、高级工具拒绝、keepalive 不启动；启用行为不变。

### 真机验收

1. AI 页只有一个输入框。
2. 模型选择器只有一个 Amoo 组；Amoo 普通聊天 SSE/工具/取消/保活/重启正常。
3. Amoo 与普通 provider/driver 切换时标签、source、路由一致。
4. `amoo_ask` 高级自动化仍可显式调用，AgentBus 故障不会自动切到 Apex。
5. 总开关关闭时 Amoo 组、8899、高级工具、保活全部停止；MITM 不变。
6. 旧 Amoo 配置关闭时明确阻塞，不静默切到其它提供商。
7. 重启恢复；日志无 token/prompt/body。

## 10. 边界

- 不合并原始 SSE 与 polling 传输。
- 不把 Apex/无障碍作为 8899 的静默 fallback。
- 不删除高级 driver/工具族。
- 不改变 MITM 默认关闭、保活、重启锚点、取消与幂等语义。
- 不支持远程模式 Amoo 对话。
- 不承诺 exactly-once，不重放歧义已接受请求。

## 11. 动态持续执行（2026-12-30）

旧实现把 `AgentLoop.maxSteps = 15` 同时用作 Dart AgentLoop、Amoo fallback、悬浮窗与微信进度
的编译期上限，复杂任务在 15 步后被强制结束。现在执行层不再设置固定步数上限：只要模型继续
请求工具且运行健康允许，就持续执行到模型给出终态或触发停止条件。

- 停止条件：模型不再调用工具、用户取消、同参重复失败、连续三轮失败、四轮无可验证进展、
  上下文接近上限。上下文窗口未知时按 16384 保守规划，并结合实际 `prompt_tokens`；达到
  90% 时停止并提示压缩历史或新建会话。
- 简单任务仍在第一次无工具调用时立即结束；复杂任务可以持续超过 15、128 或更多步，
  直到完成或触发上述条件。
- 悬浮窗、微信 `/status` 与进度文案只显示「第 N 步」，不显示 `/总数`；`totalSteps=0`
  是动态总量的 wire 哨兵。
- 原生无障碍 `AmooLoop` 的 30 轮是另一条循环，本次不改它；持续执行也不绕过审批、
  `TaskCompletionGuard`、取消、活动式超时与 Amoo 歧义不重放契约。

验证：`agent_run_health_test.dart`、`agent_loop_test.dart`、悬浮窗/微信进度回归；
脚本任务连续执行 130 次工具调用后正常完成，简单任务首轮结束，同参失败两轮即停。
