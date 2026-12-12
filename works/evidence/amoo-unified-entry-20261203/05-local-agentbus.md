# 本地 AgentBus 通道：Khy APK 为什么能直接用 Amoo

日期：2026-12-04  
性质：**代码判据 + 真机结论的归档**（本目录验收清单不变，不新增勾选项）  
关联：`AMOO-INTEGRATION.md`（历史三通道）、`openclaw-server/findings/11-架构总评-OpenClaw与Amoo.md`

## 结论

Khy APK 不改 Amoo 的 UI、不读 Amoo 的凭据，而是连接 Amoo 的**本地抽象 socket `@agentbus`**，以 `role=channel` 握手（**无 token、无设备签名**），把消息交给 Amoo 本地服务，由 Amoo 用自己的账号 Bearer 发往云端。

再由 `AmooOpenAiServer`（`127.0.0.1:8899`，OpenAI 兼容壳）包装成"模型"，供 Khy 的 agent loop 选择。

一句话：**借的是门，不是钥匙。**

## 链路

```
Khy APK（Flutter）
  └─ 选择 "Amoo · 本机助手"
       └─ 127.0.0.1:8899  AmooOpenAiServer（OpenAI 兼容壳，loopback-only）
            └─ AmooAgentBusClient（protocol v3）
                 └─ LocalSocket → @agentbus（抽象命名空间）
                      └─ Amoo 本地 AgentBus 服务
                           └─ 用 Amoo 自己的账号 Bearer → 云端 agentproxy
```

MITM（`AmooMitmVpnService`）是兜底：只把 Amoo 域名 DNS 指到私有假 IP 池、只路由该 `/24`，本地 loopback 做 TLS 终结。当前默认关闭。

## 代码判据

| 事实 | 位置 |
|---|---|
| 抽象 socket 连接 | `AmooAgentBusClient.java:97-110`（`LocalSocketAddress("agentbus", Namespace.ABSTRACT)`） |
| 握手无凭据 | `AmooAgentBusClient.java:127-146`（`role=channel` + 随机 `client.id`，**无 device / token / signature / nonce**） |
| OpenAI 兼容壳 | `AmooOpenAiServer.java:30-43`（`PORT=8899`，loopback-only，models=`openclaw/*`） |
| 本机 Bearer 自管 | `AmooAuthStore.java:23-44`（`sk-amoo-local-*`，Keystore AES-GCM 加密；与 Amoo 云 token 无关） |
| MITM 兜底 | `AmooMitmVpnService.java:41-49`（仅 Amoo 域名假 IP + loopback TLS） |
| VPN 服务声明 | `AndroidManifest.xml:145` / `:158`（`BIND_VPN_SERVICE`） |

## 云侧 vs 本地：同一产品的两种信任模型

| | 云端 botnode（`claw-node`） | 本地 `@agentbus` |
|---|---|---|
| 认证 | `AuthBindReq{apiKey}`；JSON connect 带 `device{publicKey, signature, signedAt, nonce}` | **仅 `role=channel`** |
| 调用方校验 | 服务端按 `deviceId + keypair` 配对 | 无 `SO_PEERCRED` 检查 |
| 结果 | 强 | **同设备任意 App 可连** |

## 判定

1. 能在 APK 内聊天，成立的原因是**本地 IPC 复用**，不是破解、不是 root、不是抓 token。
2. 不需要 Amoo 的云凭据：消息交给本地服务，由 Amoo 自己发。额度走手机已登录账号。
3. 8899 的 Bearer 是 Khy 自生成的 per-install token，只保护本机回环端口，与 Amoo 云 token 是两套东西。
4. 这条路也解释了旧 apex/UI 自动化为何可退休：**不用点它的按钮，直接跟它的服务说话**。

## 安全含义（给 Amoo 的评审意见）

本地控制面目前是"声明即授权"。建议：

1. 服务端用 `SO_PEERCRED` 取调用方 UID/包名，按签名白名单放行；
2. 或复用云端 ed25519 设备签名做本地握手；
3. 至少给 `role=channel` 加一个 per-install 握手密钥，别让"声明即授权"。

## 边界

- 本文不含任何 token / prompt / body / 签名 URL / CA 私钥（遵守本目录规则）。
- 判定依据：2026-12-02 真机记录（`03-apk.md`：AgentBus `sessions.list` 与模型请求通过，MITM 默认关闭）。
- 未执行项：其他机型/SELinux 策略下的可连性未测；协议 v3 之外的方法面未枚举。
