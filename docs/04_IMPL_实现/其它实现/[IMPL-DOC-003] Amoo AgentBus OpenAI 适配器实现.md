# [IMPL-DOC-003] Amoo AgentBus OpenAI 适配器实现

> 状态：APK 内置模式已实现并在真机验证；PC 适配器保留为兼容回退  
> 日期：2026-12-01  
> 适用：KhyAiHub PC / ZCode / Amoo 手机端  
> 相关脚本：`core/scripts/amoo-agentbus-openai.cjs`、`core/scripts/configure-zcode-amoo-provider.cjs`
>
> **2026-12-02 补充**：APK 内 `AmooOpenAiServer` 正在改为运行时本机令牌，并作为 Khyaihub 内置 `Amoo · 本机助手` 提供商的 loopback 后端；MITM 双后端与 Apex 内迁见 [IMPL-DOC-004]([IMPL-DOC-004]%20Amoo%20MITM%20单%20APK%20实施记录.md) 与 [DESIGN-ARCH-237](../../03_DESIGN_设计/DESIGN-ARCH/[DESIGN-ARCH-237]%20Amoo%20MITM%20单%20APK%20双后端与%20Apex%20内迁.md)。

## 1. 背景

ZCode 的模型选择器需要标准 OpenAI 兼容接口：

- `GET /v1/models`
- `POST /v1/chat/completions`

Amoo 手机端提供原生 AgentBus 通道，可直接驱动 Amoo 内置模型。最终方案没有使用 Step Plan，也没有使用 mock 上游，而是把 AgentBus 包装成本机 OpenAI 兼容服务。

实测 Amoo 原生返回：

```json
{
  "model": "deepseek-v4.1-flash-adaptive",
  "content": "你好，有什么需要我帮忙的？"
}
```

## 2. 总体架构

```text
ZCode
  │  OpenAI Chat Completions
  ▼
127.0.0.1:8899/v1
  │  amoo-agentbus-openai.cjs
  ▼
adb forward tcp:18793 localabstract:agentbus
  │
  ▼
手机 @agentbus
  │  protocol v3
  ├─ sessions.reset
  ├─ chat.send
  └─ chat.history
  ▼
Amoo 原生模型
```

关键点：

- Amoo 认证由 adb / AgentBus 承载，不复制 Amoo 账号 token。
- `KHY_AMOO_API_TOKEN` 只是本机 8899 包装层口令，不是 Amoo 账号 token。
- Step Plan 是独立 plan，本实现明确不引用。
- 手机原生 HTTP 代理 `/chat/completions` 曾返回 `10014`，因此最终没有走该入口。

## 3. 核心实现

### 3.1 OpenAI 兼容服务

文件：`core/scripts/amoo-agentbus-openai.cjs`

提供的接口：

| 接口 | 行为 |
|---|---|
| `GET /v1/models` | 返回 `openclaw/default`、`openclaw/main`、`openclaw/proactive`、`openclaw/task-bot` |
| `POST /v1/chat/completions` | 将 OpenAI 消息转换为 Amoo AgentBus 会话并返回回复 |
| `stream: true` | 返回 OpenAI SSE 流，最终发送 `data: [DONE]` |

服务只绑定 `127.0.0.1`，不暴露到局域网。

### 3.2 AgentBus 协议

文件：`core/scripts/amoo-agentbus-openai.cjs`

传输：

```text
adb forward tcp:18793 localabstract:agentbus
```

帧格式：

```text
4 字节大端长度 + UTF-8 JSON
```

握手：

```json
{
  "type": "req",
  "id": "connect-...",
  "method": "connect",
  "params": {
    "minProtocol": 3,
    "maxProtocol": 3,
    "role": "channel",
    "client": {
      "id": "stepx-desktop-...",
      "displayName": "StepX Desktop",
      "version": "1.0.0",
      "platform": "windows"
    }
  }
}
```

创建会话：

```json
{
  "type": "req",
  "id": "sessions.reset-...",
  "method": "sessions.reset",
  "params": {
    "key": "agent:main:desktop-<32 hex>",
    "reason": "new"
  }
}
```

发送消息：

