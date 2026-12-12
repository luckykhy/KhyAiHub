# ZCode 接入第三方模型（Command Code）配置与排障

> 记录日期：2026-12-07
> 生效配置：`C:\Users\25789\.zcode\v2\provider_config.json`（schemaVersion 1）
> 插件开关：`C:\Users\25789\.zcode\cli\config.json` → `plugins.enabledPlugins`
> 姊妹文档：[docs/opencode-provider-keys.md](opencode-provider-keys.md)（opencode 侧的 provider / key 台账）

本文件记录「把 Command Code 的模型配进 ZCode」的最终配置、几条硬约束，以及
2026-12-07 那次 `Provider rejected the model request.` 的完整排障链——那条错误
看起来像模型厂商故障，实际是 **ZCode 发出的 MCP 工具名超过 OpenAI 64 字符上限**。

---

## 1. 现状：三个 provider

`provider_config.json` 里 `config.providerConfigRules.providerRules[]` 下有三条：

| providerId | 显示名 | api.type | baseUrl | 模型数 |
|---|---|---|---|---|
| `commandcode-free` | Command Code (Free) | `openai-chat-completions` | `https://api.commandcode.ai/provider/v1` | 4 |
| `commandcode` | Command Code | `openai-chat-completions` | `https://api.commandcode.ai/provider/v1` | 66 |
| `commandcode-claude` | Command Code (Claude) | `anthropic-messages` | `https://api.commandcode.ai/provider` | 2 |

**免费档单独成表**（用户要求）：免费模型从付费列表里挪出来，避免挑模型时混淆。
4 个免费模型的实际参数（按 <https://commandcode.ai/docs/resources/pricing-limits> 与 `/models` 核对）：

| 模型 | 上下文 | 备注 |
|---|---|---|
| `recursive/flint-v1.1:free` | **256K**（262144） | 每次请求都推理；1000 次/天 |
| `reflection/beam-contributor:free` | **1M** | 低/中/高/xhigh/max 推理档；1000 次/天 |
| `stealth/glyph-cluster:free` | 256K | 1000 次/天 |
| `stealth/tinsel-alpha:free` | **1M** | **支持图片输入**；无每日次数限制 |

> 免费模型有前置条件：账户里需有 1 美元余额才能开 session；且提示词可能被留存训练
> （`CMD_ZDR=1` 会话里不提供）。

### 1.1 两条 baseUrl 拼接规则（最容易配错的地方）

ZCode 会自己补端点路径：`openai-compatible` 补 `/chat/completions`，`anthropic` 补 `/v1/messages`。

- openai 通道：baseUrl 写到 `/v1` → 实际 `https://api.commandcode.ai/provider/v1/chat/completions`
- anthropic 通道：baseUrl **不能带 `/v1`** → 实际 `https://api.commandcode.ai/provider/v1/messages`
- 写成 `.../provider/v1` 给 anthropic，会拼成 `/provider/v1/v1/messages`

### 1.2 为什么 Claude 必须单独一个 provider

Command Code 的 `/models` 会给每个模型标 `supported_endpoints`。Claude 一族**只**挂
`/messages`，OpenAI 系与多数开源模型挂 `/chat/completions`，发错通道返回 400。
本机上只有 `claude-sonnet-5-5` 与 `claude-haiku-5-5` 在套餐内，其余 Claude 见 §3。

### 1.3 配置片段（照抄即可，key 用自己账号的）

```json
{
  "providerId": "commandcode",
  "templateId": null,
  "providerName": "Command Code",
  "config": {
    "group": "standard-personal",
    "access": { "type": "api-key", "apiKey": "<CMD_API_KEY>" },
    "api": { "type": "openai-chat-completions", "baseUrl": "https://api.commandcode.ai/provider/v1" },
    "personalModelIds": ["deepseek/deepseek-v4.1-flash"],
    "modelOrder": ["deepseek/deepseek-v4.1-flash"]
  }
}
```

