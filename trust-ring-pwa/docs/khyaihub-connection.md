# 连接 KhyAiHub（Khy-OS）方案

信任环不另造一套私有协议，而是把 **Khy-OS 当作标准 A2A Agent 主机**接入：信任环做 A2A 客户端，Khy-OS 已有的 Agent Card 发现与 A2A 任务面直接复用。以下接口均以 `luckykhy/KhyAiHub` 仓库源码（`runtime/node/backend/server.js`、`src/routes/a2a.js`、`src/routes/wellKnown.js`、`src/services/a2a/*`）为准。

## 1. 复用的 Khy-OS 接口

| 用途 | 方法与路径 | 响应 |
| --- | --- | --- |
| 秒级探活 | `GET /healthz` | `200 {"status":"alive"}`，不查任何依赖 |
| 就绪检查 | `GET /api/ready` | `200 {"status":"ready",...}` / `503 {"status":"initializing",...}` |
| 健康详情 | `GET /health`、`GET /api/health` | 公开返回 `{"status":"ok"\|"degraded","timestamp"}`；带有效 JWT 才返回完整诊断 |
| Agent Card 发现 | `GET /.well-known/agent-card.json` | 标准 A2A v0.3.0 卡片：`name`、`description`、`url`、`version`、`protocolVersion`、`skills[]`；公开、无需鉴权 |
| 派发任务 | `POST /v1/message/send`（别名 `/v1/message:send`） | 标准 A2A Task 对象 |
| 查询任务 | `GET /v1/tasks/:id` | 标准 A2A Task 对象 |
| 取消任务 | `POST /v1/tasks/:id/cancel`（别名 `/v1/tasks/:id:cancel`） | 标准 A2A Task 对象 |
| 主机应用清单 | `GET /api/apps` | `{ "apps": [{ "name", "packageName", "link" }] }`（未实现返回 404） |
| 接收本机应用清单 | `POST /api/apps` | 信任环推送 `{ "source": "trust-ring", "deviceId", "deviceName", "apps": [...] }` |

派发任务的请求体（服务端 `methods.messageSend(req.body)` 直接读取 `body.message`）：

```json
{
  "message": {
    "kind": "message",
    "role": "user",
    "messageId": "ring_xxx",
    "parts": [{ "kind": "text", "text": "总结这个仓库" }]
  }
}
```

返回的 Task 里，文本结果优先取 `status.message.parts[].text`，其次 `artifacts[].parts[].text`，再次 `history[]` 中 `role: "agent"` 的最后一条；状态在 `status.state`（`submitted` / `working` / `completed` / `failed` / `canceled` 等）。

### 需要暴露的接口（只在 Khy-OS 侧）

信任环是纯客户端，不对外监听端口；只需要 Khy-OS 后端把下面 8 个接口暴露给局域网里的信任环：

```text
GET  /healthz                       探活（200 {"status":"alive"}）
GET  /api/ready                     就绪（ready / initializing）
GET  /.well-known/agent-card.json   A2A Agent Card（公开发现）
POST /v1/message/send               派发任务（A2A Task）
GET  /v1/tasks/:id                  查询任务
POST /v1/tasks/:id/cancel           取消任务
GET  /api/apps                      主机应用清单（主机主动提供）
POST /api/apps                      接收信任环主动推送的本机应用清单
```

- 监听地址：Khy-OS 后端启动时调用 `listenWithAutoPort(server, START_PORT, '0.0.0.0')`，**默认监听 0.0.0.0**，局域网可直接访问 `http://<电脑局域网IP>:13000`。
- 端口：默认 `13000`（Docker 宿主端口 `KHY_HTTP_PORT`）；本地开发 `START_PORT` 被占用时会自动尝试下一个端口，以启动日志打印的端口为准。
- 电脑防火墙需放行 TCP 13000（或实际监听端口）。
- 信任环「设置 → KhyAiHub 主机 → 接入说明与接口暴露」里可一键复制这份接口清单与 `.env` 片段；探测结果会显示 `/healthz`、`/api/ready`、`agent-card` 三项是否已通。

### 端口与开关（Khy-OS 侧）

