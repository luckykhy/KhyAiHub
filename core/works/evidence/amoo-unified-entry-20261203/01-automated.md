# 自动测试记录

日期：2026-12-03

## Dart 格式与静态分析

命令：

```text
dart format --output=none --set-exit-if-changed <26 个任务 Dart 文件>
dart analyze <26 个任务 Dart 文件>
```

结果：

- format：26/26 无变化。
- analyze：0 error / 0 warning；10 条既存 info（Material 弃用、`builtin_tools.dart` 既有花括号风格、`model_picker_sheet.dart` 既有 initializing formal 风格、测试文件既有 import 提示）。

## Flutter 定向测试

命令：

```text
flutter test test/chat_destination_test.dart \
  test/drivers/chat_target_route_test.dart \
  test/model_picker_sheet_test.dart \
  test/drivers/app_driver_registry_test.dart \
  test/app_config_test.dart \
  test/built_in_keys_endpoints_test.dart \
  test/drivers/amoo_driver_test.dart \
  test/amoo_ui_test.dart \
  test/settings_provider_dropdown_test.dart \
  test/settings_amoo_driver_switch_test.dart \
  test/builtin_tools_message_test.dart --reporter expanded
```

结果：`blocked`。11 个套件均在 `flutter_tester.exe` 启动时被 Windows Application Control / WDAC 拒绝，0 tests executed，不计为通过。

## Android 定向 JVM

命令：

```powershell
$env:JAVA_HOME='D:\Portable\2-tools\android-toolchain\jdk-21\jdk-21.0.13.1+2'
$env:ANDROID_HOME='D:\Portable\2-tools\android-toolchain\android-sdk'
$env:GRADLE_USER_HOME='D:\Portable\2-tools\android-toolchain\gradle-home'
.\gradlew.bat -p <android> :app:testDebugUnitTest `
  --tests 'com.khyos.khy_os_client.bridge.DriverGateTest' `
  --tests 'com.khyos.khy_os_client.bridge.AmooMasterGateTest' `
  --tests 'com.khyos.khy_os_client.bridge.AmooKeepalivePolicyTest' `
  --tests 'com.khyos.khy_os_client.bridge.AmooKeepaliveChannelTest' `
  --tests 'com.khyos.khy_os_client.bridge.AmooAgentBusClientTest' `
  --tests 'com.khyos.khy_os_client.shell.AdbClientTransportTest' `
  --tests 'com.khyos.khy_os_client.shell.ElevationBootstrapAgentBusTest' `
  --tests 'com.khyos.khy_os_client.bridge.AmooCommandRouteTest' `
  --tests 'com.khyos.khy_os_client.bridge.ToolsAvailabilityTest' `
  --console=plain --max-workers=1 --no-build-cache
```

结果：`BUILD SUCCESSFUL`，56 tests / 0 failures / 0 errors。

- `AmooAgentBusClientTest`：5
- `AmooCommandRouteTest`：14
- `AmooKeepaliveChannelTest`：1
- `AmooKeepalivePolicyTest`：7
- `AmooMasterGateTest`：5
- `DriverGateTest`：5
- `ToolsAvailabilityTest`：12
- `AdbClientTransportTest`：5
- `ElevationBootstrapAgentBusTest`：2

新增 master-gate 覆盖：禁用时 8899 不启动、请求返回 403、七个 Amoo 原生工具拒绝、keepalive 失效但不删除 opt-in、启用时行为不变。

## 代码审查后修正

- 修正 Dart extension 静态派发问题：`selectableAsDestination` 改为 `Driver` 抽象成员，三个 `implements Driver` 的实现补齐 getter；测试通过 `Driver` 接口读取，Amoo 稳定为 false。
- 修正 Amoo 消息 source：由 `destination.isAmoo` 推导为 `amoo`。
- 修正 Amoo 请求配置：显式 `apiKey: ''`，避免旧用户 key 覆盖运行时本机令牌。
- 修正 keyless Amoo 配置加载：不再被默认云提供商 effective 配置覆盖。
- 修正 `currentAmooModel` 空值编译问题。

## 仓库守卫（最终）

- `check-agent-rules.js`：38 个任务文件，0 error / 1 warning；warning 为 `pc_bridge_driver.dart:119` 既存 `connecting` 状态文案。
- `check-change-safety.js`：38 文件合并触发低成本模型 20 文件上限（`changed-count-error`）；按 19 + 19 两组重跑均 exit 0，只有文件数 warning，未发现凭据/敏感路径 finding。
- `check-repo-layout.js`：entry-buffer 已恢复基线 2458；仍因既存 `runtime/node/backend/.khy` 影子目录 exit 1。本任务未创建或清理该目录。
- `check-gov-rules.js`：exit 0。
- `check-feature-ownership.js`：33 个能力域/域名，0 error / 3 既存 warning。
- `check-data-layout.js --no-tiers`：S1 观察者档，exit 0；记录 235 条待归位项，不阻断。
- `check-style-refs.js`：全量，0 error / 28 既存 warning，exit 0。
- `check-copyright-readiness.js`：0 error / 7 warning，exit 0；无上游分支导致署名范围未检查，另有既存名称/Vue 样式/许可证警告。

共享工作树仍有其它会话改动；以上显式文件集只覆盖本任务，不代表整树门禁全绿。
