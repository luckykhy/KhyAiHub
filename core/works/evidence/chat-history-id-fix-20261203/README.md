# 会话重开后提示词重复、助手回复消失：修复证据

日期：2026-12-03  
问题：Amoo 对话从任务记录重新打开后，同一句提示词显示两次，助手回复不可见。

## 根因

消息 ID 未持久化。user 与 assistant 占位常在同一毫秒创建；旧记录重载时两条消息都用 `timestamp.millisecondsSinceEpoch` 作为 ID，导致 `ChatRowStore` 复用同一个 notifier，assistant 行被渲染成第二条 user 气泡。

这不是重复发送：`_mainSendInFlight` 已同步阻止重复提交，`_dispatchSend()` 只有一个调用点。

## 修复

- `ChatMsg` 可选持久化稳定 `id`，旧 JSON 缺字段兼容。
- 新增 `conversationMessageId()`：新记录使用持久化 ID；旧记录按 `conversationId + index + role + timestamp` 生成唯一回退 ID。
- `chat_screen_new.dart` 与 `longcat_chat_screen.dart` 保存/重载统一使用稳定 ID。
- JSONL 迁移优先保留稳定 ID；旧记录保持原复合 ID。
- 不做相同文本去重，合法重复发送仍保留。

## 证据文件

- `01-automated.md`：格式、静态分析、纯 Dart 断言、Flutter/WDAC 与仓库守卫。
- `02-device.md`：旧坏记录重开恢复与新发送项未测说明。
- `03-apk.md`：构建、签名、安装与产物指纹。

## 验收结论

- 旧记录 `conv_1796264330534` 的 user/assistant 毫秒时间戳相同，旧加载器会生成相同 ID。
- 安装修复后显式重开：一条 user + 一条 assistant，assistant 历史正文（615 字符）正常显示，重复 user 消失。
- 新发送→任务记录重开：`CHAT_HISTORY_ID_FIX_OK` 收到 assistant 回复，按 taskId 重开后仍为一条 user + 一条 assistant，pass。
