# [IMPL-DOC-004] Amoo MITM 单 APK 实施记录

> 状态：已实施；CA 信任与 TLS MITM 直连验证通过。Amoo 实际流量在 StepOS 上显式选择 `NOT_VPN` 网络，绕过本 VPN，真机抓包未通过（2026-12-02）。
> 设计：[DESIGN-ARCH-237] Amoo MITM 单 APK 双后端与 Apex 内迁。
> 关联：[IMPL-DOC-003] Amoo AgentBus OpenAI 适配器实现。

## 1. 目标

把 Amoo MITM、内置提供商与 Apex 桥并入 Khyaihub 单 APK，移除对独立 `com.khyos.amoomitm` 的运行时依赖。

## 2. 已确认基线

- 宿主：`delivery/channel/mobile/khy-os-client-app`，包名 `com.khyos.khy_os_client`，单 `:app` 模块。
- 已有通用抓包栈：`NetVpnService`、`NetProxy`、`NetTls`、`NetCapture`、`NetCaptureCore`。
- 已有 Amoo 本机 OpenAI facade：`AmooOpenAiServer`，监听 `127.0.0.1:8899`。
- 已有 AgentBus 通道：`AmooAgentBusClient` + `AgentBusAdbTransport`。
- 旧 `com.khyos.amoomitm` 实际承担 Apex 视图桥；另一个同包名构建承担 DNS 劫持 VPN。
- 旧 Apex 桥使用 targetSdk 26 访问 `StepOSViewContentUtils.apexRequest`；宿主 targetSdk 36，隐藏 API 可用性必须真机验证。

## 3. 实施分工

### 3.1 内置 Amoo 提供商

- `AmooAuthStore`：Android Keystore AES-GCM 存储本机/relay 随机令牌。
- `AmooOpenAiServer`：移除固定 bearer，运行时校验本机令牌。
- `amoo_local_credential.dart`：Dart 内存缓存，不序列化。
- `BuiltInKeys`：新增 `Amoo · 本机助手`，loopback 8899，四个 `openclaw/*` 模型。
- Gateway/provider 注入仅对精确 Amoo loopback URL 生效。
- 定向 Flutter 测试 72 项通过；`AmooAuthStore` 独立 JUnit 3 项通过。

### 3.2 Amoo MITM 双后端

- `AmooMitmController`：唯一状态机。
- `AmooMitmVpnService`：仅允许 Amoo，前台服务，默认关闭。
- `AmooTunRouter` / `AmooDnsProxy` / `AmooTcpFlow`：移植独立 VPN APK 的 DNS/TCP 转发。
- `AmooPcRelayBackend`：转发到电脑 `127.0.0.1:8443`。
- `AmooOnDeviceBackend`：本地 CA/TLS/HTTP 流式转发。
- PC 端 `scripts/amoo-mitm.cjs` 与 `amooMitm` 后端模块。
- relay 令牌一次性配对，不写文件、不进状态接口。

### 3.3 Apex 内迁

- `ApexHost`、`ApexTarget`、`ChatText`、`ApexBridge`。
- `ApexHiddenApiGate` 真机探测；失败回退 AgentBus/无障碍。
- `AmooApexLink` 改进程内直调，删除旧包运行时依赖。
- `check-no-amoomitm-dependency.js` 静态守卫。
- Apex 独立 JUnit 9 项、Flutter 回退/传输 7 项、依赖守卫 4 项通过；运行时旧包引用扫描为 0。

## 4. 安全边界

- 不自动安装 CA、不自动启动 VPN、不自动卸载旧 APK。
- 只覆盖 `com.stepos.ailauncher`，非 Amoo 流量直通。
- 用户 CA 不被信任或证书固定时明确失败。
- 本机/relay/云令牌分离，日志不输出秘密。
- PC relay 与 on-device 后端失败不静默切换。

## 5. 验证记录

### 5.1 自动测试

- PC relay：`node --test` 相关 5 个测试文件，10/10 通过；覆盖 SSE 流式、不伪造 Content-Length、原始 Authorization 恢复、域名白名单、公网 DNS 解析与请求体上限。
- Android Amoo MITM：`:app:testDebugUnitTest --tests "com.khyos.khy_os_client.bridge.amoo.*"`，9/9 通过；覆盖 Keystore 令牌、CA/SAN 链、DNS/TCP 编解码与 AAAA 空响应。
- 依赖守卫：`check-no-amoomitm-dependency` 4/4 通过，运行时扫描 0 引用。
- Flutter：提供商/凭据/Apex/配置等定向测试 89 项通过；`amoo_mitm_card_test.dart` 因 Windows Application Control 阻止 `flutter_tester.exe` 未能加载，未计为通过。
- Android 全量 JVM：965 项，3 项存量失败（`AmooAgentBusClientTest.emptyMessagesGetSafeDefaultPrompt`、`AmooSelfDescTest.renderStatesTheLimitKhyOsAlsoCannotCross`、`UiAdviceTest.loopStartAnswersWithAFailureCodeNotASuccessAndADeadLoop`）；本次新增/修改的 Amoo MITM 9 项全部通过。
- `dart analyze lib/ui/widgets/amoo_mitm_card.dart`：0 error，1 条既存 `material.dart` 弃用 info。

