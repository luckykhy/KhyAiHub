# 验收记录 — mobile-studio-20261229（Khy Mobile Studio P1/P2 + P3）

日期：2026-12-29（第二轮真机验证更新）
范围：P1 手机本机项目工作台/隔离预览/项目工具、P2 双向同步执行/会话租约交接/remoteApproval、P3 PC Capacitor 构建宿主与手机侧入口。P4 本机 APK 打包与 F-13 自更新未做。

## 自动化验证（2026-12-29 复跑）

1) 手机端 Flutter 定向套件（12 文件）：**53 pass / 3 skipped**（skip 为既有跨端 fixture 缺失的显式跳过）。
2) `flutter analyze`（`app_config.dart`、`bridge_link.dart`、`lib/core/projects`）：**No issues found**。
3) PC Node：`tests/mobileStudio/{mobileStudioHost,mobileStudioBuildHost,mobileStudioSession}.test.js` + `tests/deviceLink/{deviceLinkContract,deviceLinkV2Contract}.test.js`：**21 pass / 1 skipped**。
4) `check-feature-ownership`：0 error / 3 既有 warning；`check-agent-rules --changed`：8 error 全在既有 `.github/workflows/conformance.yml`，本轮文件无命中。
5) 最终 release APK（正常非 debuggable 构建，`flutter build apk --release`）：97,902,973 B，SHA256 `4e561528ea106cf3721da1440a899c0ac3d80b3d5f59df7dedcab3e13b53f8d1`；`aapt2` 确认无 `debuggable` 属性。

## 真机验证（PZ261A / Android 16）

### 已通过

**P2 双向同步（真实配对 PC 链路，wss://192.168.2.11:8792，auth=ok）**
- 启动 `startDeviceLinkHost`（legacy 证书 `6653449d…318a`、登记表兼容），配对设备经 EC P-256 设备签名鉴权成功。
- 手机项目 `634d1c596141` 点「电脑同步」：UI 显示「已同步：拉取 0、推送 1、删除 0」；PC 镜像 `works/data/khy/mobile-studio/projects/634d1c596141/index.html`（442 B）+ `project.json` 落盘，base 状态写入 `.state/634d1c596141.json`，服务端事件 `transfer-complete phone2pc`。
- 修改 PC 镜像 `index.html` 为 220 B `PC Pull OK` 后手机同步：UI 显示「已同步：拉取 1、推送 0、删除 0」，手机 `/sdcard/khy-os/projects/634d1c596141/index.html` 变为 220 B 且内容为 `PC Pull OK`，base 哈希更新。
- PC 镜像新增 `notes.txt` 后同步：手机拉取出现 `notes.txt`；删除 PC 侧 `notes.txt` 后同步：UI 显示「已同步：拉取 0、推送 0、删除 1」，手机侧文件被删除。
- 证据截图：`khy_screen90.png`（推送）、`khy_screen108.png`（拉取）、`khy_screen110.png`（删除）；PC `.state` 文件与 transfer 日志。

**P2 会话租约与显式交接（真实设备）**
- 点「交给电脑继续」：`sessions.json` 从 `holder: phone` 变为 `holder: pc`（新 leaseId/TTL），UI 显示「会话持有：电脑 / 已显式交接给电脑」，按钮变为「手机继续」。
- PC 持有租约时点「电脑同步」：UI 显示 `同步失败：Bad state: 电脑端拒绝请求（SESSION_LEASED）：会话正由 电脑 持有，租约到期或显式交接后才能取得`，PC 状态未变化。
- 点「手机继续」：`sessions.json` 回到 `holder: phone`，取回成功。
- 期间发现并修复真实缺陷：`FileTransferBridge.java` 只转发 `projectSync`，未转发 `projectSessionLease/projectSessionHandoff/projectBuild`，真机上报 `MissingPluginException` → 已补三方法转发。

