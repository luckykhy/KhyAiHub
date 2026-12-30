# [DESIGN-ARCH-237] Amoo MITM 单 APK 双后端与 Apex 内迁

> 状态：已实施；CA 信任与 TLS MITM 直连验证通过。Amoo 实际流量在 StepOS 上显式选择 `NOT_VPN` 网络，绕过本 VPN，真机抓包未通过（2026-12-02）。
> 关联：[DESIGN-ARCH-214] 内建抓包与请求改写能力、[IMPL-DOC-003] Amoo AgentBus OpenAI 适配器实现。

## 1. 问题

Amoo 的模型通道、云文件存储鉴权与 Apex 视图桥此前依赖多个独立 APK/进程：

- Khyaihub 通过 `com.khyos.amoomitm` 的 `TickProvider` 调用 Apex 隐藏 API。
- 另一个同包名 APK 实现 DNS 劫持 VPN，把 Amoo 流量转发到电脑 MITM。
- Amoo 提供商需要手工配置，云令牌散落在电脑捕获文件中。

这导致安装、升级、权限、令牌生命周期和真机验收都很脆弱。用户要求把 MITM、内置提供商与 Apex 桥统一收进 Khyaihub 单 APK，并彻底移除旧 APK。

## 2. 目标与非目标

### 2.1 目标

- 单 APK 内提供 Amoo 专用 MITM，默认关闭、显式同意、只覆盖 `com.stepos.ailauncher`。
- 同时支持两种后端：
  - PC relay：Amoo TLS 流经 `adb reverse` 转发到电脑 `127.0.0.1:8443`。
  - On-device：APK 本地完成 TLS 解密与流式转发，不需要电脑。
- Khyaihub 手机端内置 `Amoo · 本机助手` 提供商，无需远程 Key。
- Apex 桥内迁；target-36 隐藏 API 不可用时回退 AgentBus/无障碍。
- 旧 `com.khyos.amoomitm` 可在宿主验证后彻底移除。
- CA、令牌、流量与失败状态可审计、可轮换、可回滚。

### 2.2 非目标

- 不绕过 Amoo 的证书固定；用户 CA 不被信任时明确失败。
- 不自动安装 CA、不自动启动 VPN、不自动卸载旧 APK。
- 不降低 Khyaihub targetSdk。
- 不承诺 IPv6/QUIC 的完整覆盖；未支持协议必须显式报告。
- StepOS 当前构建允许 Amoo 显式请求 `NOT_VPN` 网络；此类连接不进入 VpnService，单 APK 无 root/device-owner 权限时无法强制捕获。
- 不把云令牌写入 `AppConfig`、密钥池、同步或导出文件。

## 3. 总体架构

```text
Flutter 设置页
  └─ AmooMitmCard
      └─ MethodChannel
          └─ AmooMitmController
              ├─ AmooMitmVpnService（仅 com.stepos.ailauncher）
              │   ├─ DNS/TUN 路由
              │   └─ AmooTcpFlow
              │       ├─ PcRelayBackend → 127.0.0.1:8443 → PC HTTP relay
              │       └─ OnDeviceBackend → AmooCaStore → TLS/HTTP 流式转发
              ├─ AmooAuthStore（本机 OpenAI / relay 令牌）
              └─ AmooLegacyPackageMigrator（验证签名/组件后确认卸载）

内置提供商
  Chat/ModelRegistry
    └─ http://127.0.0.1:8899/v1
        └─ AmooOpenAiServer（运行时本机令牌）
            └─ AgentBus → Amoo

Apex
  AmooApexLink
    └─ ApexBridge
        ├─ ApexHiddenApiGate
        ├─ ApexHost/ApexTarget/ChatText
        └─ ApexFallback → AgentBus / AmooLoop
```

## 4. MITM 双后端

### 4.1 共同约束

- `AmooScopePolicy` 只允许 Amoo 包与精确域名边界；禁止通配符扩大到非 Amoo 域。
- VPN 使用 `addAllowedApplication("com.stepos.ailauncher")`；宿主自身不进入代理。
- 与现有 `NetCapture` 互斥；Android 同时只允许一个 VPN。
- 前台服务在 API 34–36 使用正确类型与常驻通知；返回 `START_NOT_STICKY`。
- `onRevoke`、进程死亡、竞争 VPN、重启都不自动恢复。
- 所有状态转换由 `AmooMitmController` 单点提交，UI 不直接操作 socket。

### 4.2 PC relay 后端

- 手机 TUN 仅把 Amoo 目标域的 TCP 流转发到本机 TLS 端点。
- 手机端统一完成 TLS 解密与云令牌捕获；PC relay 接收已解密的 HTTP，不重复做 TLS MITM。
- 电脑运行 Khyaihub 内置的 `core/scripts/amoo-mitm.cjs`，只监听 loopback。
- 每次连接先校验 relay 令牌，再携带原始 Authorization 与目标 host/port 转发到真实 Amoo 服务。
- relay 令牌不写文件、不进状态接口；用户在 UI 主动点“显示 PC 配对码”后一次性展示，电脑通过 `KHY_AMOO_MITM_TOKEN` 环境变量读取。
- `phoneBridgeClient` 只执行精确 argv：
  `adb -s <serial> reverse tcp:8443 tcp:8443`。
- 使用 `adb reverse --list` 验证；禁止 `--remove-all`。
- adb/reverse 断开时进入 `degraded`，不静默切换到 on-device。

### 4.3 On-device 后端

