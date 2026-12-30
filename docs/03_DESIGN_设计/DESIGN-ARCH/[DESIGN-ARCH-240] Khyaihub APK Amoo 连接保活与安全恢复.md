# [DESIGN-ARCH-240] Khyaihub APK Amoo 连接保活与安全恢复

> 状态：已实施；20 项定向 JVM 与部分真机验收通过，长时 Doze、切网、长 SSE 与歧义接受真机项未测（2026-12-02）。
> 上游：[DESIGN-ARCH-237] Amoo MITM 单 APK 双后端与 Apex 内迁。
> 实施：[IMPL-DOC-004] Amoo MITM 单 APK 实施记录（扩展）。
> 需求存证：`works/data/khy/feedback/amoo-keepalive-20261202/requirement-5q.md`。

## 1. 问题定义

[DESIGN-ARCH-237] 已把 Amoo 内置提供商、AgentBus OpenAI facade、Apex 回退与 MITM 并入单 APK，但现有「保活」只覆盖桥进程与 loopback HTTP listener：

- `BridgeService` 是 `START_STICKY` 前台服务，带 35 分钟 partial wake lock 与 20 秒 Doze thaw alarm；这些机制保的是桥外壳。
- `AmooOpenAiServer` 的健康检查只看 socket、accept 线程与 executor；启动时的一次性 `probeAgentBus()` 只打开 ADB stream，不做 protocol-v3 握手。
- 每次聊天新建 ADB/AgentBus stream，没有默认网络回调、后端健康探测、半开检测或退避恢复。
- Flutter Amoo 主路径仍用非流式 POST 与固定 5 分钟 `receiveTimeout`，没有活跃 `CancelToken`。
- 本机令牌永久缓存，401 后不会重新从 native 读取。

因此会出现「listener 健康但 Amoo/AgentBus 已不可用」的假健康状态。本设计解决 APK 自身到 Amoo/AgentBus 的连接保活与安全恢复，不改变 MITM VPN 默认关闭策略。

## 2. 目标与非目标

### 2.1 目标

1. Amoo driver 启用时默认开启保活，用户可显式关闭。
2. 后台、Doze、网络切换、AgentBus/ADB 重启、进程回收后自动探测与退避恢复。
3. 分开维护 listener 与 backend 健康，后端故障不重启 listener。
4. Dart Amoo 路径改流式、可取消，并以 180 秒 idle watchdog 接受 SSE keepalive。
5. 只在「请求尚未被接受」时重试 connection refused 或 401；歧义断流不自动重发。
6. 状态与日志不包含 token、prompt、body、签名 URL 或 CA 私钥。

### 2.2 非目标

- 不新增 WorkManager，不新增第二个常驻前台服务。
- 不做 AgentBus 连接池，避免会话串线与并发复杂度。
- 不强制亮屏、不 root、不把 35 分钟 wake lock 改成永久锁。
- 不自动安装 CA、不自动启动 VPN、不写持久全局设置。
- 不承诺 exactly-once；只保证歧义接受后不自动重放。
- 不为 OEM 冻结或 exact-alarm 配额承诺硬性 100% 恢复；`force-stop` 后按 Android 语义不自动复活。
- 不解决 StepOS 允许 Amoo 显式选择 `NOT_VPN` 的系统限制。

## 3. 生命周期与单一所有者

`BridgeService` 继续是唯一前台生命周期所有者：

- `onCreate()` 启动 `AmooKeepaliveSupervisor`。
- `onStartCommand()` 异步 kick；显式 `ACTION_STOP` 先停 supervisor，再停 server，最后取消 thaw alarm。
- 普通 `onDestroy()` 停 supervisor/server，但保留既有 thaw/boot/revive 恢复链。
- 删除 worker 中每 10 秒直接调用 `AmooOpenAiServer.ensureRunning()` 的分支，改由 supervisor 管理。
- `DeviceThawReceiver`、`BootReceiver`、`ReviveReceiver` 不改；它们仍通过 `BridgeService.start()` 自然触发 supervisor。

StepOS 真机日志显示第三方应用未运行时会拦截 `BOOT_COMPLETED`，因此开机链增加第二个幂等锚点：`KhyAccessibilityService.onServiceConnected()` 调用 `BridgeService.start()`，失败时每 5 秒最多重试 4 次。该服务由系统在开机时绑定，不依赖被拦截的广播；`BridgeService.isRunning()` 用于停止重试。用户关闭无障碍服务时，开机广播仍可能被 OEM 拦截，此边界必须在 UI 中如实说明。

