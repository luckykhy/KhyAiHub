# Amoo 统一入口交接清单

日期：2026-12-03  
状态：已实施，主要真机验收通过；未提交、未 push。共享分支为其它会话切换的 `feat/message-center`，禁止切分支或 `git add -A`。

## 核心源码

- `delivery/channel/mobile/khy-os-client-app/lib/core/services/chat_destination.dart`（新增）
- `delivery/channel/mobile/khy-os-client-app/lib/core/config/app_config.dart`
- `delivery/channel/mobile/khy-os-client-app/lib/core/config/built_in_keys.dart`
- `delivery/channel/mobile/khy-os-client-app/lib/core/drivers/driver.dart`
- `delivery/channel/mobile/khy-os-client-app/lib/core/drivers/driver_registry.dart`
- `delivery/channel/mobile/khy-os-client-app/lib/core/drivers/app_driver_registry.dart`
- `delivery/channel/mobile/khy-os-client-app/lib/core/drivers/amoo_driver.dart`
- `delivery/channel/mobile/khy-os-client-app/lib/core/drivers/local_driver.dart`
- `delivery/channel/mobile/khy-os-client-app/lib/core/drivers/pc_bridge_driver.dart`
- `delivery/channel/mobile/khy-os-client-app/lib/core/drivers/script_driver.dart`
- `delivery/channel/mobile/khy-os-client-app/lib/ui/screens/chat_screen_new.dart`
- `delivery/channel/mobile/khy-os-client-app/lib/ui/widgets/model_picker_sheet.dart`
- `delivery/channel/mobile/khy-os-client-app/lib/ui/screens/settings_screen_new.dart`
- `delivery/channel/mobile/khy-os-client-app/lib/core/tools/builtin_tools.dart`

## 原生与保活/重启

- `delivery/channel/mobile/khy-os-client-app/android/app/src/main/java/com/khyos/khy_os_client/bridge/AmooOpenAiServer.java`
- `delivery/channel/mobile/khy-os-client-app/android/app/src/main/java/com/khyos/khy_os_client/bridge/AmooRecoveryPolicy.java`（新增）
- `delivery/channel/mobile/khy-os-client-app/android/app/src/main/java/com/khyos/khy_os_client/bridge/AmooKeepaliveSupervisor.java`（新增）
- `delivery/channel/mobile/khy-os-client-app/android/app/src/main/java/com/khyos/khy_os_client/bridge/AmooKeepaliveChannel.java`（新增）
- `delivery/channel/mobile/khy-os-client-app/android/app/src/main/java/com/khyos/khy_os_client/bridge/BridgeService.java`
- `delivery/channel/mobile/khy-os-client-app/android/app/src/main/kotlin/com/khyos/khy_os_client/MainActivity.kt`
- `delivery/channel/mobile/khy-os-client-app/android/app/src/main/kotlin/com/khyos/khy_os_client/KhyAccessibilityService.kt`

## 测试

- `test/chat_destination_test.dart`（新增）
- `test/drivers/chat_target_route_test.dart`
- `test/model_picker_sheet_test.dart`
- `test/drivers/app_driver_registry_test.dart`
- `test/app_config_test.dart`
- `test/built_in_keys_endpoints_test.dart`
- `test/drivers/amoo_driver_test.dart`
- `test/amoo_ui_test.dart`
- `test/settings_provider_dropdown_test.dart`
- `test/settings_amoo_driver_switch_test.dart`
- `test/builtin_tools_message_test.dart`
- `android/app/src/test/java/com/khyos/khy_os_client/bridge/AmooMasterGateTest.kt`（新增）
- `android/app/src/test/java/com/khyos/khy_os_client/bridge/AmooKeepalivePolicyTest.java`（新增）
- `android/app/src/test/java/com/khyos/khy_os_client/bridge/AmooKeepaliveChannelTest.java`（新增）
- `android/app/src/test/java/com/khyos/khy_os_client/shell/AdbClientTransportTest.kt`（新增）
- `android/app/src/test/java/com/khyos/khy_os_client/shell/ElevationBootstrapAgentBusTest.kt`（新增）

## 文档与证据

- `docs/03_DESIGN_设计/DESIGN-ARCH/[DESIGN-ARCH-241] 统一 Amoo 提供商入口与原生自动化边界.md`（新增）
- `docs/03_DESIGN_设计/DESIGN-ARCH/00_INDEX_DESIGN-ARCH-总目录.md`
- `docs/03_DESIGN_设计/00_INDEX_设计-分类索引.md`
- `docs/04_IMPL_实现/其它实现/[IMPL-DOC-008] Amoo 统一提供商入口实施记录.md`（新增）
- `docs/04_IMPL_实现/其它实现/00_INDEX_其它实现-总目录.md`
- `docs/04_IMPL_实现/00_INDEX_实现-分类索引.md`
- `docs/04_IMPL_实现/其它实现/[IMPL-DOC-003] Amoo AgentBus OpenAI 适配器实现.md`
- `docs/10_规范/registry/FEATURE-OWNERSHIP.json`
- `core/works/evidence/amoo-unified-entry-20261203/`
- 对应 `docs/html/` 与证据 `.html` 孪生由 `scripts/docs/build_docs_site.js` 生成。

## 验证结论

- Android 定向 JVM：56/56 通过。
- 真机：单 composer、唯一 Amoo 模型组、`openclaw/main` 聊天、总开关停/启 8899、MITM 独立、重启恢复 `HEALTHY`。
- Flutter：11 个定向套件被 WDAC 阻断，0 tests executed，记 blocked。
- 守卫：agent-rules 0 error；change-safety 分 19+19 两组通过；gov/data/style/copyright 通过；feature-ownership 0 error。
- 既存阻断：`check-repo-layout` 因 `runtime/node/backend/.khy` 影子目录 exit 1；共享工作树还有其它会话未提交改动。

## 后续构建约束

- 普通 Amoo 对话必须继续经 `ChatDestinationResolver` → `AmooStreamClient` → `127.0.0.1:8899/v1`。
- 不得恢复 `AmooTaskCard` 生产挂载、第二个 composer 或 Amoo driver 对话目标。
- Apex/无障碍只保留为 `amoo_ask`/`loop_*` 高级工具，不得成为 AgentBus 静默 fallback。
- 总开关关闭时不得静默切到其它提供商；保活与 MITM 偏好保持独立。
- 不提交、不 push、不 bump 版本；如确需提交，只显式暂存本清单文件并核对 `--cached`。