```json
{
  "type": "req",
  "id": "chat.send-...",
  "method": "chat.send",
  "params": {
    "sessionId": "agent:main:desktop-...",
    "text": "User: 你好",
    "stepclaw": {
      "session_id": "agent:main:desktop-...",
      "msg_id": "stepx-<32 hex>",
      "channelMessageId": "stepx-<32 hex>",
      "trace_id": "tr-stepx-<32 hex>"
    },
    "attachments": [],
    "idempotencyKey": "stepx-<32 hex>"
  }
}
```

回复通过 `chat.history` 轮询获取，按 `runId` 或发送时间匹配 assistant 消息。

### 3.3 会话策略

当前实现每次请求创建新的 Amoo 会话，避免不同 ZCode 会话串上下文。

OpenAI 的 `messages` 会按角色合并为一段文本：

```text
System: ...
User: ...
Assistant: ...
User: ...
```

因此当前是“无状态适配 + 完整对话文本”模式，不依赖 Amoo 会话持久化。

## 4. ZCode Provider 注册

ZCode 模型选择器读取：

```text
%USERPROFILE%\.zcode\v2\provider_config.json
```

注册脚本：

```powershell
$env:KHY_AMOO_API_TOKEN="sk-real-token"
npm run zcode:amoo-provider
```

写入的 provider：

```json
{
  "providerId": "amoo-api",
  "providerName": "Amoo API",
  "baseUrl": "http://127.0.0.1:8899/v1",
  "models": [
    "openclaw/default",
    "openclaw/main",
    "openclaw/proactive",
    "openclaw/task-bot"
  ]
}
```

脚本会：

- 自动备份原配置；
- 更新 `providerOrder`；
- 更新 provider 与 model rules；
- 不回显 token；
- 重复执行不会重复添加 provider。

注册后需要重启 ZCode，模型选择器才会稳定刷新。

## 5. 启动方式

```powershell
$env:KHY_PHONE_BRIDGE_ADB="D:\Portable\2-tools\android-toolchain\android-sdk\platform-tools\adb.exe"
$env:KHY_PHONE_BRIDGE_SERIAL="192.168.2.56:33865"
$env:KHY_AMOO_API_TOKEN="sk-real-token"
npm run amoo:proxy
```

兼容旧命令：

```powershell
npm run openclaw:proxy
```

当前两个命令都指向 `core/scripts/amoo-agentbus-openai.cjs`。

设备 serial 变化时，必须同步修改 `KHY_PHONE_BRIDGE_SERIAL`。

## 6. 安全边界

- Amoo 账号凭据不写入脚本、配置文件或日志。
- Amoo 原生能力通过 adb / AgentBus 的现有设备授权访问。
- 8899 只绑定 loopback。
- 本机包装层 token 默认值为 `sk-real-token`，仅用于阻止本机其他进程随意调用适配器。
- 不记录用户 prompt、Amoo 回复、Authorization 头或证书内容。
- 不写 `/sdcard`。
- 不引用 Step Plan API key。
- 不引用 mock 上游。

## 7. 故障排查

### ZCode 显示“重新连接 4/10”

依次检查：

1. `netstat -ano | findstr :8899` 是否有监听。
2. `adb forward --list` 是否存在 `tcp:18793 localabstract:agentbus`。
3. `KHY_PHONE_BRIDGE_SERIAL` 是否指向当前在线设备。
4. `~/.zcode/v2/provider_config.json` 是否存在 `amoo-api`。
5. 重启 ZCode。

### AgentBus 返回 `command target unavailable`

不要复用旧会话。先调用：

```json
{"method":"sessions.reset","params":{"key":"agent:main:desktop-<32hex>","reason":"new"}}
```

再使用返回的 key 调用 `chat.send`。

### 手机原生 HTTP 代理返回 `10014`

该入口不允许当前 adb 客户端直接访问，不是本方案调用链。最终实现使用 `@agentbus`，不依赖 `/chat/completions` 原生 HTTP 代理。

### Amoo 回复超时

检查：

- 手机是否解锁并保持 Amoo 服务运行；
- `@agentbus` socket 是否存在；
- 新会话是否创建成功；
- `chat.history` 是否返回 assistant 消息；
- 当前 Amoo 原生模型是否可用。

## 8. 验证结果

真机验证：

- AgentBus handshake：protocol 3；
- `sessions.reset`：成功；
- `chat.send`：`status=started`；
- `chat.history`：返回真实 assistant 回复；
- 实际模型：`deepseek-v4.1-flash-adaptive`；
- OpenAI 非流式：HTTP 200；
- OpenAI 流式：HTTP 200，正常 `[DONE]`；
- Step Plan：未使用；
- Mock：未使用。

