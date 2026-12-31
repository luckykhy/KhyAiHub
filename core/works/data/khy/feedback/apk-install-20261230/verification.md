# 真机安装验证

- 日期：2026-12-30
- 设备：PZ261A / Android 16 / `192.168.2.84:36977`
- 包名：`com.khyos.khy_os_client`
- 安装方式：`adb install -r`，保留应用数据
- APK：`apk/khy-os-client-app/build/app/outputs/flutter-apk/app-debug-khy-signed.apk`
- APK SHA-256：`bbd5ea63328f07e9e6d47f4b6d692d0041d73dd2e7bc4397913ca2d6a541f34e`
- 签名 SHA-256：`cb16f14c57a3622e95f9ed6b63c82705deac7d994606df104850f5ef0bb9f93d`（与设备原包一致）

## 结果

- `adb install -r`：`Success`
- `adb shell am start -W -n com.khyos.khy_os_client/.MainActivity`：`Status: ok`，`TotalTime: 697ms`
- 截屏确认最新 `chat-input-dock` 紧凑布局已生效，目录/模型、输入框、发送按钮和统计栏均可见。
- 未卸载应用，未清除数据。

## 备注

- 截图中应用内桌宠覆盖输入区左侧，为既有层叠关系，本轮未调整。
