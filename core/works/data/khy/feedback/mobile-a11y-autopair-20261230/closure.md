# 收尾核对（2026-12-30）

## 本次交付

- 最终 APK：`apk/khy-os-client-app/build/app/outputs/flutter-apk/app-release.apk`
- SHA256：`3683d46623c31cffb5c3b42bb5d2f5ffccac841eed64b3669c559fed8f3998b6`（构建目录与手机已安装 base.apk 实测一致）
- 已覆盖安装 PZ261A；无障碍授权保留。
- 真机：`device_auth=paired`；Amoo `state=HEALTHY`、`backend_healthy=true`、`agentbus_probe_ok=true`、`agentbus_forward_error=""`。
- BUG-038 已 closed；设计契约与 HTML 孪生已同步。

## 本轮通过项

- Gradle JVM：`AccessibilitySetupTest` + `PairingCodeParserTest`，34/34。
- Flutter：`elevation_test.dart` + `vfs_elevation_guide_test.dart`，23/23。
- `check-agent-rules.js`：6 个改动文件，0 violation。
- `verify_docs_site.js`：1793 个 Markdown / 1794 个 HTML / 24096 条本地链接，全部通过。
- `docs-index-complete`：补录 `[DESIGN-ARCH-249]` 后从 1 降为 0。
- 根目录未跟踪新增：0。
- 本次临时 UI dump、日志与辅助脚本已清理；原始证据保留在本目录。
- 收尾期间检测到并发重建/覆盖安装，系统清掉了 khy-os 无障碍条目；已按原授权列表恢复（保留 Amoo 服务），复验 `ui=true`、Amoo `HEALTHY`。
- HTML 孪生采用单页构建：临时复制 `build_docs_site.js`，固定 `ROOT`、只渲染目标 md，并跳过共享 `nav-data.js` / `docs/index.html` / `dead-links.json` 写入；避免全仓重建改写 1044 个旧孪生。

## 既有红项（本次未改）

- `flutter analyze`：0 error；5 个既有 unused warning、4 个既有 info（Material deprecation / async context / unnecessary import）。
- `check-repo-layout.js`：仍有影子数据目录 `core/runtime/node/backend/.khy`、未登记顶层 `delivery`、103 个 dangling npm task、223 个 functional-unit 缺件、2526 个 entry-buffer 缺件。
- `check-litter.js`：仅报告上述既有 `.khy` 影子目录。
- `size-audit.js`：项目体积 7770.3 MB > 1024 MB，另有既有产物路径与清理登记表 gap。
- `check-structure-lock.js`：22 项既有结构漂移。
- `check-delivery-baseline.js`：0 error / 4 warning（仓库完整性、发布物、工作树一致性、任务面棘轮）。
- `khy hq verify`：38 条 Bug schema 通过；8 条历史任务因完成态不可复算报 error。
- `khy doctor`：8 通过 / 2 警告（akshare 未安装、SQLite 未初始化）。

未 commit、未 push。