### 5.2 真机验收

设备：StepX PZ261A，Android 16，宿主 `com.khyos.khy_os_client` 1.1.54（versionCode 44，targetSdk 36）。

- 默认关闭：通过。新安装/重启后无 `AmooMitmVpnService`、无 VPN network。
- Amoo-only VPN scope：通过。`tun0=10.24.0.1/24`，VPN UIDs 为 `10137/20137`；`pm list packages -U com.stepos.ailauncher` 返回 `uid:10137`。
- CA 信任：通过。导出 CA 后出现在系统「可信凭据 → 用户」中，名称 `AmooMITM-CA`。
- TLS MITM 直连：通过。经 `adb forward tcp:18444 tcp:8444` 向手机 TLS 端点发送 `GET https://api.stepos.com/`，使用 CA 校验成功，返回 `HTTP/1.1 200 OK`，1284 bytes。
- Amoo 实际抓包：未通过。多次启动 VPN、重启 Amoo、清理 Wi‑Fi 旧连接后，MITM 指标仍为 `dns_hijacked=0 / tcp_opened=0 / requests=0`。`dumpsys connectivity` 显示 Amoo 显式请求 `NOT_VPN` 网络，StepOS 允许其绕过 VpnService；日志同时出现 `UnknownHostException: biz-gw.stepos.com / api.stepaos.com`。这不是 CA 或 AAAA 参数问题。
- 状态机：通过。启动后 UI 显示 `running`；停止后 UI 显示 `已停止`，VPN network 消失。
- PC relay 模式：未做真机抓包；自动测试覆盖流式与鉴权。
- On-device 模式：VPN/TLS 服务启动通过；未安装用户 CA，Amoo 实际网络请求未进入已解密 HTTP 计数（请求 0），因此不能宣称 MITM 抓包成功。
- CA 信任：未测。按约束未自动安装 CA。
- 内置 Amoo 提供商：通过真机聊天冒烟。设置页可见并选择 `Amoo · 本机助手`，Base URL 为 `http://127.0.0.1:8899/v1`，模型 `openclaw/default`；发送 `AMOO_OK` 后收到助手回复。
- 旧 APK 移除：通过。`adb uninstall com.khyos.amoomitm` 返回 `Success`，随后 `pm path` 无结果；内置提供商再次聊天成功。
- Apex target-36 隐藏 API：未单独判定；AgentBus/无障碍回退路径保留，旧 APK 移除后提供商可用。
- 普通聊天、保活、文件落盘：未做全量回归；本次真机仅覆盖提供商聊天与 VPN scope。
- 最终健康检查：v9 安装后 MITM 默认关闭；AgentBus `sessions.list` 正常，模型请求返回 `deepseek-v4.1-flash-adaptive`。

### 5.3 APK

- 构建：`flutter build apk --debug --no-pub` 成功。
- 签名：复用 `android/khyos-release.keystore`，签名证书 SHA-256 `cb16f14c57a3622e95f9ed6b63c82705deac7d994606df104850f5ef0bb9f93d`。
- 产物：`build/app/outputs/flutter-apk/app-debug-amoo-v9-signed.apk`，220,599,936 bytes，SHA-256 `6C08AD9BF80DBEF8DBBA5F224D407707EB571117A87E06DB56406B9C87B55076`。
- 安装：`adb install -r` 返回 `Success`。

## 6. 已知风险

- Amoo 可能忽略用户 CA 或固定证书，单 APK MITM 无法绕过。
- target-36 隐藏 API 可能拒绝 Apex 调用。
- TUN/DNS 转发需覆盖 Amoo 实际使用的 IPv4/TCP；IPv6/QUIC 明确未支持。
- 旧 APK 与宿主更新后 DEX 注入路径可能变化，需要 Amoo 重启验证。
- 早期未安装 CA 时无法判定 TLS 解密；后续已安装用户 CA 并完成直连探针，但 Amoo 实际连接仍绕过 VPN。
- 已确认 StepOS 允许 Amoo 显式选择 `NOT_VPN` 网络；无 root/device-owner 权限时，VpnService 无法强制捕获该类连接。后续若需捕获 Amoo 真实 HTTPS，需要 StepOS 系统级支持或改用 AgentBus/OpenClaw IPC 通道。
