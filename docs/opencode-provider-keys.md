# OpenCode Provider & Key 清单

> 最后更新：2026-10-21
> 生效配置：`D:\Portable\Tools\opencode\xdg\opencode\opencode.json`
> （经用户级环境变量 `XDG_CONFIG_HOME=D:\Portable\Tools\opencode\xdg` 生效——opencode 启动时
> 按 XDG 读取该路径，**增删 provider 必须落到这个文件**，改别的副本不生效。
> 注意：`C:\Users\25789\.config\opencode\opencode.json` 是历史遗留的非生效副本，勿改）
> 用途：在其他电脑快速重建 opencode provider 配置

---

## 1. SupXH（免费聚合）

| 项目 | 值 |
|------|-----|
| Base URL | `https://speed44.toter.me/v1` |
| 备用地址 | `https://api.supxh.xin` |
| API Key | `{env:SUPXH_API_KEY}`（需设置环境变量） |
| API 类型 | OpenAI 兼容 |

**可用模型：**
- `claude-sonnet-4-5` — Claude Sonnet 4.5（200K ctx）
- `claude-opus-4-5` — Claude Opus 4.5（200K ctx）
- `gemini-3-flash` — Gemini 3 Flash（1M ctx）
- `gemini-2.5-pro` — Gemini 2.5 Pro（1M ctx）
- `gemini-3.1-pro` — Gemini 3.1 Pro（1M ctx）
- `入梦 Flash`

---

## 2. Command Code

| 项目 | 值 |
|------|-----|
| Base URL | `https://api.commandcode.ai/provider/v1` |
| API Key | `{env:COMMAND_CODE_API_KEY}`（需设置环境变量） |
| API 类型 | OpenAI 兼容 |

**可用模型（部分）：**
- `claude-sonnet-5` / `claude-sonnet-4-6` / `claude-opus-5` / `claude-opus-4-8`
- `gpt-5.6-luna` / `gpt-5.6-sol` / `gpt-5.6-terra` / `gpt-5.5`
- `deepseek/deepseek-v4-pro` / `deepseek/deepseek-v4-flash`
- `moonshotai/Kimi-K3`
- `zai-org/GLM-5.3` / `zai-org/GLM-5.2`
- `MiniMaxAI/MiniMax-M3` / `minimax/minimax-m3-free`
- `xiaomi/mimo-v2.5-pro` / `xiaomi/mimo-v2.5`
- `Qwen/Qwen3.8-Max` / `Qwen/Qwen3.7-Max`
- `google/gemini-3.7-flash`
- `xai/grok-4.5` / `xai/grok-4.6`
- `poolside/laguna-s-2.1-free`
- `meituan/LongCat-2.0:free`

---

## 3. 智谱 GLM Coding Plan

| 项目 | 值 |
|------|-----|
| Base URL | `https://open.bigmodel.cn/api/coding/paas/v4` |
| API Key | `{env:GLM_API_KEY}`（需设置环境变量） |
| API 类型 | OpenAI 兼容 |

**可用模型：**
- `glm-5.3` — GLM-5.3
- `glm-5.3-flash` — GLM-5.3-Flash

---

## 4. OpenCode Go

| 项目 | 值 |
|------|-----|
| Base URL | `https://opencode.ai/zen/go/v1` |
| API Key | `{env:OPENCODE_GO_API_KEY}`（需设置环境变量） |
| API 类型 | OpenAI 兼容 |

**可用模型：**
- `grok-4.5`, `gpt-5.6-luna`, `glm-5.3`, `glm-5.2`, `glm-5.1`
- `kimi-k3`, `kimi-k2.7-code`, `kimi-k2.6`
- `mimo-v2.5`, `mimo-v2.5-pro`
- `minimax-m3`, `minimax-m2.7`, `minimax-m2.5`
- `qwen3.8-max`, `qwen3.7-max`, `qwen3.7-plus`, `qwen3.6-plus`
- `deepseek-v4-pro`, `deepseek-v4-flash`
- `hy3`, `ox-alpha-free`

---

## 5. OpenRouter

| 项目 | 值 |
|------|-----|
| Base URL | `https://openrouter.ai/api/v1` |
| API Key | `<your-openrouter-api-key>` |
| API 类型 | OpenAI 兼容 |

