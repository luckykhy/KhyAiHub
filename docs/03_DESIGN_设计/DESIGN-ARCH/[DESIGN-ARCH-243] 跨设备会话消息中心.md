# [DESIGN-ARCH-243] 跨设备会话消息中心

## 背景与目标

Khy OS 现有 `teammateBus`、`notificationPort` 与跨设备 WebSocket 各自只解决一部分问题：前者是进程内 destructive inbox，后者是有损通知缓冲，跨设备链路没有持久历史、未读状态与回放契约。

本设计为 Khy 内部 CLI、Web、Mobile、Teammate、Worker 会话提供统一消息中心：到达通知、会话列表、未读数、历史、回复、通知偏好与跨设备同步。外部 Claude/Codex/opencode 进程接入不在本期范围。

## 决策

1. **SQLite 是权威真源。** `message-center.db` 登记为 T0 authoritative state，经 `utils/dataHome.getProjectDataPath()` 取址。消息与 change event 在同一事务提交，WebSocket 只做尽力而为的实时扇出。
2. **顺序由服务端分配。** 每个会话使用单调 `seq`，每个 owner 使用单调 `eventSeq`。客户端以 `(sessionId, seq)` 与 `eventId` 幂等去重。
3. **身份先规范化。** canonical session + owner-scoped alias map 统一 CLI、Web、Mobile、Teammate、Worker 身份；设备/连接 ID 只作传输身份。
4. **已读与回放分离。** 用户级 read cursor 只前进；设备级 replay cursor 只表示本地已接收。打开线程即把该用户全局已读。
5. **回放而不是假设可靠。** 断线设备从 SQLite 补拉；超过保留窗口时返回 `reset_required`，必须拉取新快照，不能静默跳 gap。
6. **Agent 注入按会话隔离。** `toolUseLoopCore` 仅在宿主提供可信 owner/runtime context 时消费 canonical session 消息；旧 `teammateBus` 签名保持兼容。
7. **协议向前兼容。** 新帧使用 `message:center:*` 命名空间与 protocol v2；旧 `message:send`、`notification`、session handoff 保留。
8. **三端共享契约。** `@khy/core/contracts` 定义 canonical 词汇，后端 CJS、Web ESM/CJS、Dart codec 以 parity test 对齐。

## 数据模型

- `canonical_sessions`：owner、来源、标题、runtime lease/generation、最后消息 seq、purged_before_seq。
- `session_identity_map`：owner + identity kind/value 到 canonical session 的唯一映射。
- `messages`：不可变消息、per-session seq、sender、clientMessageId 幂等键与 payload hash。
- `session_read_state`：用户级单调已读游标。
- `owner_replay_events`：owner 级有序变更流。
- `device_replay_cursors`：设备级回放游标。
- `notifications` / `notification_preferences`：通知状态与 revisioned 偏好。
- `runtime_message_consumption`：Agent turn 注入记录，崩溃边界按 at-least-once 对账。
- `message_center_tombstones`：删除、清理与保留窗口标记。

## 保留与默认策略

- 消息 90 天，不活跃会话 180 天，通知与 change event 30 天，tombstone 至少 30 天。
- 默认通知用户/Agent 消息、提及、完成与错误；普通系统消息静默。
- 手机本期只做前台/重连同步，不做 OS 后台推送。

## 界面与交互

- TUI：`Ctrl+X` 打开消息中心（`Ctrl+M` 与 Enter 同字节，弃用），支持会话、通知、偏好三视图；关闭时到达消息折叠为通知并更新状态栏未读徽章。
- Web：`/messages` 与 `/messages/:sessionId`，复用现有会话列表、Element Plus 与 cross-platform store。
- Mobile：聊天页顶部邮件入口，消息中心三页签 + 独立线程页；BridgeLink 处理 v2 帧，SQLite 缓存与 outbox 保证离线回复。

## 验证

- 存储：schema 幂等、owner 隔离、seq 单调、幂等发送、read cursor 不回退、tombstone/retention reset。
- 传输：v1 兼容、v2 握手、断线补拉、重复事件、ACK 丢失、跨用户拒绝、syncServer/deviceLink 协议一致。
- Agent：并发会话不串台、stale runtime 拒绝、崩溃后可检测重复注入。
- 三端：TUI 真 Ink 挂载与 80×24/80×12 帧高；Web build + store/protocol/nav tests；Mobile codec/repository/UI tests（当前主机无 Flutter/Dart 工具链时如实记录未跑）。
