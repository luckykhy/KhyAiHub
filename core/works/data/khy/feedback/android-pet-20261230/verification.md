# Android 桌宠接入验证记录

- 日期：2026-12-30
- 范围：Amoo 素材复用、原生系统桌宠、保留应用内桌宠、Khy 全状态联动。
- 真机状态：未安装、未做真机视觉/触控验收。

## 自动化验证

| 检查 | 结果 |
|---|---|
| `gradlew :app:testDebugUnitTest --tests com.khyos.khy_os_client.bridge.PetPolicyTest --no-daemon` | `BUILD SUCCESSFUL` |
| `flutter test test/khy_pet_test.dart` | `27 pass` |
| `dart analyze lib/ui/widgets/khy_pet.dart test/khy_pet_test.dart` | 0 error / 0 warning；2 个既有 `material.dart` deprecation info |
| `dart analyze lib/core/services/device_control.dart lib/ui/screens/settings_screen_new.dart` | 0 error；既有 unused import/field 与 empty catch info/warning |
| `flutter build apk --debug --no-pub` | `Built build/app/outputs/flutter-apk/app-debug.apk` |

## 安装包核对

- APK：`apk/khy-os-client-app/build/app/outputs/flutter-apk/app-debug.apk`
- 大小：`222938801` bytes
- SHA-256：`b43a2894f873ab879f5d7c8cb232c30c6476c32bc4e4cfc8d4c494d4bd508c66`
- 合并 Manifest 含 `com.khyos.khy_os_client.bridge.PetOverlayService`，`exported=false`，`foregroundServiceType=specialUse`。
- Flutter 资产含 31 个 Amoo WebP 与 `SOURCE.json`。
- 权限集合未新增；复用既有 `SYSTEM_ALERT_WINDOW` 与 `FOREGROUND_SERVICE_SPECIAL_USE`。

## 既有问题

- 全量 `flutter analyze` 仍被 `test_driver/integration_test.dart` 缺少 `integration_test` 依赖阻断（既有问题，未改）。
- 全量分析另有大量既有 deprecation/unused 告警，未在本轮顺手清理。