**白名单模型（free）：**
- `z-ai/glm-5.2:free`
- `cohere/north-mini-code:free`
- `nvidia/nemotron-3-ultra-550b-a55b:free`
- `nvidia/nemotron-3.5-lightning:free`
- `nvidia/nemotron-3-super-120b-a12b:free`
- `nvidia/nemotron-3-nano-30b-a3b:free`
- `nvidia/nemotron-nano-9b-v2:free`
- `thinkingmachines/inkling:free`
- `thinkingmachines/inkling-small:free`
- `poolside/laguna-s-2.1:free`
- `poolside/laguna-xs-2.1:free`
- `google/gemma-4-31b-it:free`
- `google/gemma-4-26b-a4b-it:free`
- `dots-studio/dots-3-note-preview:free`
- `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free`
- `minimax/minimax-m3:free`
- `openrouter/free`
- `nvidia/nemotron-3.5-content-safety:free`
- `liquid/lfm-2.5-2.6b:free`

---

## 6. StepFun（阶跃星辰）

| 项目 | 值 |
|------|-----|
| Base URL | `https://api.stepfun.com/step_plan/v1` |
| API Key | `{env:STEPFUN_API_KEY}`（需设置环境变量） |
| API 类型 | OpenAI 兼容 |

**可用模型：**
- `step-3.7-flash`

---

## 7. Sense Nova（商汤）

| 项目 | 值 |
|------|-----|
| Base URL | `https://token.sensenova.cn/v1` |
| API Key | `{env:SENSENOVA_API_KEY}`（需设置环境变量） |
| API 类型 | OpenAI 兼容 |

**可用模型：**
- `sensenova-6.7-flash-lite`

---

## 8. Agnes

| 项目 | 值 |
|------|-----|
| Base URL | `https://apihub.agnes-ai.com/v1` |
| API Key | `{env:AGNES_API_KEY}`（需设置环境变量） |
| API 类型 | OpenAI 兼容 |

**可用模型：**
- `agnes-2.0-flash`, `agnes-2.5-flash`, `agnes-2.5-pro-alpha`
- `agnes-image-2.0-flash`, `agnes-image-2.1-flash`
- `agnes-video-v2.0`

---

## 9. OpenCode Zen（官方免费免登录）

| 项目 | 值 |
|------|-----|
| Base URL | `https://opencode.ai/zen/v1` |
| API Key | 免登录（客户端指纹门控），无需配置 key |
| API 类型 | OpenAI 兼容 |
| 模型清单来源 | opencode 内置 `opencode` provider（`opencode/<模型id>`），**无需在 opencode.json 中配置** |

**当前免费模型（2026-10-24 实测上游目录，`opencode models` 的 `opencode/*` 项）：**
- `mimo-v2.6-flash-free` — MiMo V2.6 Flash（实测可用）
- `big-pickle`（实测可用）
- `glm-5.3-flash-free` — GLM 5.3 Flash
- `deepseek-v4.1-flash-free` — DeepSeek V4.1 Flash
- `flint-40b-free` — 2026-10-24 上游新增
- `jev-1.13-free` — 10-21 曾下线、10-24 上游已恢复
- `nemotron-3.5-lightning-free`
- `nemotron-3.5-super-vl-free`（支持图像）
- `beam-free` — 上游仍在目录，但实测 403 地区封锁（见下「出口 IP 与配额」）

**已废弃（勿用；实测 2026-10-09 上游返回 401/410/403）：**
- `mimo-v2.5-free` / `deepseek-v4-flash-free` — 上游 401 not supported
- `exo-free` — 410 ModelDeprecated
- `ling-3.0-flash-fin-free` — 上游不可用
- `muse-spark-1.2/1.3-contributor-free` — 403 地区封锁
- `minimax-m3.1-flash-free` / `longcat-2.5-preview-free` / `nemotron-3-ultra-free` — 2026-10-24 上游目录已收

> 目录里「消失」的 id **不写进废弃台账**：`jev-1.13-free` 10-21 下线、10-24 回来即证——记成永久废弃会把还能用的模型藏起来。台账只记「目录里挂着但调用会炸」的那批。

### 出口 IP 与配额（2026-10-24 实测）

上游免费层的三道门，khy-os 侧各自对应：

| 上游现象 | 实测响应 | 含义 |
|---|---|---|
| 裸 curl / 非 opencode UA | `403 FreeTierError`（can only be used from within OpenCode） | 指纹门控：`User-Agent` 须是 `opencode/<channel>/<version>/<client>` 形态 |
| 共享代理 IP | `403`（abusive traffic from this IP address） | IP 信誉 |
| 本机 IP、合法 UA | `429 FreeUsageLimitError`（Free usage limit reached） | **免费配额按出口 IP 计** |

