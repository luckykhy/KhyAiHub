# APK 构建与安装

日期：2026-12-03

## 构建

```text
JAVA_HOME=D:\Portable\2-tools\android-toolchain\jdk-21\jdk-21.0.13.1+2
ANDROID_HOME=D:\Portable\2-tools\android-toolchain\android-sdk
GRADLE_USER_HOME=D:\Portable\2-tools\android-toolchain\gradle-home
flutter build apk --debug --no-pub
```

结果：`✓ Built build\app\outputs\flutter-apk\app-debug.apk`。

## 签名

复用 `android/khyos-release.keystore`，密码从 `android/key.properties` 读取，未写入日志。

签名证书 SHA-256：

```text
cb16f14c57a3622e95f9ed6b63c82705deac7d994606df104850f5ef0bb9f93d
```

## 产物

```text
build/app/outputs/flutter-apk/app-debug-amoo-unified-v1-signed.apk
bytes: 220763776
sha256: c2a03390f42158c8dc3d6616ab32175f13ecc8393c769dc90dbc1aa48c2659d5
```

## 安装

```text
adb -s <StepX-id> install -r app-debug-amoo-unified-v1-signed.apk
```

结果：`Success`。

设备 base.apk SHA-256 复验：

```text
c2a03390f42158c8dc3d6616ab32175f13ecc8393c769dc90dbc1aa48c2659d5
```

## 真机冒烟

- 单 composer、无 `问 amoo` 卡片。
- 模型选择器只有一个 Amoo 组，driver 组无 Amoo。
- `openclaw/main` 聊天收到助手回复。
- 总开关关闭时 8899 停止，开启后恢复。
- MITM 保持默认关闭。
- 手机重启后桥自动启动，AgentBus 恢复后 `HEALTHY`。