- 默认端口 `13000`（Docker 宿主端口 `KHY_HTTP_PORT`；本地开发 `PORT`，被占用会自动探测下一个端口）。
- `KHY_A2A_ENABLED`：A2A 服务面开关，**默认开启**；关闭后 `/.well-known/agent-card.json` 与 `/v1/*` 返回 404。
- `KHY_A2A_API_KEY`：可选。配置后 `/v1/*` 需要 `Authorization: Bearer <key>`；未配置则放行（默认按内网可信）。
- `KHY_A2A_EXECUTOR`：**默认关闭**。未开启时默认 executor 只把文本回显为 `received: ...`（诚实占位，不调用 LLM）；开启后才注入真实 Agent 执行器。
- `KHY_A2A_PUBLIC_URL`：反向代理/端口映射时覆盖 Agent Card 里的 `url`；未配置时从请求头推导。
- `CORS_ALLOWED_ORIGINS`：浏览器跨域访问要用的白名单，逗号分隔。

## 2. 两条接入链路

### 链路 A：直连（浏览器 / PWA / HTTPS 地址）

1. 信任环「设置 → KhyAiHub 主机」填写地址，例如 `http://192.168.1.10:13000`。
2. 信任环依次探测 `/healthz`、`/api/ready`、`/.well-known/agent-card.json`，显示在线 / 初始化中 / 需密钥 / A2A 未启用。
3. 选中环上的 Khy-OS 主机或把「AI 任务」拖给它，信任环调用 `/v1/message/send`；任务未到终态时轮询 `/v1/tasks/:id`，也可取消。

浏览器直接访问 `http://<局域网 IP>:13000` 需要 Khy-OS 允许跨域，在 Khy-OS 的 `.env` 里配置（仅局域网调试时可用 `*`）：

```dotenv
PORT=13000
KHY_A2A_ENABLED=1
KHY_A2A_EXECUTOR=1
CORS_ALLOWED_ORIGINS=http://localhost:5173,https://<信任环托管域名>
# 可选：开启后信任环设置里填同一个密钥
KHY_A2A_API_KEY=<随机密钥>
# 可选：反代/映射时指定对外地址
KHY_A2A_PUBLIC_URL=http://192.168.1.10:13000
```

### 链路 B：电脑桥接（推荐给手机真机）

平台壳内的 `request` 只允许 `https://`，明文 `http` 会被拒绝。因此手机真机不直接访问 `http://<电脑 IP>:13000`，而是走信任环已有的点对点连接：

1. 电脑上打开信任环（浏览器），在「设置 → KhyAiHub 主机」连接本机 Khy-OS。
2. 手机和电脑在同一局域网用配对码直连，或登录同一 khyaihub 账号自动入环。
3. 手机把「AI 任务」拖到电脑设备球 / 流转给电脑节点。
4. 电脑端信任环收到 `task` 消息后，若本机已连接 Khy-OS，就调用本机 A2A 接口执行任务，再通过 `khy-task-result` 把结果回传手机；手机写入「流转记录」。
5. 电脑未连接 Khy-OS 时，行为与之前一致：任务只作为文本落到电脑的流转记录。

这条链路不需要手机访问 HTTP、不受 CORS 影响，也不需要公网或中继。

## 2.5 应用清单双向主动同步

应用流转依赖「谁有什么应用」的目录，因此目录同步做成双向主动，而不是等对方手动发送：

- **信任环设备之间（Wi-Fi 直连 / 同窗口）**：每台设备维护本机应用清单（最多 40 条，字段 `name` / `packageName` / `link`）。新设备入环立即主动推送 `app-catalog` 并发送 `app-catalog-request`；在线设备每 15 秒互推互拉一轮；本机应用新增、删除、识别或从对方拉取后立即再次主动广播。收到对方清单后在「应用」弹层里可一键「拉到本机」，实现反向拉取。
- **信任环 ↔ Khy-OS 主机**：连接成功、手动同步、每 30 秒自动探测时，信任环主动 `GET /api/apps` 拉取主机应用；同时主动 `POST /api/apps` 把本机应用清单推给主机（连接成功时、每轮同步时、本机应用变化时）。主机应用会出现在应用弹层的「Khy-OS 主机 的应用」分组里，也可拉到本机。

Khy-OS 侧的接口契约：

```json
// GET /api/apps -> 200
{
  "apps": [
    { "name": "Google Chrome", "packageName": "com.android.chrome", "link": "https://play.google.com/store/apps/details?id=com.android.chrome" },
    { "name": "微信", "packageName": "com.tencent.mm" }
  ]
}
```

```json
// POST /api/apps 请求体
{
  "source": "trust-ring",
  "deviceId": "dev_xxx",
  "deviceName": "我的手机",
  "apps": [{ "name": "微信", "packageName": "com.tencent.mm" }]
}
```