推论：**一个 IP 的配额被共享，等于所有人一起被限**。所以免费渠道要「在哪台机器上允许，就在
那台机器上用它的机器码和 IP」——服务端代发时，所有用户共用服务端的 IP 与配额。

**khy-os 侧的身份（机器码）**：`services/zenIdentity.js` 提供**每机一份、跨重启稳定**的身份：
- session id 沿用 opencode `Identifier.create` 形态 `ses_<12 hex><14 base62>`（上游门控拒收非 12 hex 开头）；
- project uuid 为 v4 形态；
- 从 `KHY_MACHINE_ID`（否则 hostname）确定性派生 → 同机恒定、异机相异；
- 落盘 `<dataHome>/zen_identity.json` → **重启不再是「新设备」**（旧实现是进程级随机，每重启换一次）。

**显式覆盖（用户明确指定修改的唯一入口）：**

| env | 作用 |
|---|---|
| `KHY_ZEN_IDENTITY` | 主门。默认开；`0/false/off/no` 关 → 逐字节回退旧的进程级随机行为 |
| `KHY_ZEN_SESSION_ID` | 显式指定 session id |
| `KHY_ZEN_PROJECT_ID` | 显式指定 project uuid |
| `KHY_ZEN_IDENTITY_FILE` | 身份落盘路径（对齐 `KHY_ZEN_RETIRED_FILE` 约定） |

**khy-os 侧同步**：免费渠道发现清单 `services/freeModelChannels.js` 与网关路由种子
`services/gateway/builtinProviderConfig.js` 的 opencode-zen 条目均已同步为上述目录；
废弃项以 `services/zenRetiredModels.js` 台账为准（调用撞上 410/401 会自动补录，下次
列表刷新即消失）。

---

## 10. Requesty Free

| 项目 | 值 |
|------|-----|
| Base URL | `https://router.requesty.ai/v1` |
| API Key | `{env:REQUESTY_API_KEY}`（key 在生效配置 opencode.json 中） |
| API 类型 | OpenAI 兼容 |

**可用模型：**
- `nvidia/nemotron-3-ultra-550b-a55b` — Nemotron 3 Ultra 550B（免费）
- `nvidia/nemotron-3-super-120b-a12b` — Nemotron 3 Super 120B（免费）
- `nvidia/nemotron-3.5-lightning-30b-a3b` — Nemotron 3.5 Lightning 30B（免费）
- `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` — Nemotron 3 Nano Omni 30B（免费，支持图像）
- `nvidia/nemotron-3-nano-30b-a3b` — Nemotron 3 Nano 30B（免费）
- `nvidia/nemotron-3.5-content-safety`
- `nvidia/muse-glimmer-30b`
- `google/gemma-4-31b-it`
- `mistral/leanstral-1-5`
- `poolside/laguna-m.1` / `poolside/laguna-xs.2`
- `novita/inclusionai/ling-3.0-tiny`

---

## 11. TierFlow Free

| 项目 | 值 |
|------|-----|
| Base URL | `https://tierflow.cn/v1` |
| API Key | `{env:TIERFLOW_API_KEY}`（key 在生效配置 opencode.json 中） |
| API 类型 | OpenAI 兼容 |

**可用模型：**
- `GLM-5.3-Flash` / `GLM-5.3-FlashX` / `GLM-5.3`
- `DeepSeek-V4.1-Flash`
- `Qwen3.8-Flash`
- `tierflow` / `tierflow_pro`

---

## 其他凭据

### DeepSeek Eyes（MCP 本地工具）
- VISION_BACKEND: `openrouter`
- OPENROUTER_API_KEY: `<your-openrouter-api-key>`
- VISION_MODEL: `dots-studio/dots-3-note-preview:free`

---

## 快速配置指南

在其他电脑上配置时，只需在 `opencode.json` 的 `provider` 字段中添加对应条目：

```json
{
  "provider": {
    "<provider-id>": {
      "api": "openai",
      "name": "显示名称",
      "options": {
        "apiKey": "你的API Key",
        "baseURL": "API地址"
      },
      "models": {
        "model-id": {
          "id": "model-id",
          "name": "显示名称"
        }
      }
    }
  }
}
```

切换模型：在 opencode 中输入 `/model` 然后选择 `provider-id/model-id`

**v2 CLI 注意（2.0.x）**：顶层 `-m/--model` 参数已移除；一次性指定模型用
`opencode run --model provider/model "..."`（khy-os 的 `opencodeInvocation.js`
已按此形状构造调用参数）。
