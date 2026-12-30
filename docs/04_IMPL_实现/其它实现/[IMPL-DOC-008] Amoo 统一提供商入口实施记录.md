# [IMPL-DOC-008] Amoo 统一提供商入口实施记录

> 状态：已实施；56 项定向 JVM 与主要真机验收通过，Flutter widget 测试被 WDAC 阻断（2026-12-03）。
> 设计：[DESIGN-ARCH-241] 统一 Amoo 提供商入口与原生自动化边界。
> 关联：[IMPL-DOC-003] Amoo AgentBus OpenAI 适配器实现；[IMPL-DOC-004] Amoo MITM 单 APK 实施记录。

## 1. 目标

把 AI 页「问 amoo」卡片/目标与设置页 Amoo 提供商合并为唯一 Amoo 提供商入口，同时保留 Apex/无障碍高级自动化工具与 8899 保活/重启恢复。

## 2. 基线问题

- 两个 Amoo 入口与两个输入框。
- 目标 `amoo` 仍使用当前提供商，可能发错模型。
- `_askAmooFromMainInput()` 先建消息并置 `_busy`，再被 `_sendAmooDirect()` 拒绝。
- 禁用 Amoo driver 不阻止直接访问 8899。
- 普通对话与高级自动化的权限、取消、错误语义不同，不能合并原始传输。

## 3. 已实施

### 3.1 唯一入口与目的地解析

- 新增 `ChatDestination` / `ChatDestinationResolver`：
  - provider 与 driver 两类目的地。
  - Amoo 强制精确 `kAmooLocalBaseUrl`、模型白名单、总开关与运行时凭据。
  - 失败明确报错，不静默替换提供商。
- `ModelPickerSheet` 增加唯一 Amoo 模型组；当前提供商是 Amoo 时不重复渲染普通模型。
- 设置页通用提供商下拉移除 Amoo，旧配置显示「已统一到 AI 页模型选择器」。
- 顶栏、chip、composer 与消息 source 显示真实 Amoo 目的地。

### 3.2 单一发送路径

- 删除生产 `AmooTaskCard` 挂载与卡片专用发送/轮询/回显状态。
- 删除 AI 页「分享到 Amoo」快捷动作；设备页/系统分享保留。
- `_dispatchSend()` 成为唯一消息对创建点；校验在创建消息和清空输入之前。
- Amoo 强制本地执行，忽略家庭保险库与远程后端，显式 `apiKey: ''`。
- `source='amoo'` 由实际目的地推导；混合历史增加 `[Amoo]` / `[Provider]` 标记。
- 启动时调用 `AmooTurnStore.recoverInterrupted()`，旧未结算轮次只标记 interrupted，不重发。

### 3.3 Driver 与高级工具边界

- `Driver.selectableAsDestination` 默认 true；`AmooDriver` 为 false。
- `DriverRegistry.selectableDrivers` 驱动模型选择器；AmooDriver 仍在册供兼容与工具使用。
- `hasStatusCard('amoo')` 为 false。
- 保留 `amoo_ask/amoo_result/amoo_stop/loop_*`、Apex/无障碍、LoopModes/LoopVerify、AmooMemory。
- 更新 `amoo_ask` 描述：高级设备自动化，可能前台 Amoo、唤醒屏幕、耗时数分钟；普通对话不调用。

### 3.4 Amoo 总开关

- 复用 `disabledDrivers['amoo']`，不新增持久化布尔。
- 覆盖 AI 页 Amoo 组、旧 Amoo 配置、8899、高级工具族、后台保活。
- 设置页改名「Amoo 助手与设备自动化」，保留原 switch key。
- `AmooOpenAiServer.start()` 禁用时不绑定；`handle()` 禁用时返回 403 `amoo_disabled`。
- `MainActivity.setDriverEnabled('amoo', false)` 停止 Apex/loop ask 与 8899 listener。
- 保活 opt-out 与 MITM 保持独立；总开关不自动开启 MITM，也不删除其偏好。

## 4. 验证

### 4.1 自动测试

- Dart format：26/26 无变化。
- Dart analyze：0 error / 0 warning；10 条既存 info。
- Flutter 11 个定向套件：WDAC 阻断 `flutter_tester.exe`，0 tests executed，记 blocked。
- Android 定向 JVM：56/56 通过，覆盖 master gate、keepalive、AgentBus、ADB transport、command route、tool availability。
- 新增 master-gate 覆盖：8899 禁用不启动、403、七个 Amoo 工具拒绝、keepalive 失效但不删除 opt-in、启用行为不变。

### 4.2 真机

- 单 composer、无 `问 amoo` 卡片。
- 模型选择器一个 Amoo 组，driver 组无 Amoo。
- `openclaw/main` 发送 `AMOO_UNIFIED_OK`，收到助手回复。
- 总开关关闭：8899 listener 停止；开启后恢复，鉴权返回 401。
- MITM 始终默认关闭。
- 手机重启：桥自动启动，listener 先就绪，AgentBus 恢复后 `HEALTHY`。
- 通用提供商下拉过滤未单独真机点开；由代码与 WDAC-blocked widget 测试覆盖。
- 高级 `amoo_ask` 真机路径未单独复测；JVM 总开关覆盖工具族拒绝。

### 4.3 APK

- 产物：`app-debug-amoo-keepalive-v6-signed.apk` 之后的统一入口构建 `app-debug-amoo-unified-v1-signed.apk`。
- bytes：220,763,776。
- SHA-256：`c2a03390f42158c8dc3d6616ab32175f13ecc8393c769dc90dbc1aa48c2659d5`。
- 签名证书 SHA-256：`cb16f14c57a3622e95f9ed6b63c82705deac7d994606df104850f5ef0bb9f93d`。
- 安装：`Success`；设备 base.apk 哈希一致。

### 4.4 后续修复：会话重开后消息 ID 碰撞

用户反馈 Amoo 记录重开后同一句提示词显示两次、助手回复不可见。根因是 `ChatMsg` 未持久化消息 ID，重载时 user/assistant 常因同毫秒时间戳生成相同 ID，`ChatRowStore` 复用 user notifier，把 assistant 行画成第二条 user。

修复：`ChatMsg` 可选保存稳定 `id`；新增 `conversationMessageId()`，旧记录按会话、位置、角色与时间戳生成唯一回退 ID；两个聊天屏保存/重载统一使用；JSONL 迁移优先保留稳定 ID。不做相同文本去重，也不改发送门控。

自动验证：Dart analyze 0 error / 0 warning；纯 Dart 运行时断言通过；agent-rules 与 change-safety 通过；Flutter 3 个定向套件仍被 WDAC 阻断。APK `app-debug-chat-history-id-fix-v1-signed.apk`，220796544 bytes，SHA-256 `c456ee3b96db2a033eb4dd5ac3f986a4a2bd7bb1e3559e355e7bd3ff867de84b`，已安装且设备哈希一致。真机显式重开旧坏会话 `conv_1796264330534`：一条 user + 一条 assistant，assistant 历史正文 615 字符正常显示，重复 user 消失；新发送 `CHAT_HISTORY_ID_FIX_OK` 后按 taskId 重开，仍为一条 user + 一条 assistant，pass。

## 5. 安全边界

- 不自动 fallback 到其它提供商或 Apex。
- 不重放歧义已接受聊天。
- 不改变 MITM 默认关闭、保活 opt-out 与重启锚点。
- 不记录 token/prompt/body。
- 不承诺 exactly-once。

## 6. 证据

`core/works/evidence/amoo-unified-entry-20261203/`；后续 ID 碰撞修复见 `core/works/evidence/chat-history-id-fix-20261203/`。
