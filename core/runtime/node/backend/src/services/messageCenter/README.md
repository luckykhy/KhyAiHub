# Message Center

Khy 内部跨会话消息中心的权威服务。覆盖 CLI、Web、Mobile、Teammate 与 Worker 会话，不复制完整 AI transcript。

## Responsibilities

- Canonical session descriptors and owner-scoped source-ID aliases.
- Immutable messages with server-assigned per-session sequence numbers.
- User read cursors, device replay cursors, runtime consumption records.
- Notifications, preferences, tombstones, retention, and replay reset markers.
- Transactional change feed and best-effort live event publication.

## Storage

`message-center.db` is T0 authoritative state and must be resolved through `utils/dataHome.getProjectDataPath('message-center.db')`. Never create a second `.khy` tree or write the database through a cwd-relative path.

## Invariants

1. SQLite commit precedes live fan-out.
2. Message/event sequence numbers are never reused.
3. Read cursors only move forward.
4. Device ACK means locally admitted, not human-read.
5. Every operation is owner-scoped; inaccessible objects return 404.
6. Legacy `teammateBus` and cross-platform v1 frames remain compatibility adapters.