- `AmooCaStore` 生成持久 EC P-256 CA；私钥由 Android Keystore AES-GCM 加密。
- 用户手动安装公钥 CA；应用只展示指纹与安装指引。
- 为目标域签发短有效期 SAN 叶证书。
- 上游 TLS 使用平台信任管理器，禁止 trust-all。
- `AmooStreamingHttpExchange` 支持 HTTP/1.1、SSE、chunked 与 gzip 透传，不缓冲整个响应；redirect 原样返回，不自动跟随。
- CA 轮换后旧叶证书失效，用户需重新安装新 CA。

### 4.4 失败语义

- `ca_untrusted`：目标 App 不接受用户 CA。
- `certificate_pinned`：检测到固定证书特征。
- `relay_unavailable`：PC 后端/反向隧道不可用。
- `scope_blocked`：目标包或域名不在许可范围。
- `protocol_unsupported`：IPv6/QUIC 等未覆盖协议。
- 任何一种失败都不能显示为“已解密”。

## 5. 内置 Amoo 提供商

- `AmooOpenAiServer` 继续只监听 `127.0.0.1:8899`。
- 移除源码中的固定 bearer，改用 `AmooAuthStore` 的每安装随机令牌。
- 令牌通过 MethodChannel 进入 Dart 内存缓存，不写 `AppConfig`、不进密钥池、不参与同步。
- `BuiltInKeys` 新增 `Amoo · 本机助手`：
  - Base URL：`http://127.0.0.1:8899/v1`
  - 模型：`openclaw/default|main|proactive|task-bot`
  - 凭证类型：运行时本地凭证
- 仅当 Base URL 精确匹配 Amoo loopback 时注入令牌；用户自备 Key 优先级不变。
- facade 不可用时提供商明确不可用，不返回假成功。

## 6. Apex 内迁

### 6.1 可移植部分

- `ApexTarget`：注入 Amoo 窗口，读取/发送 UI。
- `ChatText`：从 uiautomator XML 提取会话与最后回复。
- Callback Binder：transaction 1 返回 JSON。
- `ApexHost`：重试、超时、屏幕唤醒、包校验。

### 6.2 隐藏 API 门禁

- 宿主 targetSdk=36，旧桥 targetSdk=26。
- `ApexHiddenApiGate` 必须真机探测 `StepOSViewContentUtils.apexRequest`。
- 探测失败时 Apex 状态为 unavailable，MainActivity 回退 AgentBus/`AmooLoop`。
- 不声称 Apex 等价，直到真机 send/read/reply 全部通过。

### 6.3 旧 APK 移除

- `AmooLegacyPackageMigrator` 同时校验包名、签名和组件，避免误删同包名其它构建。
- 只有宿主内置提供商、AgentBus、Apex/回退路径验证通过后，UI 才提供“移除旧 APK”。
- 卸载是用户明确操作，不自动执行。

## 7. 安全与审计

- CA 私钥、本机令牌、relay 令牌、云令牌分别存储，最小权限使用。
- on-device MITM 捕获的 Amoo Authorization 写入 `AmooAuthStore` 的加密云令牌槽；PC relay 模式的云令牌留在 PC 后端。
- 日志只记录状态、错误码、字节数、指纹，不记录 Authorization、CA 私钥、prompt/body。
- 本机 OpenAI 令牌常量时间比较并限制失败频率。
- 用户可随时停止 VPN、轮换令牌、导出/重装 CA、撤销旧 APK 迁移。
- 新增静态守卫：生产 Amoo 路径禁止 trust-all、固定 bearer 和旧 APK 运行时依赖。

## 8. 验证

### 8.1 自动测试

- Amoo scope 精确匹配、非 Amoo 流量直通。
- DNS/TUN 畸形包、TTL、连接清理、IPv6/QUIC 明确行为。
- CA 生成、SAN、有效期、加密持久化、轮换。
- 本机/relay 令牌缺失、错误、轮换、常量时间比较。
- PC/on-device 后端 SSE/chunked/gzip 透传；redirect 原样返回。
- 内置提供商无需远程 Key，令牌不序列化。
- Apex 隐藏 API 拒绝时回退。
- 旧 APK 迁移器签名/组件识别。
- 静态守卫零固定 bearer、零 trust-all、零旧包运行时引用。

### 8.2 真机门禁

1. 新安装默认关闭，无 VPN 提示、无 CA、无自启。
2. 仅 Amoo 被代理，其它 App 不受影响。
3. PC 模式抓包成功；断开 adb 进入 degraded。
4. On-device 模式无 PC/reverse 时抓包成功。
5. Amoo 不接受 CA 时真实报错，验收失败。
6. API 36 通知、撤销、Doze、重启、竞争 VPN 行为正确。
7. 内置 Amoo 提供商聊天/SSE/工具调用通过。
8. Apex 通过则保留；否则回退 AgentBus/无障碍并记录。
9. 卸载旧 APK 后 AgentBus、提供商、文件同步仍可用。
10. 普通聊天、SSE、工具调用、保活、文件落盘无回归。
11. Amoo 显式 `NOT_VPN` 网络策略必须单独记录；不得把 VPN 已启动或 TLS 直连探针成功等同于 Amoo 抓包成功。

## 9. 记录要求

实施记录必须包含：

- 修改文件与类职责。
- PC/on-device 两种模式的真机命令与结果。
- CA 信任、Apex 隐藏 API、VPN 前台服务三项硬门槛结论。
- 旧 APK 移除前后的功能对照。
- 未通过项与回退边界，不用“推测成功”补空。
