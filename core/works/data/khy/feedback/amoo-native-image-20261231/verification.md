# Amoo 原生工具三态与 image_gen 验证记录

日期：2026-12-31

## 自动化

- Flutter 定向：`tool_verdict` / `amoo_native_turn_runner` / `amoo_artifact_importer` / `tool_card` / `amoo_stream_client` → **61/61 通过**。
- `flutter analyze` 改动文件：**0 error / 7 条既有 info**。
- Java 聚焦：ToolCatalog、KhyConsoleValidate、LoopModes、CapabilitySnapshot、ImageGenTool、AmooToolCallAdapter、NetRuleSplit、AmooSelfDesc、KhyAppFunctions → **193/193 通过**。
- 全量 `:app:testDebugUnitTest`：**1236/1237 通过**；唯一失败为既有 `AdbClientTest` socket 抖动，单独复跑 **通过**。
- App Functions metadata 已由 `generate-appfunctions-metadata.js` 重生成。
- `check-agent-rules`：11 个改动 Java 文件零违规；`check-litter`：0 finding；`docs:verify`：全部通过。

## JVM image_gen

- 同一 prompt 连续两次：均 `ok=true`，路径不同，文件可读，回执 SHA-256 与落盘实算一致。
- 四类错误码覆盖：`invalid_arguments`、`image_endpoint_unavailable`、`permission_denied`、`image_gen_failed`。

## Release APK

- 路径：`apk/khy-os-client-app/build/app/outputs/flutter-apk/app-release.apk`
- 大小：78,716,602 B
- SHA256：`A13B07265304E8EAEEC340068FB824DAE11B67863F0564D85FB4FEE415B9E55E`
- 版本：1.1.57+47
- `apksigner` 证书 SHA-256：`cb16f14c57a3622e95f9ed6b63c82705deac7d994606df104850f5ef0bb9f93d`
- PZ261A `adb install -r`：Success

## 真机 image_gen

通过一次性配对码取得桥证书后调用：

```json
{"tool":"image_gen","args":{"prompt":"a small red cat sitting on a sunny windowsill, digital art","size":"1024x1024","n":1,"save_dir":"/sdcard/bridge-amoobridge/amoo-artifacts"}}
```

回执：

```json
{
  "ok": false,
  "code": "image_endpoint_unavailable",
  "message": "图片网关未配置：khyos_connection.apiBaseUrl、khyos_connection.accessToken",
  "fix": "先连接并登录 Khy OS 后端；若已连接，请确认 /api/image/backends 显示 anyConfigured=true"
}
```

结论：桥入口、参数校验、配置缺失诊断均已真机验证；成功出图仍需手机连接/登录 Khy OS 后端并配置图片后端。

## 待真机补验

- 手机解锁并连接 Khy OS 后端后，复测 `image_gen` 成功路径、`ls -l` 与 `sha256sum`。
- 复现 Amoo 原生 text_to_image/task_create，确认 pending 文案与产物落盘翻 verified。
- 确认图库与文件管理可见导入产物。