- 鉴权沿用 Khy-OS 的可选 `KHY_A2A_API_KEY`：信任环主机设置填了密钥就带上 `Authorization: Bearer <key>`。
- 未实现 `/api/apps` 时，`GET` 返回 404 会让设置页显示「未提供接口」，`POST` 404 同样静默降级，不影响主机探测、AI 任务与其它流转。
- 跨域沿用 `CORS_ALLOWED_ORIGINS`；`POST /api/apps` 需要放行 `Content-Type: application/json` 与 `Authorization` 头。

## 2.6 Khy-OS 侧最小实现（`/api/apps`，可直接粘贴）

完整可复制文件见 [`docs/khy-os-apps-route.js`](./khy-os-apps-route.js)（CommonJS，2 空格 / 单引号 / 分号、中文用户文案、英文注释，贴合 Khy-OS 仓库的 JS 风格）。把它复制为 `runtime/node/backend/src/routes/apps.js` 即可；实现不依赖 Express，原生 `http.createServer` 也能直接用。

### 挂载到 `runtime/node/backend/server.js`

Express（`app` 为已有实例）：

```js
const { handleAppsRequest } = require('./src/routes/apps');

app.use((req, res, next) => {
  handleAppsRequest(req, res)
    .then((handled) => {
      if (!handled) next();
    })
    .catch(next);
});
```

原生 `http.createServer`（在请求分发函数里、现有 404 处理之前）：

```js
const { handleAppsRequest } = require('./src/routes/apps');

// inside the request handler:
if (await handleAppsRequest(req, res)) return;
```

> 两种挂载都兼容：根级 `app.use(...)`（`req.url` 为 `/api/apps`）与 `app.use('/api', ...)`（`req.url` 为 `/apps`）。

### 主机应用从哪来

- 快速验证：在 `.env` 配置 `KHY_HOST_APPS`（JSON 数组）：
  ```dotenv
  KHY_HOST_APPS=[{"name":"Khy-OS 控制台","packageName":"com.khy.os.console","link":"https://github.com/luckykhy/KhyAiHub"}]
  ```
- 正式用法：把 `listHostApps()` 接到 Khy-OS 自己的插件 / 技能 / 工具注册表，返回 `{ name, packageName, link? }`（`packageName` 用稳定 ID 即可；`link` 只保留 http/https）。
- 信任环推来的本机应用由 `POST /api/apps` 收到：`getPushedAppCatalogs()` 可读取（按 `deviceId` 内存保存，最多 64 台、每台最多 200 个应用）；需要跨重启保留时写入 `<数据家>`（`src/utils/dataHome.js` 解析）下的 JSON。

### 鉴权与 CORS

- 沿用 `KHY_A2A_API_KEY`：配置后必须带 `Authorization: Bearer <key>`（常量时间比较，与 `/v1/*` 一致），未配置按内网可信放行。
- 沿用 `CORS_ALLOWED_ORIGINS`；确认允许 `Content-Type`、`Authorization` 请求头与 `OPTIONS` 预检。
- 请求体上限 32 KB；非法 JSON 返回 400，缺少 `deviceId` 返回 400，超大请求体返回 413，`GET /api/apps` 在未配置主机应用时返回 `{ "apps": [] }`（信任环显示「主机应用清单为空」，不影响其它功能）。
- 收到的应用条目会做去重、字段截断与链接协议过滤（拒绝 `javascript:` 等非 http/https 链接）。

### 自测

```bash
curl -fsS http://127.0.0.1:13000/api/apps
curl -fsS -X POST http://127.0.0.1:13000/api/apps \
  -H 'Content-Type: application/json' \
  -d '{"source":"trust-ring","deviceId":"dev_demo","deviceName":"我的手机","apps":[{"name":"微信","packageName":"com.tencent.mm"}]}'
# 设置了 KHY_A2A_API_KEY 时追加：-H 'Authorization: Bearer <key>'
```

## 2.7 KhyAiHub Web 端与 Khy 客户端 APK 对齐

- 本工程 Web 端已按 `apk/khy-os-client-app` 的六页签结构实现：聊天 / 文件 / 控制台 / 能力 / 设备 / 设置；首页为聊天页，信任环是设备页里的一个小卡片入口，不占主页面。
- 若把本 Web 端嵌入 Flutter 客户端，使用 `npm run build:embed` 产物 `dist/khy-embed/` 放到 `assets/khyaihub/`，把 `KhyAiHubScreen` 作为整页根界面，不再叠加 Flutter 原生底部导航；桥接方法见 `docs/khy-client-integration/trust_ring_channel.kt`。
- 应用识别、启动原生应用、主机地址复用、HTTP 代发、系统浏览器打开链接由 `KhyClientBridge` 提供；独立 APK 下全部走平台壳与浏览器降级路径。