**P2 `PermissionMode.remoteApproval`（真实设备）**
- 期间发现并修复真实缺陷：后台 isolate 读不到 FlutterSecureStorage，`_needsRemoteApproval` 或回落失败/默认；已改 `DeviceChannelRegistrar` + `MainActivity` 增加 `setPermissionMode/getPermissionMode` 原生 SharedPreferences 镜像，`AppConfig.save/load` 同步，`BridgeLink` 优先读原生镜像、失败再回落。
- 通过 PC admin `/command` 下发 `{"tool":"battery","args":{}}`：真机弹出原生「确认 UI 操作」对话框（动作 `link_command`，目标「电脑端下发指令」，说明命令原文，拒绝 / 批准并执行一次；截图 `khy_screen164.png`、`khy_screen136.png`）。
- 拒绝路径：发送命令后按返回键取消（`UiApprovalActivity` 的 cancel listener 落地 `deny`），`console_history.jsonl` 中 battery 记录数保持 10 不变、无新执行记录。
- 批准路径：再次下发并点击「批准并执行一次」，记录数 10→11，新记录 `origin:"link", tool:"battery", status:"ok", ts:1798538652316`。
- 注意：验证期间设备处于被其他进程/使用者同时操作的状态（详见下），对话框存活与点击时机受干扰；上述批准/拒绝结果以 `console_history.jsonl` 计数和记录为证据。

**P3 PC 构建宿主（真实 Capacitor 工程构建）**
- 在 PC 镜像 `works/data/khy/mobile-studio/projects/capdemo` 建最小 Capacitor 工程（`capacitor.config.json` + package.json + build.js + index.html），`npm install` 后 `cap add android`，手机端创建对应项目 `capdemo`（`/sdcard/khy-os/projects/capdemo`）。
- 直接调用 `createMobileStudioBuildService(...).handleRequest({project_id:'capdemo', kind:'capacitor', msg_id:'real-build-1'})`，使用真实 JDK 21 + Android SDK + repo `khy build android`（`KHY_BUILD_ANDROID_BIN`）：收到 `dev:build.event running` → 完成 → `deliverArtifact` → `dev:build.result`，产物 `app-debug.apk` **4,120,925 B**，SHA256 `55992818a1be1de615c5ef792a58daad679716b717111f3b2166e0f5433dde38`，`transfer_path=sync-capdemo/builds/build_1798528712475_1/app-debug.apk`。
- 说明：这是 `mobileStudioBuildHost` 模块级真实构建+真实 APK 产物验证（不是 fake runner），但尚未通过手机项目详情页「电脑构建 APK」点击触发，也未在手机上执行 `project_install` 回传安装。

### 未完成 / 被环境阻断

- **真实设备并发占用导致 P3 手机端构建回传/安装与 P1 真实 provider 无法稳定完成**：验证过程中同一台 PZ261A 被外部进程/使用者反复切换前台（StepOS ChatActivity、微信、文件管理器、游戏、锁屏），并两次将 `com.khyos.khy_os_client` 替换为不同签名/数据状态的构建（导致 `INSTALL_FAILED_UPDATE_INCOMPATIBLE`、应用数据/密钥重置、权限重置），最后锁屏无法交互。已多次重试并完成 P2 与 remoteApproval 真机证据，但 P3 手机详情页点击与需要连续 UI 输入的真实 provider P1 未能稳定闭环。
- **P1 真实 provider**：首次 P1 真机黄金路径（项目→AI 工具改→隔离预览→快照恢复→导出 ZIP）已通过，但当时 AI 编辑用 `adb reverse` 指向本机确定性 OpenAI 兼容端点验证工具闭环，不是云端/Amoo 真实 provider；本轮尝试给默认 Amoo 原生路径接入 `project_*` 工具未完成（Amoo 原生 agent 走独立工具集，不经过手机 `ToolEngine`；`_sendWithAgentLoop` 直连 Amoo 端点的工具调用能力尚未在真机验证），OpenCode Zen 免费直连 provider 也因锁屏/前台被抢占未完成配置与对话验证。
- 最终源码保留已修复的两处真机缺陷（桥转发三方法、native permission mode 镜像），并通过单测 + analyze；最终 release APK 为非 debuggable 正常包。

## 已知基线红
- `test/system_prompt_tools_test.dart` 的 `ui_agent / create_archive / create_image`（`createBuiltinTools()` 默认 `includeArtifactWrites: false`），非本轮引入。
- 构建用 `GeneratedPluginRegistrant.java` 在多次并发构建后已不含 dev-only `integration_test` 条目（release 构建通过；需确认是否作为最终状态提交或由 Flutter 生成器重写）。