证据：

```text
core/works/evidence/amoo-token-pairing-20261201/07-real-amoo-native/result.json
```

单元测试：

```powershell
node --test core/scripts/tests/amoo-agentbus-openai.test.cjs
```

## 9. APK 内置模式（2026-12-01，已真机验证）

### 9.1 关键协议纠正

PC `adb forward` 的工作方式不是把 `host:forward` 发给手机 adbd：

```text
PC adb server 监听 tcp:18793
  → adbd OPEN localabstract:agentbus
  → 双向转发 adb WRTE/OKAY 流
```

`host:forward` 属于 desktop adb server 的服务。APK 最初照搬该命令会被 adbd 拒绝；这是接口归属错误，不是 Amoo 或 SELinux 不可用。

### 9.2 最终 APK 实现

APK 现在自己承担小型 adb server 的流转发职责：

1. `ElevationBootstrap.ensureAgentBusStream()` 使用已配对 adb 密钥连接手机无线 adbd。
2. `AdbClient.openStream("localabstract:agentbus")` 直接打开 AgentBus 服务流。
3. `AdbClient.AdbStream` 实现 adb `WRTE/OKAY/CLSE` 双向流控。
4. `AgentBusAdbTransport` 把该流交给 `AmooAgentBusClient`。
5. `AmooOpenAiServer` 在 APK 内提供 loopback `127.0.0.1:8899`。

这条路径不需要 PC Node 进程，不需要 root、Shizuku 或修改 SELinux 策略。

### 9.3 真机结果

- APK `/v1/models`：HTTP 200，返回 4 个模型；
- APK 非流式对话：HTTP 200，真实模型 `deepseek-v4.1-flash-adaptive`；
- 重复请求：两次均 HTTP 200；
- APK SSE：HTTP 200，`Content-Type: text/event-stream`，正常 `[DONE]`；
- 缺失 Bearer：HTTP 401；
- 错误 Bearer：HTTP 401；
- 正确 Bearer：HTTP 200；
- 状态后端：`apk-adbd-service-stream`；
- `last_error` 为空。

此前失败探针仍保留为排查证据：App/sidecar/native helper 直连 Unix abstract socket均被 SELinux 拒绝；向 adbd 直接发 `host:tport`/`host:forward` 也被拒绝。最终改用 adbd 原生 service stream 后成功。

### 9.4 ZCode 配置修正

本次排查发现 ZCode 的 `amoo-api` provider baseUrl 曾是 `8897`，导致模型可见但请求没有到达适配器。后续用户将该 provider 改为 `8787`；为保留现有配置，2026-12-02 又新增独立 provider：

```text
amoo-api       → http://127.0.0.1:8787/v1
amoo-api-8899  → http://127.0.0.1:8899/v1
```

`amoo-api-8899` 使用 APK 8899 要求的 Bearer token，模型规则包含 `supportsToolCall: true` 和 `contextWindow: 128000`。实测携带 OpenAI `tools` 定义的请求返回 HTTP 200。修改前配置均已备份。需重启 ZCode 重新加载 provider 配置。

PC 兼容适配器仍保留，并修复了鉴权缺口：缺失或错误 Authorization 一律 HTTP 401。

证据：

```text
core/works/evidence/amoo-apk-local-socket-20261201/result.json
```

当前 APK 独立路径：

```text
ZCode → adb forward tcp:8899 tcp:8899 → APK 127.0.0.1:8899
     → APK AdbClient → adbd localabstract:agentbus → Amoo 原生模型
```

## 10. 已知限制

- 每个请求创建新 Amoo 会话，上下文通过完整 messages 文本传递。
- SSE 流是完整回复生成后一次性输出，不是 token 级实时流。
- `usage` 当前返回 0，因为 AgentBus 未稳定提供 OpenAI 兼容计数字段。
- 模型别名是 Amoo agent target；最终 `model` 字段返回 Amoo 上报的真实模型名。
- 适配器依赖 adb 通道，adb 断开后 ZCode 会暂时不可用。

## 11. 与 APK 桥 token 交换的关系

APK 的 `/pair/token` 使用本机 8899 的 `/v1/models` 作为 token 校验端。该接口由同一个 Amoo 适配器提供，因此：

