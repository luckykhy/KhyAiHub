# F-09 跨网中转房间 Relay

手机与 PC 不在同一网络时，两端都主动出向连接本服务；中转按已登记的房间转发
`send → deliver → ack`，目标离线时按设备入队并在重连后按 `seq` 补发。

- 协议模块：`relayProtocol.js`（帧类型、校验、签名、限制与错误码）
- 服务端：`relayServer.js`（WebSocket + 管理 HTTP 面 + CLI 入口）
- Node 客户端：`relayClient.js`（出向连接、签名、重连退避、ack、入站回调）
- 手机客户端：`apk/khy-os-client-app/lib/core/services/relay_client.dart`

## 鉴权模型（红线）

- **身份单轨**：只认设备自己的签名。`auth` 帧签 `deviceId|ts`（与 device-link 同形），
  服务端用已登记公钥验签；`deviceId` 必须等于 `sha256(spkiDer)` 前 8 字节的 16 位 hex
  （与 `deviceSignatureAuth.deriveDeviceId` / Android `DeviceIdentity` 一致）。
- **没有房间 + 共享 token 鉴权**：`auth` 帧带 `token` / `sharedToken` 直接回
  `auth:error`（`token_auth_disabled`）。
- **不在 URL 里放 token**：登记接口拒绝 `?token=` 查询参数（`token_in_url_forbidden`），
  管理员令牌只走 `x-khy-admin-token` 请求头。
- **登记只能经管理员令牌或配置**：`POST /relay/register`（`x-khy-admin-token`）或启动时
  传入 `devices` / `KHY_RELAY_DEVICES_FILE`。同一把公钥的房间登记后锁定，不能迁移到别的房间。
- **不默认明文公网 ws**：给了 TLS 材料默认绑 `0.0.0.0`（`wss`）；没给 TLS 材料默认只绑
  `127.0.0.1`（反代/本地测试形态），要公开明文监听必须显式改 `KHY_RELAY_HOST`（不建议）。
  Node 客户端默认拒绝 `ws://`，只有显式 `allowInsecure: true` 才放行。

密钥类型：Ed25519 为主；同时兼容既有 Android 的 EC P-256（同一 `deviceId|ts` 负载）。

## 房间与队列语义

- 每台设备登记时绑定一个房间；`auth`/`register`/`send` 里的 `room` 必须与登记一致。
- `send` 的 `toDeviceId` 必须已登记且与发送方同房间；不存在或跨房间统一返回
  `TARGET_NOT_FOUND`，不泄露其它房间设备是否存在。
- 每个目标设备一条入队序号 `seq`（从 1 单调递增，拒绝的 `send` 不消耗序号）。
- 目标在线时转发 `deliver`，同时保留在队列里直到目标回 `ack`；连接断了未 ack 的条目
  在下次 `register` 后按 `seq` 升序重放。
- `msg_id` 幂等：发送方用同一 `msg_id` 重试不会产生新 `seq`，服务端回带 `deduped:true`
  的 `ack`；目标客户端按 `msg_id` 去重（重复投递只回 `ack`，不再次回调 `onDeliver`）。
- 队列有界：默认 200 条 / 2 MiB / 1 小时 TTL；满时明确回 `QUEUE_FULL`，不静默丢消息。
- 默认上限：单条 payload 1 MiB、连接总数 256、单 IP 32、每连接 100 帧/秒（突发 200）。
  超限回 `RATE_LIMITED`；握手 10s 内未 `auth` 自动断开。
- 全部队列在内存中：`ack` 后立即删除，TTL 到期清掉，**不落盘、不写日志正文**。
  中转进程重启会丢失未送达队列（当前已知限制）。

## PC 主机与手机自动回退集成（F-09）

