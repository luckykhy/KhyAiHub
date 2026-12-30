# APK 构建与安装

日期：2026-12-02

## 构建

```text
JAVA_HOME=D:\Portable\2-tools\android-toolchain\jdk-21\jdk-21.0.13.1+2
flutter build apk --debug --no-pub
```

结果：`✓ Built build\app\outputs\flutter-apk\app-debug.apk`。

## 签名

复用 `android/khyos-release.keystore`，密码从 `android/key.properties` 读取，未写入日志。

```text
apksigner sign --ks <keystore> --ks-key-alias <alias> \
  --ks-pass env:KHY_KS_PASS --key-pass env:KHY_KEY_PASS \
  --out app-debug-amoo-v2-signed.apk app-debug.apk
apksigner verify --print-certs app-debug-amoo-v2-signed.apk
```

签名证书 SHA-256：

```text
cb16f14c57a3622e95f9ed6b63c82705deac7d994606df104850f5ef0bb9f93d
```

## 产物

```text
build/app/outputs/flutter-apk/app-debug-amoo-v9-signed.apk
bytes: 220599936
sha256: 6C08AD9BF80DBEF8DBBA5F224D407707EB571117A87E06DB56406B9C87B55076
```

## 安装

```text
adb -s 192.168.2.56:33865 install -r app-debug-amoo-v2-signed.apk
```

结果：`Success`。

最终复装 v9 后再次返回 `Success`；AgentBus `sessions.list` 与模型请求通过，MITM 默认关闭。

宿主安装后：`versionName=1.1.54`，`versionCode=44`，`targetSdk=36`。