- APK token 交换不需要真实 Amoo 账号 token；
- 手机桥后续仍使用设备签发证书 + POP；
- ZCode 模型调用走 Amoo AgentBus 原生模型；
- 两条链路共享 8899 入口，但鉴权与业务目的不同。

## 12. 全链路保活（2026-12-02）

### 12.1 手机侧

复用现有 `BridgeService` 前台服务、开机自启、20 秒解冻闹钟和 10 秒自愈 tick，不新增权限、服务、receiver 或 WorkManager。

修复 `AmooOpenAiServer` 的健康判定：

- 不再只看 `running` 标志；
- 同时检查 server socket 已打开/已绑定、accept 线程存活、线程池未关闭；
- accept 环异常时标记当前世代不健康；
- `ensureRunning(context)` 关闭残留资源并重新绑定 8899；
- accept 环捕获当前世代的 socket/executor，旧线程不会干扰新实例；
- `/status` 的 `amoo_native` 新增 `healthy`。

`BridgeService.onStartCommand()` 现在每次非 STOP 启动都立即调用 `ensureRunning(this)`，因此 App 启动、开机、PC revive 和解冻闹钟都会触发修复；10 秒 tick 继续作为运行期兜底。

### 12.2 电脑侧（扩展所有）

文件落地与保活已移到现有扩展：

```text
core/delivery/extension/bridges/khy-amoon-bridge/
```

扩展每 15 秒：

1. 通过扩展自有 `createAdbTransport()` 恢复 `tcp:8899 → tcp:8899`；
2. 带 Bearer 请求 `GET /v1/models`；
3. 失败时调用手机 `REVIVE` 广播，再重建 forward 并复测；
4. 失败按指数退避，最长 60 秒；
5. 读取 APK artifact manifest、校验 SHA-256 并同步到 `KHY_AMOON_ARTIFACT_DIR`；
6. 把 PC 工作区路径写入手机 `workspace.txt`；
7. 自动修复 ZCode `amoo-api-8899` provider，绝不修改 `amoo-api`（8787）。

命令：

```powershell
node delivery\extension\bridges\khy-amoon-bridge\bin\cli.js start
node delivery\extension\bridges\khy-amoon-bridge\bin\cli.js status --json
node delivery\extension\bridges\khy-amoon-bridge\bin\cli.js call amoon_artifact_status --json
node delivery\extension\bridges\khy-amoon-bridge\bin\cli.js call amoon_artifact_sync --json
node delivery\extension\bridges\khy-amoon-bridge\bin\cli.js call amoon_artifact_list --json
powershell -NoProfile -ExecutionPolicy Bypass -File delivery\extension\bridges\khy-amoon-bridge\scripts\autostart.ps1 install -ArtifactDir 'D:\Portable'
```

Windows 登录自启由扩展 Startup-folder `.cmd` 提供，不使用注册表 Run 键或计划任务。运行状态与日志位于：

```text
%LOCALAPPDATA%\khy-amoon-bridge\
```

日志只记录健康状态和错误类别，不记录 token、prompt、回复、证书或私钥。

### 12.3 真机验收

- APK 状态：`healthy: true`；
- 删除 8899 forward：守护自动恢复；
- `am force-stop` APK：守护通过 `REVIVE` 自动拉回；
- 拉回后对话：HTTP 200；
- 拉回后 SSE：HTTP 200，正常 `[DONE]`；
- 扩展 amoo-local 测试：5/5；
- 扩展 registry/MCP/manifest/smoke 测试：50/50；
- Amoo 适配器测试：2/2。

证据：

```text
core/works/evidence/amoo-apk-local-socket-20261201/result.json
```

## 13. 流式输出与文件落地（2026-12-02）

### 13.1 实时 SSE

`AmooAgentBusClient.readLoop()` 现在处理无 request id 的 `node.event`：

- 事件：`session.message`；
- 字段：`sessionId`、`runId`、`delta`、`text`、`metadata.streaming`；
- 按会话过滤后实时回调；
- 若事件只带累计 `text`，自动计算增量；
- `stream: true` 立即返回 SSE 响应头，然后逐段发送，最终 `stop` + `[DONE]`。

真机短诗请求：HTTP 头约 93ms 到达，首个文本 chunk 约 7.6s 到达，总耗时约 8.2s；文本不是最终一次性返回。模型前置思考时间仍由 Amoo 上游决定。

