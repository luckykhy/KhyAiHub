# 自动测试记录

日期：2026-12-02

## PC relay

命令：

```text
node --test runtime/node/backend/src/services/domain/network/amoo/amooMitm/amooMitm.test.js
  runtime/node/backend/src/services/domain/network/amoo/amooMitm/amooMitmConfig.test.js
  runtime/node/backend/src/services/domain/network/amoo/amooMitm/amooMitmPolicy.test.js
  runtime/node/backend/src/services/domain/network/amoo/amooMitm/amooMitmServer.test.js
  runtime/node/backend/src/services/domain/network/amoo/amooMitm/index.test.js
```

结果：`tests 10 / pass 10 / fail 0`。

覆盖：SSE 流式、无伪造 Content-Length、relay token、原始 Authorization 恢复、域名白名单、公网 DNS 解析、请求体上限。

## Android Amoo MITM

命令：

```text
gradlew :app:testDebugUnitTest --tests "com.khyos.khy_os_client.bridge.amoo.*"
```

结果：`BUILD SUCCESSFUL`，9/9 通过。

覆盖：`AmooAuthStoreTest`、`AmooCertificateCodecTest`、`AmooPacketCodecTest`（含 AAAA 空响应）。

## 旧 APK 依赖守卫

命令：

```text
node --test scripts/tests/check-no-amoomitm-dependency.test.js
node scripts/ci/check-no-amoomitm-dependency.js
```

结果：4/4 通过；全仓运行时扫描 0 引用。

## Flutter

命令：

```text
flutter test test/amoo_mitm_card_test.dart test/apex_fallback_test.dart
  test/amoo_local_credential_test.dart test/built_in_keys_endpoints_test.dart
  test/app_config_test.dart test/amoo_turn_test.dart
```

结果：89 项通过；`amoo_mitm_card_test.dart` 因 Windows Application Control 阻止 `flutter_tester.exe` 未能加载，未计为通过。

## Android 全量 JVM

命令：

```text
gradlew :app:testDebugUnitTest
```

结果：965 tests，3 failed。失败均为本次未修改的存量用例：

- `AmooAgentBusClientTest.emptyMessagesGetSafeDefaultPrompt`
- `AmooSelfDescTest.renderStatesTheLimitKhyOsAlsoCannotCross`
- `UiAdviceTest.loopStartAnswersWithAFailureCodeNotASuccessAndADeadLoop`

本次 Amoo MITM 8 项全部通过。

## Dart analyze

命令：

```text
dart analyze lib/ui/widgets/amoo_mitm_card.dart
```

结果：0 error，1 条既存 `package:flutter/material.dart` 弃用 info。

## 仓库守卫

- `check-agent-rules`：通过，23 个文件无违规。
- `check-gov-rules`：通过。
- `check-change-safety`：仅因本次改动集 24 个文件超过 20 文件阈值报 `changed-count-error`；未报告密钥或敏感路径问题。
- `check-repo-layout`：既有 `runtime/node/backend/.khy` 影子目录导致红灯；该目录创建于 2026-12-01 23:33，本次未创建、未清理。
