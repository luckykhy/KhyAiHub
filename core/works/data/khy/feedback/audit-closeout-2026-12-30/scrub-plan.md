# 删除/隔离计划

- 删除（重搓）：`delivery/channel/mobile/khy-os-client-app/lib/core/services/device_control.dart`。证据：新真源 `apk/khy-os-client-app/lib/core/services/device_control.dart` 包含旧文件全部能力且新增 auto-pair/bridge/APK icon 等方法；diff 仅显示新增与格式调整。
- 隔离（不删除）：`delivery/channel/mobile/khy-os-client-app/build` 与 `core/delivery/channel/mobile/khy-os-client-app/build`。证据：均为 Flutter 构建目录，迁移真源已指向 `apk/`；按 LAYOUT-004 只隔离到 T4 housekeeping 并留 manifest。
- 不处理：`core/delivery/channel/khyquant/`、`core/delivery/extension/`、`terminal/` 等新真源源码。