PC 端设置 `KHY_RELAY_URL` + `KHY_RELAY_ROOM` 后，`deviceLinkHost` 会自动拉起
`relayHost.js`：生成并持久化 PC 主机 Ed25519 身份，若配置了
`KHY_RELAY_ADMIN_TOKEN`，把主机与本地 `DeviceKeyRegistry` 中已配对的手机登记到
中转（`POST /relay/register`），再把 Relay 客户端挂到 `deviceLinkWss` 的帧处理
路径上。手机侧 `BridgeLink` 先尝试直连 WSS；直连握手/鉴权失败且配对信息带
Relay 字段时，改用 `RelayLinkTransport`（`bridge_link_transport.dart`）经中转
通信。Relay 鉴权签名由手机原生 `bridgeLinkSignRelay` 生成（仅签
`deviceId|ts`，±5 分钟窗口）。

配对二维码新增可选字段（仅当 PC 端配置了 Relay）：`relayUrl`、`relayRoom`、
`relayPeerDeviceId`（PC 主机登记后的 deviceId）；可选
`relayCertFingerprint`（须与手机内置 pin 一致，否则拒绝配对）。

补充环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `KHY_RELAY_URL` + `KHY_RELAY_ROOM` | 未设 | 两者同时设置才启用 PC 主机自动 Relay 桥接 |
| `KHY_RELAY_ADMIN_TOKEN` | 未设 | 自动登记主机/手机所需；未设则跳过自动登记（需预先手工登记） |
| `KHY_RELAY_ALLOW_INSECURE` | `0` | 仅本地测试/同机反代：允许明文 `ws://` 与自签 `wss`；生产必须保持关闭 |
| `KHY_RELAY_HOST_IDENTITY_FILE` | 数据家 `bridge/relay-host/identity.json` | PC 主机身份文件路径 |
| `KHY_RELAY_DEVICE_NAME` | `khy-pc-host` | 主机登记设备名 |
| `KHY_RELAY_CERT_FINGERPRINT` | 未设 | 中转证书指纹；设置后写入二维码，并由手机与内置 pin 比对 |

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `KHY_RELAY_PORT` | `8795` | 监听端口；真源常量 `RELAY_PORT` 在 `serviceDefaults.js` |
| `KHY_RELAY_HOST` | TLS 时 `0.0.0.0`，否则 `127.0.0.1` | 绑定地址；反代部署请保持回环 |
| `KHY_RELAY_ADMIN_TOKEN` | 未设时启动生成随机值 | 登记接口令牌；设了才可固定；不设时可用 `KHY_RELAY_PRINT_ADMIN_TOKEN=1` 打印一次 |
| `KHY_RELAY_REGISTRY_FILE` | 未设 = 仅进程内 | 设备公钥/房间登记持久化文件（原子写） |
| `KHY_RELAY_DEVICES_FILE` | 未设 | 预登记 JSON：数组或 `{ "devices": [...] }` |
| `KHY_RELAY_TLS_PFX` | 未设 | PKCS#12 路径；配 `KHY_RELAY_TLS_PFX_PASSPHRASE` |
| `KHY_RELAY_TLS_CERT` / `KHY_RELAY_TLS_KEY` | 未设 | PEM 证书/私钥路径（与 pfx 二选一） |
| `KHY_RELAY_URL` | 未设 | Node 客户端默认 endpoint（`wss://...`） |

直接启动：

```bash
KHY_RELAY_PORT=8795 KHY_RELAY_ADMIN_TOKEN=<高熵随机串> \
  node core/runtime/node/backend/src/services/crossPlatform/relay/relayServer.js
```

启动后只在 stderr 打结构化 JSON 元数据日志（事件、deviceId、room、msg_id、seq、字节数、
状态码）；`payload`、消息正文、管理员令牌与公钥一律不进入日志。

## 登记设备

```bash
curl -X POST https://relay.example/relay/register \
  -H 'content-type: application/json' \
  -H 'x-khy-admin-token: <KHY_RELAY_ADMIN_TOKEN>' \
  -d '{"deviceId":"<16hex>","publicKey":"<SPKI base64>","room":"room-home","platform":"android"}'
```

返回 `{ "ok": true, "deviceId": "...", "room": "room-home", "alreadyEnrolled": false, "enrolledAt": ... }`。
`GET /healthz` 无需鉴权，仅返回 `{ok, service, protocol, tls}`；`GET /relay/summary` 需管理员令牌，
只含连接数、队列深度与设备元数据，不含 payload/公钥/令牌。