不新增第二个前台服务，避免通知、唤醒锁与生命周期出现双所有者。

## 4. 原生状态机

### 4.1 状态

`AmooRecoveryPolicy` 是纯 Java、可注入时钟与随机源的状态机：

- `DISABLED`：用户关闭或 Amoo driver 禁用。
- `STARTING`：正在启动/检查 listener 与 backend。
- `LISTENER_ONLY`：listener 可用，backend 尚未确认。
- `BACKOFF`：最近失败，等待下一次探测。
- `HEALTHY`：listener 与 backend 均健康。
- `DEGRADED`：listener 可用但 backend 不可用，或监听器本身异常。

### 4.2 调度

- 同一时刻最多一个 probe/recovery。
- 健康时每 30 秒探测一次。
- 失败退避序列：`1,2,4,8,15,30,60,120,300s`。
- 每次退避乘以 `0.5–1.0` 的等量 jitter。
- 默认网络回调触发网络代际递增；旧代际结果不得覆盖新代际状态。
- 网络恢复立即 kick，并做短暂防抖，避免连发。

### 4.3 健康分离

- listener 健康：短超时、带本机令牌的 loopback `GET /v1/models`。
- backend 健康：新建 ADB AgentBus stream → protocol-v3 `connect` → 只读 `sessions.list` → 关闭。
- listener 失败才允许重建 listener；backend 失败不重建 listener。
- `AmooOpenAiServer.ensureRunning()` 返回真实启动结果，调用方不得忽略失败。
- SSE heartbeat 终止标志使用安全发布，避免线程看不到结束。

## 5. AgentBus 传输与幂等安全

### 5.1 半开检测

- ADB plain/TLS socket 开启 TCP keepalive。
- connect、handshake、OPEN 保持有界超时。
- `ElevationBootstrap.ensureAgentBusStream()` 不再用方法级 `@Synchronized` 包住阻塞 mDNS/connect；只同步短端点状态更新，并限制候选数量与总尝试预算。

### 5.2 聊天身份与恢复

- 一个逻辑聊天只生成一次 `sessionKey/runId`。
- `chat.send` 超时、EOF 或 reset 都视为「远端执行未知」。
- 已发出后的失败只允许重连并通过 `chat.history` 对账。
- 绝不自动重发 `chat.send`，绝不重跑 `sessions.reset`。
- native 聊天从固定总 deadline 改为 idle deadline；delta、history 变化、tool-call 进展都会重置。
- HTTP/SSE 客户端断开时关闭 native transport/polling，但状态写「远端执行未知」，不谎称已取消。

## 6. Dart 流式客户端

新增 `amoo_stream_client.dart`，只对精确 Amoo loopback URL 生效，其它 provider 保持现有路径：

- Dio `ResponseType.stream` + 每轮独立 `CancelToken`。
- 180 秒 idle watchdog；每个字节（包括 `: keepalive`）都重置。
- 解析 `data:`、`[DONE]`、content/reasoning delta、tool-call 聚合与最终 tool calls。
- 流未以 `[DONE]` 正常结束视为 incomplete/unknown，不当成功。
- connection refused：kick native、短暂等待 listener 后最多重试一次（请求尚未被接受）。
- 401：清内存并单飞重载 native token 后最多重试一次（尚未 dispatch chat）。
- headers/body 已接受后的断流不自动重试。
- stop/dispose/新轮次替换时取消活跃请求，文案为：「已停止等待；Amoo 可能仍在处理，未自动重发。」

## 7. 状态通道与设置页

`AmooKeepaliveChannel` 使用独立 MethodChannel：

`com.khyos.khy_os_client/amoo_keepalive`

方法：

- `amooKeepaliveStatus`
- `amooKeepaliveKick`
- `setAmooKeepaliveEnabled({enabled: bool})`

状态仅包含安全指标：开关、状态、listener/backend 健康、最近探测/成功、连续失败、重连次数、下次重试、活跃请求、网络代际、thaw/wake-lock、可选通知状态与安全错误码。

偏好复用 `DriverGate` 的 `khy_driver_gates`，键 `amoo_keepalive_enabled`，默认 `true`。关闭只停止后台探测/恢复，不停止桥，也不停止按需 loopback listener。

设置页新增 `AmooKeepaliveCard`：

