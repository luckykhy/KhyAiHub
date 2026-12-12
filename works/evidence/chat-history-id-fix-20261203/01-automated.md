# 自动验证

日期：2026-12-03

## Dart 格式

- 新增 `conversation_message_id.dart` 与 `conversation_message_id_test.dart`：`dart format --output=none --set-exit-if-changed` 通过。
- 未对既有文件执行整文件格式化，避免无关格式漂移。

## Dart 静态分析

命令：

```text
dart analyze <8 个改动 Dart 文件>
```

结果：exit 0；0 error / 0 warning；10 条既存 info（Material 弃用、longcat 既有风格、conversation_migrate 既有 initializing formal 提示）。

## 纯 Dart 运行时断言

命令：

```text
dart --packages=<app>/.dart_tool/package_config.json run \
  works/data/khy/T4-transient/tmp/conversation-message-id-check.dart
```

结果：

```text
conversation_message_id runtime assertions: PASS
```

覆盖：持久化 ID 原样保留、同毫秒 user/assistant 回退 ID 不碰撞、旧记录回退 ID 确定。

源码接线断言：`chat_screen_new.dart` 保存 `m.id`、重载调用 `conversationMessageId()`，方法顺序正确，PASS。

## Flutter 定向测试

命令：

```text
flutter test test/conversation_message_id_test.dart \
  test/reasoning_persist_wiring_test.dart \
  test/conversation_migrate_test.dart --reporter expanded
```

结果：`blocked`。3 个套件均在 `flutter_tester.exe` 启动时被 Windows Application Control / WDAC 拒绝，0 tests executed，不计为通过。

## 仓库守卫

- `check-agent-rules.js`：8 文件，0 violation，exit 0。
- `check-change-safety.js`：8 文件，no safety findings，exit 0。
- `git diff --check`：exit 0。
- `check-repo-layout.js`：仍因既存 `runtime/node/backend/.khy` 影子目录 exit 1；entry-buffer 为基线 2458，本任务未新增结构债务。
