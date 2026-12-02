# [IMPL-DOC-004] Amoo MITM 单 APK 实施记录

> 状态：实施中（2026-12-02）。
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

待实施完成后补：

- Dart 提供商/卡片测试。
- Android JVM 单测。
- PC relay/CA/令牌测试。
- 静态守卫。

### 5.2 真机验收

待实施完成后补：

- 默认关闭与 VPN scope。
- PC relay 模式。
- On-device 模式。
- CA 信任结果。
- 内置提供商聊天/SSE/工具调用。
- Apex 隐藏 API 与回退。
- 旧 APK 移除后的功能对照。

## 6. 已知风险

- Amoo 可能忽略用户 CA 或固定证书，单 APK MITM 无法绕过。
- target-36 隐藏 API 可能拒绝 Apex 调用。
- TUN/DNS 转发需覆盖 Amoo 实际使用的 IPv4/TCP；IPv6/QUIC 明确未支持。
- 旧 APK 与宿主更新后 DEX 注入路径可能变化，需要 Amoo 重启验证。
