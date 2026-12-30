# APK 构建、签名与安装

日期：2026-12-03

## 构建

```text
JAVA_HOME=D:\Portable\2-tools\android-toolchain\jdk-21\jdk-21.0.13.1+2
ANDROID_HOME=D:\Portable\2-tools\android-toolchain\android-sdk
GRADLE_USER_HOME=D:\Portable\2-tools\android-toolchain\gradle-home
flutter build apk --debug --no-pub
```

首次构建被残留 Ninja 占用 `.ninja_deps` 阻断；清理后 CMake 缓存配置损坏。删除仅本次 Debug 的生成目录 `android/app/.cxx/Debug/6t1g2m2t` 与对应 `build/app/intermediates/cxx/Debug/6t1g2m2t` 后重建成功，未改源码或构建配置。

结果：`✓ Built build\app\outputs\flutter-apk\app-debug.apk`。

## 签名

复用 `android/khyos-release.keystore`，密码从 `android/key.properties` 读取，经瞬态环境变量传给 apksigner，未写入日志或新文件。

签名证书 SHA-256：

```text
cb16f14c57a3622e95f9ed6b63c82705deac7d994606df104850f5ef0bb9f93d
```

## 产物

```text
build/app/outputs/flutter-apk/app-debug-chat-history-id-fix-v1-signed.apk
bytes: 220796544
sha256: c456ee3b96db2a033eb4dd5ac3f986a4a2bd7bb1e3559e355e7bd3ff867de84b
```

apksigner 验证：v2/v3 scheme true。

## 安装

```text
adb -s <StepX-id> install -r app-debug-chat-history-id-fix-v1-signed.apk
```

结果：`Success`。

设备 base.apk SHA-256 复验：

```text
c456ee3b96db2a033eb4dd5ac3f986a4a2bd7bb1e3559e355e7bd3ff867de84b
```

## 真机验收

- 已安装 APK 与签名产物 SHA-256 一致。
- 显式打开用户反馈的旧会话 `conv_1796264330534`：只显示一条 user 和一条 assistant，不再重复 user；assistant 历史正文长度 615，确认已保存。
- 新发送→任务记录重开：在后续共享构建上发送 `CHAT_HISTORY_ID_FIX_OK`，收到回复后以 taskId `chat-1796269766152521` 重开，仍为一条 user + 一条 assistant，pass。
- 后续共享构建设备指纹：220800640 bytes，SHA-256 `f65a7d4c3ba5ac5f86ed69a3ece35e89d5229c0776d86cf11af0212a76561311`。详见 `02-device.md`。
