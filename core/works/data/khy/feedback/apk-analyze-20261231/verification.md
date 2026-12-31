# apk_analyze 验证记录

日期：2026-12-31

## 纯 Java JVM 真包验证

命令：`javac -encoding UTF-8 ... ApkAnalyzer.java` + `java ApkAnalyzerProbe <release.apk>`

- 包名：`com.khyos.khy_os_client`
- versionCode / versionName：`44` / `1.1.54`（被测旧包）
- permission_count：30，与宿主 `aapt dump badging` 的 30 条 uses-permission 一致
- DEX：1
- v2：present=true，signer_count=1
- 证书 SHA-256：`cb16f14c57a3622e95f9ed6b63c82705deac7d994606df104850f5ef0bb9f93d`
- Subject：`CN=khy-os,OU=Mobile,O=KhyOS,L=Beijing,ST=Beijing,C=CN`
- v3 夹具：宿主 apksigner 生成，v3=true、证书与算法均读出
- v3.1 夹具：将 v3 pair id 改为 `0x1b93ad61` 的合成元数据夹具，v3_1=true、证书与算法均读出（不用于签名验证）
- 完整工具入口：桌面 JVM 直接调用 `ApkAnalyzeTool.handle(format=both)`，`ok=true`、包名/versionCode/30 权限/证书 SHA-256/Markdown 长度均正确

## Gradle 单测

主工作树 `gradlew test` 被并发未提交 WIP 阻断：

- `FsDeleteTool.java` / `FsFindTool.java` 末尾残留 `PYEOF` / `echo created`
- `FsSearch.java` 把 Java 关键字 `package` 用作字段名
- `ShellControlEngine.java` 并发改动引用不存在的 `shell.ctxRef()` 与隐藏 API `getDeviceOwner()`
- 根 `gradlew test` 另被 `mobile_scanner` 跨盘路径问题阻断

未修改这些主工作树文件。复制当前 Android 工程到 T4 隔离副本，仅在副本中移除并发阻断文件/引用并做最小编译修正。

隔离副本聚焦验收全部通过：

- ToolCatalogTest
- KhyConsoleValidateTest
- LoopModesTest
- CapabilitySnapshotTest
- ApkAnalyzeToolTest
- NetRuleSplitTest

隔离副本全量 `:app:testDebugUnitTest` 最终结果：**1230/1230 通过**。

## APK 与真机

- release APK：`apk/khy-os-client-app/build/app/outputs/flutter-apk/app-release.apk`
- 大小：78,699,830 B
- SHA256：`A27E1C043F4151A2A68EAE00B5E24697BC5B4AF75740A6F0D13A942DC6D12559`
- 构建命令：`flutter build apk --release --target-platform android-arm64 --no-pub`（T4 隔离副本）
- `apksigner verify --print-certs`：证书 SHA-256 `cb16f14c57a3622e95f9ed6b63c82705deac7d994606df104850f5ef0bb9f93d`，Subject 与题目一致
- 安装：`adb -s 192.168.2.84:36977 install -r ...` → Success
- 设备版本：`versionCode=46 / versionName=1.1.56`。题目要求 1.1.55+45，但并发会话已把主工作树推进到 1.1.56+46；46 满足“必须 ≥45”，未回退并发版本。
- 正常调用：`tool=apk_analyze`、`path=/sdcard/Download/apk-analyze-test.apk`、`format=both` → `ok=true`，包名/versionCode/permission_count=30/DEX/v2/证书/整包 SHA-256 均正确，Markdown 10372 字符未截断。
- 边界调用：
  - 不存在 → `not_found`
  - `/data/local/tmp` 下 chmod 000 文件 → `permission_denied`
  - 非 zip → `apk_unreadable`
  - `format=xml` → `invalid_arguments`
- 完整回执：`device-output.json`。

## Gradle 结果补记

- 隔离副本全量 `:app:testDebugUnitTest`：**1230/1230 通过**。
- 根 `gradlew test` 仍被 `mobile_scanner` 跨盘路径问题阻断；主工作树另被并发 WIP 语法错误阻断，未修改这些文件。

## adb 路径说明

题目指定 `D:/Portable/2-tools/Tools/platform-tools/adb.exe` 在本机不存在；实际可用路径为 `D:/Portable/2-tools/android-toolchain/android-sdk/platform-tools/adb.exe`。真机验证使用实际安装路径。
