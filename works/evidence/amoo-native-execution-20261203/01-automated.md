# 自动验证

日期：2026-12-03

## JVM

```text
:app:testDebugUnitTest \
  --tests com.khyos.khy_os_client.bridge.AmooAgentBusClientTest \
  --tests com.khyos.khy_os_client.bridge.AmooArtifactStoreTest \
  --tests com.khyos.khy_os_client.bridge.AmooToolCallAdapterTest
```

结果：`BUILD SUCCESSFUL`，25 tests / 0 failures / 0 errors。

- `AmooAgentBusClientTest`：9
- `AmooArtifactStoreTest`：2
- `AmooToolCallAdapterTest`：14

新增覆盖：计划文本先于工具、pending timeout、tool result 回填、明确错误、路径穿越、native 成功结果过滤、ZCode 动态契约与路径 confinement。

## Flutter / Dart

```text
flutter test test/task_completion_guard_test.dart \
  test/amoo_artifact_importer_test.dart \
  test/amoo_native_turn_runner_test.dart --reporter expanded
```

结果：核心 3 套件曾 13/13 passed；最终加入 `amoo_stream_client_test.dart` 的集成复跑被 WDAC 阻断，4 套件均 0 tests executed，记 blocked，不冒充最终全绿。

纯 Dart 运行时断言：

```text
dart --packages=<app>/.dart_tool/package_config.json run \
  works/data/khy/T4-transient/tmp/amoo-native-execution-check.dart
```

结果：`Amoo native completion/importer runtime assertions: PASS`。

Dart analyze：集成文件 0 error / 0 warning；1 条既存 Material deprecation info。

## 说明

- Flutter `chat_screen_new` 与 `AmooStreamClient` 接线由协作会话完成，需在其最终版本上复跑。
- 真机与 APK 指纹待接线完成后补记。