每个模型还需要在 `config.modelConfigRules.providerModelRules[]` 有一条同 `providerId` +
`modelId` 的属性（`contextWindow`、`inputFormat`、`supportsToolCall` 等）。**不写也能跑**，
但上下文窗口会按默认值算，压缩时机不准。

> 文件被 app **每 1 秒轮询**（日志里 `reason:"config:personal:poll-changed"`），改完不用重启。
> 但 JSON 校验失败时 app 会**静默回退成空配置**（内存态），所以改前先 `copy` 一份 `.bak`。

---

## 2. 排障：`Provider rejected the model request.`

### 2.1 这句文案的含义

它来自 ZCode 运行时（`resources/glm/zcode.cjs`）的错误映射：**HTTP 400/422** 且错误体
不匹配"上下文超限"识别时，统一降级成这句话。真实原因被吞掉了，要拿到原始错误必须自己抓包。

### 2.2 现场

- provider=`commandcode`，模型 `stealth/tinsel-alpha:free`，2–3 秒即失败
- 请求体（本地代理实录）：239 条消息 / 669,937 字符（≈209k tokens）/ **78 个工具** / 4 张图
- 服务端响应：`400 {"error":{"message":"{\"error\":{\"message\":\"The stealth model could not complete the request.\",\"type\":\"provider_error\"}}"}}`

### 2.3 二分定位（同一份请求体，只改一个变量）

| 变体 | 结果 |
|---|---|
| 原始请求 | 400 `provider_error` |
| 去掉图片 | 400 |
| 去掉 4 个 reasoning 参数（`reasoning` / `reasoning_effort` / `thinking` / `enable_thinking`） | 400 |
| `max_completion_tokens` 降到 8k | 400 |
| 只保留最近 40 条消息 | 400 |
| **去掉 tools** | **200** |
| 非 MCP 工具（34 个） | 200 |
| MCP 工具（44 个） | 400 |
| **78 个工具、但把名字截断到 64 字符** | **200** |

逐个工具二分 → 最小失败集是 `Agent`（1862 字节）；但 `Agent` 单独配短提示又能过，
说明触发条件是"工具 + 真实历史"。继续按名字长度切片后确认：

```
>64 字符的工具名：15 个，全部来自 android-emulator 插件，最长 71
mcp__plugin_android-emulator_android-emulator__android_discover_project
```

**根因**：ZCode 的 MCP 工具名是 `mcp__<serverId>__<toolName>`，MCP 规范允许 128 字符，
OpenAI 的 function name 上限是 **64**，而 ZCode 对 OpenAI 兼容通道不做裁剪。
Command Code 网关遇到超长名就**整包**拒绝，并用 `provider_error` 包一层。

### 2.4 顺带排除的另一个真因：上下文超限

同一句文案也会出现在真正超上下文时，因为 Command Code 的报错体是**双层转义 JSON**，
ZCode 的识别函数认不出嵌套：

```
400 {"error":{"message":"{\"error\":{\"message\":\"The input (300009 tokens) is longer than
the model's context length (262144 tokens).\"}}"}}
```

`flint-v1.1:free` 只有 256K，这种长会话必中，而且**压缩动作本身也会超**，于是先看到
「上下文压缩失败」再看到 provider 拒绝。判据：换 1M 模型（beam / tinsel）或新开会话即可。

### 2.5 处理结果

停用 `android-emulator` 插件：

```json
// C:\Users\25789\.zcode\cli\config.json
{ "plugins": { "enabledPlugins": { "android-emulator@zcode-plugins-official": false } } }
```

剩余工具最长 **56 字符**，请求恢复正常。

**试过但无效的做法**（记录在此，避免再走一遍）：

| 做法 | 结果 |
|---|---|
| 改插件 `.mcp.json` 里 `mcpServers` 的键名（`android-emulator` → `ae`） | 只多出一个 server，旧的还在 |
| 改 `.zcode-plugin/plugin.json` 的 `mcpServers` 键名 | 对 id **无效** |
| 从 `plugin.json` 删除 `mcpServers` 整块，只留 `.mcp.json` | 旧 server 仍在（注册源不在这两个文件里） |

