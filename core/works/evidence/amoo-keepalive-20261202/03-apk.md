# APK 构建与安装

日期：2026-12-02

## 最终构建

```text
JAVA_HOME=D:\Portable\2-tools\android-toolchain\jdk-21\jdk-21.0.13.1+2
ANDROID_HOME=D:\Portable\2-tools\android-toolchain\android-sdk
GRADLE_USER_HOME=D:\Portable\2-tools\android-toolchain\gradle-home
flutter build apk --debug --no-pub
```

结果：`✓ Built build\app\outputs\flutter-apk\app-debug.apk`。

## 签名

复用 `android/khyos-release.keystore`，密码从 `android/key.properties` 读取，未写入日志。

签名助手位于任务临时目录：

```text
works/data/khy/T4-transient/tmp/amoo-keepalive-20261202/sign-apk.ps1
```

命令：

```text
apksigner sign --ks <keystore> --ks-key-alias <alias> \
  --ks-pass env:KHY_KS_PASS --key-pass env:KHY_KEY_PASS \
  --out app-debug-amoo-keepalive-v4-signed.apk app-debug.apk
apksigner verify --print-certs app-debug-amoo-keepalive-v4-signed.apk
```

签名证书 SHA-256：

```text
cb16f14c57a3622e95f9ed6b63c82705deac7d994606df104850f5ef0bb9f93d
```

## 最终产物

```text
build/app/outputs/flutter-apk/app-debug-amoo-keepalive-v6-signed.apk
bytes: 220776064
sha256: F0A9F77B30D26464DFF3D77C4ADCCF76028731FAD757BBA0E12658311BE7ED6F
```

## 安装

```text
adb -s <StepX-id> install -r app-debug-amoo-keepalive-v6-signed.apk
```

结果：`Success`。

安装后：

```text
versionName=1.1.54
versionCode=44
minSdk=24
targetSdk=36
lastUpdateTime=2026-12-03 09:06:33
```

## 迭代说明

- v1：首次真机安装，发现 MethodChannel 直接返回 `JSONObject` 不被 Flutter codec 支持。
- v2：增加安全错误日志，定位 `Unsupported value JSONObject`。
- v3：修复 `JSONObject → Map` 转换；真机指标可读，但卡片状态枚举大小写不匹配显示“未知”。
- v4：修复状态枚举大小写；完成默认开启、立即重试、opt-out、进程回收、force-stop、短 Doze 与安全审计。
- v5：首次 reboot 暴露 StepOS 拦截 `BOOT_COMPLETED`；增加无障碍服务开机锚点，reboot 后桥自动恢复。
- v6：开机锚点增加 5 秒间隔、最多 5 次的有界重试；最终 reboot 验收通过。

## 最终健康检查

- `enabled=true`、`state=HEALTHY`。
- `listener_healthy=true`、`backend_healthy=true`。
- `consecutive_failures=0`、`error_code=""`。
- MITM 默认关闭，无 `AmooMitmVpnService`、无 VPN network。