## 3. 身份、密钥与边界

- 默认免登录：局域网探测、配对、流转都不需要账号；登录 khyaihub 账号只影响同账号窗口识别。
- 主机地址、显示名称与可选的 A2A API Key 只存本机 localStorage（`khy-ring.khy-host`）；密钥只放在 `Authorization` 请求头，不写进 URL、日志、二维码或构建产物，可随时在设置里断开清除。
- 不配置 STUN/TURN，不开放公网，不做远程中继；跨设备数据只走局域网 WebRTC DataChannel、同浏览器 BroadcastChannel 或已配对的 BLE 连接。
- 配对码只包含 WebRTC SDP 与设备信息，不包含账号凭据。
- Khy-OS 的任务存储当前是内存版，主机重启后历史 task id 失效，信任环会提示「任务不存在或主机已重启」。

## 4. 状态口径与排查

| 状态 | 含义 | 处理 |
| --- | --- | --- |
| 在线 | `/healthz` 200，`/api/ready` 为 ready，Agent Card 可读 | 可直接派发任务 |
| 初始化中 | `/healthz` 200，但 `/api/ready` 503 或 `/health` degraded | 等 Khy-OS 后台初始化完成再点「探测」 |
| 离线 | 连不上 / 端口不对 / 主机未启动 | 确认 Khy-OS 已启动、地址与端口正确 |
| 需密钥 | `/v1/*` 返回 401/403 | 在主机设置中填写与 Khy-OS 一致的 `KHY_A2A_API_KEY` |
| A2A 未启用 | 主机在线但 Agent Card 404 | 在 Khy-OS 设 `KHY_A2A_ENABLED=1` 后重启 |
| 需 HTTPS | 真机壳内地址是 `http://` | 用电脑信任环桥接，或给 Khy-OS 配 HTTPS 地址 |

常见问题：

- 浏览器提示连不上但 Khy-OS 已启动：多半是 CORS。把信任环页面的 origin 加到 Khy-OS 的 `CORS_ALLOWED_ORIGINS` 后重启 Khy-OS。
- 任务返回 `received: ...`：Khy-OS 尚未开启 `KHY_A2A_EXECUTOR=1`，当前是默认回显 executor。
- 手机真机填 `http://127.0.0.1:13000` 显示「需 HTTPS」：`127.0.0.1` 指的是手机自己；真机请改用链路 B（电脑桥接）。

## 5. 代码落点

- `src/app/trust-ring/khyHost.ts`：地址规范化、状态判定、探测、A2A 任务派发 / 轮询 / 取消、本地任务记录、`GET/POST /api/apps` 主机应用清单。
- `src/app/trust-ring/apps.ts`：本机应用清单、浏览器关联应用 / 宿主应用识别、应用商店链接解析、目录裁剪与安全解析。
- `src/app/trust-ring/TrustRingProvider.tsx`：主机配置与自动探测（页面可见时 12 秒一次）、主机节点合并、任务派发、电脑端 `task → Khy-OS → khy-task-result` 桥接、设备间与主机的应用目录双向主动同步。
- `src/app/pages/SettingsPage.tsx`：「KhyAiHub 主机」分组与连接对话框。
- `src/app/pages/ChatPage.tsx` / `FilesPage.tsx` / `ConsolePage.tsx` / `AbilitiesPage.tsx` / `DevicePage.tsx`：对齐 Khy-OS APK 的六个主页面，信任环入口在设备页。
- `src/app/pages/TrustRingPage.tsx`：Khy-OS 主机设备球（在线呼吸 / 离线置灰）、环外附近设备（拖到中心配对）、主机状态面板与最近任务。
- `src/app/components/trust-ring/DeviceOrb.tsx`：设备球在线 / 离线呈现。
- `docs/khy-os-apps-route.js`：Khy-OS 侧 `GET / POST /api/apps` 最小实现（可直接复制到 `runtime/node/backend/src/routes/apps.js`）。
- `src/app/trust-ring/khyClientBridge.ts`：Khy 客户端内嵌桥接（已安装应用、启动应用、设备信息、主机配置、HTTP 代发）。
- `docs/khy-client-integration/`：Khy 客户端 Flutter / Kotlin 集成文件与接入步骤。