- 默认 ON 的保活开关。
- listener/backend 分开展示。
- 最近成功、失败、下次重试、重连、活跃请求、网络代际。
- thaw alarm 与 wake-lock 状态。
- 「立即重试」。
- 复用 `BatteryGuard` / `BatteryGuidance`，只打开系统电池优化确认页，返回后重新检测；不自动修改全局设置。
- 通知被禁用时明确提示；状态缺失时保持未知，不声称通知可见。

## 8. 安全边界

- 不记录 token、prompt、body、签名 URL、CA 私钥。
- 不自动安装 CA、不自动启动 VPN、不自动卸载旧 APK。
- 不降低 targetSdk，不在生产 Amoo 路径使用 trust-all TLS。
- PC relay 与 on-device 后端失败不得静默切换。
- 保活 opt-out 只影响后台恢复，不影响用户显式发起的按需聊天。
- 任何重试都以前一次请求「尚未被接受」为前提；接受后的歧义失败只对账，不重放。

## 9. 验证矩阵

### 9.1 自动测试

- `AmooKeepalivePolicyTest`：退避/jitter、单飞、网络代际、健康分离、启动失败。
- `AmooAgentBusClientTest`：EOF、稳定 operation identity、history 对账、恰好一次 `chat.send`。
- `amoo_stream_client_test`：keepalive 重置 idle timeout、取消、tool-call 聚合、401 重载一次、connection-refused 重试一次、歧义断流不重试。
- `amoo_local_credential_test`：reload 单飞、用户 key 不受影响。
- `amoo_keepalive_card_test`：默认 ON、状态展示、立即重试、电池指引、旧 APK 降级。

### 9.2 真机验收

1. 35 分钟以上锁屏/force-idle：wake lock 到期、thaw 继续、状态真实、不亮屏。
2. Wi‑Fi → 移动网络 → Wi‑Fi、飞行模式、端点/IP 变化：立即 probe 与退避恢复。
3. 杀进程/服务：sticky/thaw 恢复；重启：BootReceiver 恢复；`force-stop` 不自动复活。
4. 停 Amoo/AgentBus：listener 保持，backend degraded，恢复不重启 listener。
5. 唯一标记聊天，在接受后断 ADB：只允许 history 对账，一条 `chat.send`、一条回复。
6. 超过 5 分钟的低内容 SSE：keepalive 防止 Dart 超时；取消后不自动重发。
7. 检查 status/logcat：无 token、prompt、body、CA 自动安装、root、持久全局设置写入。

## 10. 已知限制

- Android/OEM 冻结与 exact-alarm 配额无法承诺硬性恢复时限。
- AgentBus 协议不提供 exactly-once；本设计保证的是「歧义接受后不自动重放」。
- 35 分钟 wake lock 到期后依赖 thaw alarm 与系统调度，不永久占用 CPU。
- MITM 仍受 StepOS `NOT_VPN` 限制；本设计不改变该结论。

## 11. 实施结果（2026-12-02）

- 定向 JVM：20/20 通过（policy 7、channel codec 1、AgentBus 5、ADB transport 5、elevation 2）。
- 全量 JVM：1025 项中 2 项既存失败；最终全量复跑被另一会话未跟踪文件 `OverlayDocumentExtractor.java:229` 的编译错误阻塞，未修改该文件。
- Dart：9 个任务文件 format 无变化，analyze 0 error / 0 warning；Flutter 运行测试被 WDAC 阻断。
- 真机：默认开启、状态卡、立即重试、opt-out/恢复、`am kill` 恢复、`force-stop` 不复活、25 秒 force-idle、日志与 MITM 默认关闭审计通过。
- 手机重启：v4 首次 reboot 暴露 StepOS 拦截 `BOOT_COMPLETED`；v5 增加无障碍服务开机锚点后 reboot 恢复健康；v6 加有界重试后最终 reboot 再次通过（bridge 自动启动，AgentBus 就绪后 `HEALTHY`）。
- 真机未测：35 分钟锁屏、Wi‑Fi/移动网络切换、持续 AgentBus 故障、超过 5 分钟低内容 SSE、接受后断 ADB 的 history 对账、401/connection-refused 真机重试。
- 最终 APK：`app-debug-amoo-keepalive-v6-signed.apk`，220,776,064 bytes，SHA-256 `F0A9F77B30D26464DFF3D77C4ADCCF76028731FAD757BBA0E12658311BE7ED6F`，已安装并完成 reboot 验收。
- 证据：`core/works/evidence/amoo-keepalive-20261202/`。
