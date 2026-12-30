# APK 构建、签名与安装

日期：2026-12-03

## 构建

协作会话基于最终共享工作树执行：

```text
flutter build apk --debug --no-pub
```

产物：`build/app/outputs/flutter-apk/app-debug.apk`。

## 签名

复用 `android/khyos-release.keystore`，密码从 `android/key.properties` 读取，经瞬态环境变量传给 apksigner，未写入日志或新文件。

签名证书 SHA-256：

```text
cb16f14c57a3622e95f9ed6b63c82705deac7d994606df104850f5ef0bb9f93d
```

## 最终产物

v2（原生执行成功、收尾 UnsupportedError）：

```text
app-debug-amoo-native-execution-v2-signed.apk
bytes: 220931712
sha256: cf940fa1655b821452f88dc1d8d6402f24f7b0334feb4ce214f9ffb2fdaa3072
```

v3（修复 ExecutionStep metadata 不可变 map）：

```text
app-debug-amoo-native-execution-v3-signed.apk
bytes: 220931712
sha256: b191bfe767a001aa2d5c54e42bad36bd7919b7a531df9ad14f75fff12fcb49d8
```

apksigner 验证：v2/v3 scheme true。

## 安装

- v2 安装成功并完成原生执行复现。
- v3 安装成功，设备 base.apk 哈希一致；真机不再抛 UnsupportedError，但 artifact 0/0，verdict incomplete。
- v4 增加 artifact status 回退与安全诊断；已在共享工作树构建并签名：

  ```text
  app-debug-amoo-native-execution-v4-signed.apk
  bytes: 221230720
  sha256: 015c6e7d84fcc00a5c07453eb469b213274be75cdab4b2afc7649b76705a142b
  ```

  协作会话记录显示 2026-12-03 08:45:55Z 安装成功、08:46:55Z 拉起并 dump UI；08:47:14Z 会话被额度中断，没有取回任何 v4 真机结果。