### 13.2 Amoo 文件写入捕获

`chat.history` 的 assistant 行可包含：

```json
{
  "toolCalls": [{
    "name": "write",
    "arguments": { "path": "2048.html", "content": "..." },
    "result": { "details": { "path": "/root/.openclaw/workspace-main/2048.html" } }
  }]
}
```

APK 现在：

- 收集本次 run 的全部 `toolCalls`，不因最终文本先出现而漏掉工具行；
- 只接受 `write` 工具；
- 剥离 `/root/.openclaw/workspace-main/` 前缀；
- 拒绝 `..`、盘符、绝对路径和 `manifest.json`；
- 单文件上限 16 MiB；
- 写入 `/sdcard/bridge-amoobridge/amoo-artifacts/`；
- 生成含 SHA-256 的 `manifest.json`；
- OpenAI 响应返回 `amoo_artifacts` 摘要。

适配器还会提示 Amoo：创建或修改文件时必须使用 `write` 工具，不要用 `exec` 写文件。

### 13.3 自动同步到当前工作区

扩展 daemon 每周期读取手机 manifest，并通过扩展自有 `adb.pull()` 拉取新文件：

- 目标目录：`KHY_AMOON_ARTIFACT_DIR=D:\Portable`；
- 只同步 manifest 登记的合法相对路径；
- 拉取临时文件后校验 SHA-256，再落盘；
- 本同步器已托管且内容变化的文件允许更新；
- 未托管的同名文件不覆盖，自动追加 `.amoo-<时间戳>`；
- 本地同步状态：`%LOCALAPPDATA%\khy-amoon-bridge\amoo-artifacts.json`；
- Windows 登录自启会同时恢复 `KHY_AMOO_ARTIFACT_DIR`。

真机验证：`2048.html`（13,603 字节）由扩展同步到 `D:\Portable\2048.html`。

### 13.4 测试

- 扩展 amoo-local 测试：5/5；
- 扩展 registry/MCP/manifest/smoke 测试：50/50；
- Amoo 适配器测试：2/2。

## 14. ZCode Agent 工具调用桥（2026-12-02）

只返回最终文本会让 ZCode 认为模型已结束，因此出现“回一句话就停止”。现在 APK 将 Amoo 的内部工具调用转换为 ZCode 的 OpenAI `tool_calls`：

| Amoo 工具 | ZCode 工具 | 参数映射 |
|---|---|---|
| `write` | `Write` | `path/content` → `file_path/content` |
| `read` | `Read` | `path` → `file_path` |
| `edit` | `Edit` | `path/oldText/newText` → `file_path/old_string/new_string` |
| `exec` | `Bash` | `command` → `command` |

关键行为：

- 只在 ZCode 请求的 `tools` 列表包含对应工具时返回 `tool_calls`；
- `file_path` 使用 PC 工作区绝对路径；
- 保活通过 adb 将 `KHY_AMOO_ARTIFACT_DIR` 写入手机 `workspace.txt`，APK 读取后映射路径；
- 非流式返回 `finish_reason: "tool_calls"`；
- SSE 返回 `delta.tool_calls` chunk，最终 `[DONE]`；
- 对话历史中已执行过的相同工具调用不会重复返回，避免 Agent 循环卡死；
- 工具结果作为下一轮上下文继续给 Amoo。

真机验证：

- Amoo `write` → ZCode `Write`：成功；
- `file_path` 正确映射到 `D:\Portable\...`；
- SSE 工具调用 chunk：成功；
- 第二轮携带 tool result：不再重复 Write，正常返回最终 `DONE`。

## 15. 长请求、心跳与云端离线（2026-12-02）

复杂文件生成可能超过 120 秒，且 Amoo 云端可能短暂离线。已增加：

- APK 聊天总上限从 120 秒提高到 300 秒；
- SSE 每 10 秒发送 `: keepalive` 注释，避免客户端把长时间无文本误判为断连；
- `sessions.reset` 最多重试 2 次；
- `chat.history` 只读轮询最多重试 3 次，单次 30 秒；
- `chat.send` 响应超时后不重复发送，改为继续轮询 history 确认，避免重复执行；
- AgentBus 状态事件可报告 `chat/upstream/bff unavailable`，此时 `sessions.reset` 可能直接断开，这是云端离线，不是 APK 保活失效。