原因有两条：
1. **manifest 声明的 server，其 id 取 `plugin_<插件名>_<插件名>`**，与键名无关；只有 `.mcp.json` 的键名会进 id。
2. 插件目录下装了**两个版本**（`0.1.1` / `0.1.3`），两个都会被注册；运行中的 app 还会把改过的 `plugin.json` 写回去。

### 2.6 代价

- ZCode 会话里暂时没有 Android 模拟器那组工具（设置 → 插件 可一键开回）
- **开回来 Command Code 立刻复发 400**，直到 ZCode 在 OpenAI 兼容通道按 64 字符裁剪 MCP 工具名
- 这是 ZCode 的缺陷，不是 Command Code 的：MCP 允许 128、OpenAI 只允许 64，客户端应适配

---

## 3. 套餐门：哪些模型其实用不了

`GET /provider/v1/models` 列出 111 个模型，**但不带套餐信息**；不能用的会回
`403 MODEL_NOT_IN_PLAN`（"available in Pro and above plans or extra on demand usage"）。
2026-12-07 对 111 个逐个探活（`max_tokens=1`）的结论：

| 类别 | 结果 |
|---|---|
| GPT-6 / 6.1 / 6.2 全家、GPT-5.5 / 5.4 / 5.3-codex | 403 全部不可用 |
| Gemini 4 全家、3.6 / 3.5 / 3.1 flash | 403 |
| Claude | 仅 `claude-sonnet-5-5`、`claude-haiku-5-5` 可用，Opus / Fable / Sonnet 4.6 / Haiku 4.5 均 403 |
| DeepSeek V4 / V4.1 全家、GLM-5.x、Kimi K3 / K2.7、Qwen 3.7/3.8/4、Grok 4.5–4.7、MiMo、Step-5、Hy4、MiniMax M3/M4、Mistral Large 4、Nemotron、Muse | 200 可用 |
| 上游自身故障（非套餐）：GLM-5.1、inkling、Step-3.5-Flash(404)、subq-savant、ornith | 已剔除 |

**升套餐后加回**：在对应 provider 的 `personalModelIds` 与 `modelOrder` 各加一个名字，
再补一条 `providerModelRules`。完整 111 个模型清单与上下文长度见
`%TEMP%\cc-provider-gen.mjs`（生成脚本，含 id / ctx / 是否支持图片）。

---

## 4. 诊断手法（可复用）

`Provider rejected the model request.` 这类被吞掉的错误，靠猜参数很慢，直接抓包：

1. 起本地转发代理（`%TEMP%\cc-capture-proxy2.mjs`，监听 `127.0.0.1:8899`，转发到
   `https://api.commandcode.ai/provider` 并落盘请求体）；
2. 在 `provider_config.json` 加一个临时 provider（`baseUrl: http://127.0.0.1:8899/v1`，
   只挂要测的模型）；
3. 用该 provider 发一条消息；代理在非 2xx 时自动做二分重放（去图片 / 去工具 / 去 reasoning
   参数 / 降 max_tokens / 只保留近期消息）并记日志；
4. 定位到 `tools` 后，再按工具名长度、MCP server 分组、单个 schema 逐层二分。

**关键技巧**：ZCode 是常驻托盘的，**关窗口不会重启**。要真正重启必须结束
`ZCode.exe` 全部进程。脚本化重启时用 WMI 创建脱离进程树的进程，否则负责重启的脚本
会跟着 app 一起被杀：

```powershell
$c = [wmiclass]'Win32_Process'
$c.Create('powershell -NoProfile -WindowStyle Hidden -File <你的脚本>.ps1')
```

---

## 5. 安全提醒

- API key 以**明文**存在 `provider_config.json` 的 `config.access.apiKey`；这是 ZCode 的
  既定存储方式。分享屏录 / 截图前遮住该文件。
- 本次排障得到的 key 已在对话中出现过，介意就轮换后替换三处 provider 的 `apiKey`。
