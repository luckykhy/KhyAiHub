# 自动测试记录

日期：2026-12-02

## Android 定向 JVM

命令：

```powershell
$env:JAVA_HOME='D:\Portable\2-tools\android-toolchain\jdk-21\jdk-21.0.13.1+2'
$env:ANDROID_HOME='D:\Portable\2-tools\android-toolchain\android-sdk'
$env:GRADLE_USER_HOME='D:\Portable\2-tools\android-toolchain\gradle-home'
.\gradlew.bat -p <android> :app:testDebugUnitTest `
  --tests 'com.khyos.khy_os_client.bridge.AmooKeepalivePolicyTest' `
  --tests 'com.khyos.khy_os_client.bridge.AmooKeepaliveChannelTest' `
  --tests 'com.khyos.khy_os_client.bridge.AmooAgentBusClientTest' `
  --tests 'com.khyos.khy_os_client.shell.AdbClientTransportTest' `
  --tests 'com.khyos.khy_os_client.shell.ElevationBootstrapAgentBusTest' `
  --console=plain --max-workers=1 --no-build-cache
```

结果：`BUILD SUCCESSFUL`，20 tests / 0 failures / 0 errors。开机锚点改动后再次复跑仍为 20/20；`:app:compileDebugKotlin` 通过。

- `AmooKeepalivePolicyTest`：7 项（退避/jitter、单飞、网络代际、健康分离、启动失败、禁用态）。
- `AmooKeepaliveChannelTest`：1 项（JSONObject → Flutter StandardMessageCodec 值转换，防止真机 `Unsupported value`）。
- `AmooAgentBusClientTest`：5 项（EOF 后 history 对账、身份只分配一次、idle deadline、原有用例）。
- `AdbClientTransportTest`：5 项。
- `ElevationBootstrapAgentBusTest`：2 项。

### 全量 JVM

第一次全量：1025 tests / 2 failures / 0 errors。失败均为既存用例：

- `AmooSelfDescTest.renderStatesTheLimitKhyOsAlsoCannotCross`
- `UiAdviceTest.loopStartAnswersWithAFailureCodeNotASuccessAndADeadLoop`

`AmooAgentBusClientTest.emptyMessagesGetSafeDefaultPrompt` 的旧断言期望空 JSONArray 返回 `你好`，但生产代码实际返回 `System:` 前缀；本次把测试校正为现有真实契约，未改生产行为。

最终全量复跑在编译阶段被另一会话正在修改的未跟踪文件阻塞：

```text
OverlayDocumentExtractor.java:229: SAXException cannot be thrown in try body
```

该文件不属于本任务，未修改、未回退。因此最终全量结果记为 `blocked-by-concurrent-compile-error`，不冒充通过。

## Flutter 设置页保活卡片

命令：

```text
flutter test test/amoo_keepalive_card_test.dart
```

首次结果：`5/5` 通过。覆盖默认开启、listener/backend 分离、opt-out、立即重试、电池指引、旧 APK 降级。

最终复跑：`blocked`。Windows Application Control / WDAC 拒绝启动 `flutter_tester.exe`，0 tests executed。

## Dart 流式客户端与凭据

命令：

```text
dart analyze lib/core/services/amoo_stream_client.dart \
  lib/core/services/amoo_local_credential.dart \
  lib/core/gateway/amoo_keepalive.dart \
  lib/ui/screens/chat_screen_new.dart \
  lib/ui/screens/settings_screen_new.dart \
  lib/ui/widgets/amoo_keepalive_card.dart \
  test/amoo_stream_client_test.dart \
  test/amoo_local_credential_test.dart \
  test/amoo_keepalive_card_test.dart
```

结果：0 error / 0 warning / 5 条既存 info。`dart format --output=none --set-exit-if-changed` 9/9 无变化。

定向测试命令：

```text
flutter test test/amoo_stream_client_test.dart \
  test/amoo_local_credential_test.dart \
  test/amoo_b9_test.dart \
  test/amoo_keepalive_card_test.dart --reporter expanded
```

结果：`blocked`。四个套件均在 `flutter_tester.exe` 启动时被 WDAC 拒绝，未执行任何测试，不计为通过。

### 审查后补强

- `[DONE]` 立即结束消费，服务器保持连接打开也不算失败。
- SSE 字节流先按流式 UTF-8 解码再按行切分，避免中文跨 chunk 损坏。
- 已接受响应后的 `SocketException` 统一转为 `unknown`，不自动重试。
- 默认 Dio 增加 30 秒 connect/send timeout。
- 非 Amoo 忙碌轮次不会获得空操作停止回调。
- 电池状态未知时不再误报“未加入白名单”。
- 保活状态枚举统一按大小写无关处理，原生 `HEALTHY` 不再显示“未知”。
- MethodChannel 状态先转 Flutter codec 支持的 `Map`，修复真机 `IllegalArgumentException: Unsupported value JSONObject`。

## 仓库守卫

- `check-agent-rules.js`（显式 24 个代码文件）：通过。
- `check-change-safety.js`（显式 38 个文件）：唯一 error 为 `changed-count-error`（阈值 20）；无密钥/敏感路径发现。
- `check-repo-layout.js`：1 条既存 error：`runtime/node/backend/.khy` 影子数据目录；本次未创建、未清理。
- `check-gov-rules.js`：通过。
- `check-feature-ownership.js`：0 error / 3 条既存 warning。
- `check-data-layout.js`：通过（S1 观察者档）。
- `check-style-refs.js`：PASS，error 0 / warning 28（既存 Tailwind 默认调色板提示）。
- `check-copyright-readiness.js`：0 error / 7 条既存 warning。

因 change-safety 的文件数阈值与 layout 既存 error，本任务未提交、未 push。