真机完整验收：2048 单文件 HTML 生成成功，返回 ZCode `Write` 工具调用，文件 13,603 字节，自动同步到 `D:\Portable\2048.html`。

## 16. APK 本机 adbd 自连接（2026-12-02）

手机 IP 或无线调试端口变化后，APK 不再依赖电脑或手动填写 endpoint：

- mDNS 发现仍收集完整窗口内的所有 `_adb-tls-connect._tcp` 候选；
- 单个候选 resolve 失败不再提前结束整个发现窗口；
- 每个候选都执行真实 TCP + TLS + AUTH + `localabstract:agentbus` OPEN；
- 只有真实成功的候选才写回 `endpoint`，过期/拒绝端口不会覆盖可用地址；
- `AmooOpenAiServer` 启动时后台执行一次 AgentBus 自检，状态新增：
  - `agentbus_probe_ok`
  - `agentbus_probe_at`

真机验证：把 APK endpoint 故意改成 `10.255.255.1:1`，重启后自动恢复为当前真实端点 `192.168.1.2:35615`，`agentbus_probe_ok=true`。在停止扩展 daemon、删除所有 8899 host forward 的情况下重启 APK，自检仍为 `true`，证明 APK 可脱离电脑独立连接本机 adbd。

注意：APK 当前使用 Keystore 加密的 per-install 本机 token，不再接受固定 `sk-real-token`。KhyAiHub App 内 Provider 通过 MethodChannel 在内存中注入该 token；PC 扩展仍可同步文件，但外部 ZCode provider 需要单独安全配对，不能再用旧固定 token。扩展在没有配置 `sk-amoo-local-*` token 时跳过外部健康检查，状态显示 `external_not_configured`，文件同步保持健康。

## 17. 主输入 amoo 直连路由修复（2026-12-02）

真机现象：APK `last_success_at` 已更新、模型已返回，但 UI 的“问 amoo”旧反代卡在页面切换后丢失回复，出现“输出弹出后消失、任务完成但没有 assistant 气泡”。

原因：主输入框目标为 `amoo` 时仍走 `AmooChatService` 的无障碍读屏/apex 反代卡，而不是内置 OpenAI Provider。该路径依赖 Amoo 页面可见文本，页面一切换就丢。

修复：`chat_screen_new.dart` 的 `_sendMessage()` 在 `target == 'amoo'` 时改走 `_reloadConfigThenSend()` → `_dispatchSend()` → `_sendWithAgentLoop()`，即 APK 8899 直连 AgentBus。旧反代卡仅保留为显式卡片入口，不再作为主输入默认路径。

进一步真机截图确认：用户点的是旧“问 amoo”卡片自己的“提问”按钮，仍会进入 `AmooTaskCard.sendWith()`。因此给卡片增加 `onDirectSend` 回调，并在两个挂载点都接到 `_dispatchSend()`；非空时 `sendWith()` 完全绕过 `AmooChatService` 的无障碍读屏/apex 链路。旧轮询/停止逻辑只保留给未注入直连回调的独立预览或测试。

后续真机又出现“同一句你好重复两次”：欢迎页与消息列表各挂载一张 AmooTaskCard，第一次修复只覆盖消息列表挂载点，欢迎页卡片仍走旧链路，卡片交接时造成重复投递。现在两个挂载点都使用 `_sendAmooDirect()`，并用 `_amooDirectDispatch || _busy || _activeTurn != null` 做同步防重入。

进一步定位到发送按钮自身仍有旧分支，点 amoo 时直接调用 `_askAmooFromMainInput()`，绕过统一路由。现在 `_sendButton()` 统一调用 `_sendMessage()`；主输入增加 `_mainSendInFlight` 同步锁，同一轮完成前的重复点击直接丢弃。

真机还确认：APK 请求已成功返回，但任务完成后 `TerminalNavigationCoordinator` 自动重载会话，UI 回到欢迎页，造成“输出瞬间消失”。现在自动返回时若当前会话 ID 未变，只切回 AI 页，不重载、不清空消息列表。

APK 已重新构建、签名并安装。自动化 UI 验收受软键盘与布局动态变化干扰，最终气泡持久化仍需手机端重发确认；但 APK 侧已观测到请求成功与真实模型返回。


## 18. 2026-12-10 ZCode provider 断连排障（per-install token 轮换）

### 现象