## TLS 与反向代理

### 内置 TLS

二选一传入 pfx 或 PEM：

```js
createRelayServer({ port: 8795, tls: { pfx: '/path/relay.p12', passphrase: '...' } });
// 或
createRelayServer({ port: 8795, tls: { cert: '/path/fullchain.pem', key: '/path/privkey.pem' } });
```

### 反代终止 TLS（推荐对外部署形态）

中转只跑回环明文，由 nginx / Caddy / 网关终止 TLS 并升级 WebSocket：

```nginx
server {
  listen 443 ssl;
  server_name relay.example;
  ssl_certificate     /etc/ssl/relay.crt;
  ssl_certificate_key /etc/ssl/relay.key;

  location / {
    proxy_pass http://127.0.0.1:8795;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_read_timeout 3600s;
  }
}
```

反代部署时设 `KHY_RELAY_HOST=127.0.0.1`，并把 `wss://relay.example` 交给两端。
手机端 `RelayClient` 用 `pinnedFingerprint`（默认 `kPcLinkCertSha256`）按
`bridge_link_tls.dart` 现有的 `pinMatchesFingerprint` 做证书指纹 pin；换证书必须两端同步改值，
指纹不符直接拒绝握手（fail-closed）。

## 接入顺序（客户端）

1. 连接中转（`wss://`，或测试/反代显式允许的 `ws://`）。
2. 发 `auth`：`{type, protocol:1, deviceId, publicKey, room, ts, sig, platform, deviceName}`，
   `sig` 签 `deviceId|ts`；等 `auth:ok`（被拒是 `auth:error`，客户端停止重连而不是热循环）。
3. 发 `register`：`{type, protocol:1, room, deviceId}`；收 `register:ok`
   （含 `pending` 与当前最大 `seq`），随后中转按 `seq` 重放离线队列。
4. 发 `send`：`{type, room, toDeviceId, payload, msg_id}`；发送方收 `ack`
   （含 `seq`、`status: delivered|queued|acked|expired`）。
5. 收 `deliver`：`{type, seq, room, deviceId, fromDeviceId, toDeviceId, payload, msg_id}`；
   处理成功后回 `ack`：`{type, ack, msg_id, seq, room, deviceId}`。

## 测试

```bash
# 在 core/runtime/node/backend 下
node --test src/services/crossPlatform/relay/relayProtocol.test.js \
  src/services/crossPlatform/relay/relayServer.test.js \
  src/services/crossPlatform/relay/relayClient.test.js
node --test tests/deviceLink/relayHostBridge.test.js

# 在 apk/khy-os-client-app 下
D:\Portable\2-tools\android-toolchain\flutter\flutter\bin\flutter.bat test --no-pub \
  test/relay_client_test.dart test/bridge_link_transport_test.dart test/pairing_relay_test.dart
```

## 已知限制

- 单进程内存队列：没有多副本/共享状态；重启丢未送达消息。若要多副本或跨重启补发，
  应把队列/登记表外置（当前仅公钥登记可经 `KHY_RELAY_REGISTRY_FILE` 落盘）。
- 中转按设计能看到明文 payload 才能路由与补发；传输层靠 TLS 保护，端到端加密需在
  `payload` 内部由两端自行处理（中转不解析 payload 内容，也不记录它）。
- 未提供房间管理 UI / 自助登记；管理员登记走令牌头或启动配置。
- 客户端 `allowInsecure` / 反代明文仅用于本地测试或同机反代；公网直连必须 `wss`。
- 当前 Relay 回退传输承载 JSON 设备链路帧；手机屏幕/桌面投屏使用的二进制
  `KHYB` 帧（`sendBinaryFrame`）仅在直连 WSS 上传输，Relay 回退时 `supportsBinary=false`
  会显式返回失败（不会静默丢帧）。若要通过中转传输画面，需要后续在 payload 内实现
  分片/编码与流量预算。