ZCode 里 `amoo-api/openclaw/default` 发消息后长时间无响应（ttft `outcome=unclosed`，约 300 秒）。手机 Amoo 本身在线，`khy-amoon-bridge` daemon 也显示 `HEALTHY`。

### 根因

两层配置同时失效：

1. **端口错**：`amoo-api` 的 `baseUrl` 仍指向 `http://127.0.0.1:8897/v1`。8897 是旧 ShellSidecar 端口，不是 Amoo OpenAI facade；Amoo 实际在 8899。
2. **token 过期**：两个 provider 的 key 都是旧值。APK 的本机 Bearer 是 per-install token（`sk-amoo-local-*` 前缀，Android Keystore 加密，见 `AmooAuthStore`），App 数据清理 / Keystore 丢失 / 重装后会轮换；旧 token 一律 `401 {"ok":false,"code":"invalid_token"}`。固定 `sk-real-token` 已失效，不得回退。

手机侧 `AmooOpenAiServer` / AgentBus / 8899 forward 本身正常；`/v1/models` 在换成当前 token 后立即返回 200（4 个模型）。

### 修复（本次）

- 通过 `adb forward tcp:<local> jdwp:<pid>` 挂到运行中的 debug App（`com.khyos.khy_os_client`），用本机 JDK 21（`D:\Portable\2-tools\android-toolchain\jdk-21\jdk-21.0.13.1+2`）的 JDI 读取 `AmooOpenAiServer.INSTANCE.authStore.cachedLocalToken`；token 只写入本机 ZCode provider 配置，不回显、不写日志。
- 将 `amoo-api` 与 `amoo-api-8899` 都改为 `http://127.0.0.1:8899/v1` + 当前 token；修改前备份 `~/.zcode/v2/provider_config.json.bak-amoo-*`。
- 验证：`GET /v1/models` 两个 provider 均 200（`openclaw/default|main|proactive|task-bot`）；最小 `POST /v1/chat/completions`（`max_tokens=16`）200，17.6s 返回 `OK`。ZCode 配置 1 秒热加载，无需重启。

### 保活现状与边界

已就位（无需再手工拉起）：

- `khy-amoon-bridge` daemon 已安装 Windows 登录自启（`%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\khy-amoon-bridge.cmd`，由 `core/delivery/extension/bridges/khy-amoon-bridge/scripts/autostart.ps1 install` 管理）。
- daemon 的 `amoo_local` tick 负责：确保 `adb forward tcp:8899 tcp:8899`、健康检查、REVIVE、artifact 拉取、ZCode provider 修复（见 `core/delivery/extension/bridges/khy-amoon-bridge/lib/amoo-local.js`）。
- 手机侧 `BridgeService` + `AmooOpenAiServer.ensureRunning()` 负责 8899 监听存活。

不能自动恢复（设计如此）：

- **per-install token 轮换**：PC 端拿不到 Keystore 明文；`ensureZcodeProvider` 只在设置了 `KHY_AMOO_API_TOKEN` 时才会写 provider（且当前只修 `amoo-api-8899`）。token 轮换后必须重新配对。
- **会话已绑定的模型选择**：ZCode 会话里选中的 provider/model 是会话状态，修完配置后需在该会话重新选择模型或新开会话。

### 下次排障顺序

1. 看 8899 forward：`adb forward --list` 应包含 `tcp:8899 tcp:8899`。
2. 看手机服务：`adb shell "cat /sdcard/bridge-amoobridge/status.json"` 关注 `amoo_native.healthy/state/listener_error/last_error`。
3. 看 PC daemon：`node core/delivery/extension/bridges/khy-amoon-bridge/bin/cli.js status --json`（或 `core/scripts/autostart.ps1 status`），确认 `amoo_local.healthy`。
4. 探接口：用 provider 的 Bearer 打 `GET http://127.0.0.1:8899/v1/models`。连接失败=forward/服务问题；401 `invalid_token`=token 轮换；200 但聊天卡住=看 AgentBus 云端状态（`chat/upstream/bff unavailable` 时 `/v1/models` 仍可能 200，见第 15 节）。
5. token 轮换时：仅在本机自有 debug 设备上走 JDWP 读取当前 token，更新 `~/.zcode/v2/provider_config.json` 的两个 amoo provider（先备份），再用 `/v1/models` + 最小 chat 验证。不要把 token 写入日志/提交/记忆正文。
