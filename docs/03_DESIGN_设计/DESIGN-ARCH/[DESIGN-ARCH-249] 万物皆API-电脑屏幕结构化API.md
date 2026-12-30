# [DESIGN-ARCH-249] 万物皆 API —— 电脑屏幕结构化 API

> 真源：本文件。规则落点：`RUNTIME-001`（端点动态来源）、`RUNTIME-002`（状态透明）、
> `RUNTIME-010`（只读角色不带写通道）。登记：`FEATURE-OWNERSHIP.json`（domain:
> `desktop-screen-api`）。

## 1. 目标与判据

「万物皆 API，包括电脑屏幕」：**能不识图就准确获得的屏幕消息，一律走 API 结构化获取，
绝不以截图+视觉作为唯一通道。**

三条验收判据（可机验）：

1. `GET /api/desktop-screen/layout` 返回结构化 regions（label/role/bounds/clickable），
   全程无截图字节、无 OCR、无模型调用——纯无障碍树投影。
2. `GET /api/desktop-screen/icons`（Windows 桌面图标清单）与
   `GET /api/desktop-screen/windows`（顶层窗口枚举）同口径可用。
3. 门控默认态（`KHY_DESKTOP_CONTROL` 未设）与工具层一致：诚实拒绝并给出启用指引，
   **绝不**在门未开时静默返回屏幕内容。

## 2. 现状盘点（2026-12-29 实测）

| 面 | 手机 | 电脑 |
|---|---|---|
| 结构化感知（不识图） | ✅ ScreenPerceptionService.computeRegions | ✅ uiInspector（elements/marks，Windows UIA） |
| 页面分布聚合 | ✅ derivePageRegions（纯函数） | ❌ **缺**：只有元素清单，无 regions 投影 |
| 桌面图标枚举 | — | ✅ desktopIcons（SysListView32）但**仅工具层** |
| REST API 面 | ✅ HttpBridge /call（observe/act/cancel/layout） | ❌ **缺**：DesktopControlTool 仅模型工具层 |
| 后台元素动作 | — | ✅ backgroundActuator（UIA Invoke/Value） |

结论：感知内核已齐，缺口在**聚合层与 API 面**——电脑屏幕消息拿得到，但只能经模型
工具拿到；「万物皆 API」要求任何消费者（脚本、CI、外部程序）都能以 HTTP 结构化拿到。

## 3. 方案（镜像手机端范式）

### 3.1 聚合层：`desktopLayoutRegions.js`（纯函数，零 IO）

输入 `inspect()` 的 elements（canonical 形状：id/role/label/bounds/center/clickable），
输出与手机端 `derivePageRegions` 同构的 regions：

```
{ regions: [{id, label, role, bounds:{x,y,w,h}, clickable, elementIds, clickableIds}],
  regionsAvailable, source: 'accessibility'|'screen_grid', summary }
```

- 可见性过滤：跳过不可见/密码字段（同手机端口径）；
- 重叠合并：面积降序、>50% 重叠并入既有区域（复用手机端 `_overlapRatio` 语义）；
- 兜底：无任何元素时退化为屏幕九宫格（source:'screen_grid'），诚实标注；
- **绝不伪造**：没有包围盒的元素不入 regions。

### 3.2 API 面：`routes/desktopScreen.js`（只读四端点）

| 端点 | 语义 | 安全类别 |
|---|---|---|
| `GET /api/desktop-screen/layout` | 页面分布 regions（聚合层） | capture（受 safetyGate） |
| `GET /api/desktop-screen/inspect` | 原始元素清单（clickableOnly 可选） | capture |
| `GET /api/desktop-screen/icons` | 桌面图标清单（desktop:true 感知） | capture |
| `GET /api/desktop-screen/windows` | 顶层窗口枚举 | capture（low） |

### 3.3 安全边界（不可放宽）

1. **只读**：本路由不暴露任何 actuate 端点——鼠标/键盘/填表仍只走模型工具层的
   safetyGate + 审批管线。HTTP 面给写通道等于把 critical 风险开给任意脚本（RUNTIME-010）。
2. 会话经 `DesktopController` 统一过 safetyGate（inspect/capture 类），门未开时返回
   403 + 启用指引（动作+目标+进度口径，RUNTIME-002）。
3. 端点路径与端口全部来自挂载常量，无硬编码 host:port（RUNTIME-001）。

## 4. 实现批次

- B1：`desktopLayoutRegions.js` 纯函数 + 单测（含九宫格兜底/重叠合并/密码过滤）。
- B2：`routes/desktopScreen.js` 四端点 + server.js 挂载（authMiddleware）。
- B3：FEATURE-OWNERSHIP 登记（domain: desktop-screen-api）+ 文档孪生。

## 5. 原生 API 优先总则（2026-12-29 用户原则）

> **跨应用的项目本来就有 API，就直接使用原生 API；屏幕 API 只是其中一种，只在没有
> 原生 API 之上面才用。**

屏幕 API（截图+识图、无障碍树投影）是**最后手段**，不是默认通道。仓内既有原生 API 面：

| 目标域 | 原生 API（首选） | 屏幕 API 兜底？ |
|---|---|---|
| 网页 | CDP/Playwright（ariaSnapshot 带 ref 无障碍树） | 否 |
| 代码智能 | LSP（诊断/定义/引用） | 否 |
| 第三方应用 | MCP / 应用自有 REST/CLI | 否 |
| 文件系统 | Files API（read/write/edit/glob/grep） | 否 |
| 版本控制 | git plumbing 直调 | 否 |
| 数据库 | 参数化 SQL | 否 |
| 宿主机桌面 UI | UIA/AT-SPI/AX 无障碍树（结构化） | 是（仅无后端/自绘界面） |
| 手机 UI | Android 无障碍 + Bridge（layout regions） | 是（仅树为空） |

**发现面**：`GET /api/native-apis`（全表）+ `GET /api/native-apis/:domain`（单域），
真源 `services/nativeApiRegistry.js`（纯数据 + 纯函数）。消费者（人或 AI）在动手前先查
「这个域该走哪条原生 API」，避免拿截图去回答本可用结构化 API 回答的问题。

## 6. 一切可获取信息 API 化（2026-12-29 用户总纲）

> **khyaihub 能获取到的信息全部 API 化——文档、应用里按钮和文本的位置、时间……一切。**

六源盘点与落点：

| 信息源 | API | 状态 |
|---|---|---|
| 屏幕元素与位置（按钮/文本/包围盒） | `GET /api/desktop-screen/{layout,inspect,icons,windows}` | 本文件 §3 |
| 原生 API 路由（该域走哪条原生 API） | `GET /api/native-apis[/:domain]` | 本文件 §6 |
| 时间 | `GET /api/information/time`（ISO/epoch/时区/locale/uptime） | 本批 |
| 文档 | `GET /api/information/document?path=`（标题/标题层级/字数/字节/mtime，?content=true 取正文，≤2MB 有界） | 本批 |
| 记忆 | `GET /api/information/memory?query=&type=&limit=`（索引或关键词检索，复用 read_memory 单一真源） | 本批 |
| 会话 | `GET /api/khy-sessions[/:id]` | 既有 |

三条铁律：
1. **读为主、操作有界**——信息 API 以读为主；操作面（§8）仅限文件/记忆级低危增删改查，
   actuate 物理操控不进 HTTP 写通道（RUNTIME-010）。
2. **诚实失败**——路径不存在 404、缺参 400、超限 413，绝不猜、绝不伪造（同 §3.1 铁律）。
3. **有界读取**——文档 ≤2MB、记忆 limit ≤50、屏幕 regions ≤24；大对象分段取。

## 8. 操作 API（增删改查，2026-12-29 用户追加）

> **API 除了读，还要有操作 API——增删改查。**

`/api/information` 补齐操作面（文件/记忆级低危，写走 tmp+rename 原子落盘）：

| 方法+路径 | 语义 | 诚实失败 |
|---|---|---|
| `POST /document` | 创建/覆盖文档（body: path+content） | 缺 path 400 / 超限 413 / 写失败 500 |
| `PUT /document` | 更新既有文档 | 文件不存在 404 / 非文件 400 / 超限 413 |
| `DELETE /document?path=&confirm=true` | 删除（**confirm 门**：不带 confirm=true 一律 400） | 不存在 404 / 非文件 400 |
| `POST /memory` | 写入长期记忆（body: type+name+content+append） | 门面失败 400 / 抛错 500 |

`memoryBridge.js` 补 `writeMemoryFacade` 与 `readMemoryFacade` 对称（复用 write_memory 工具实现，单一真源不搬家）。

**边界（不动）**：actuate（鼠标/键盘/填表/窗口操控）**仍不开 HTTP 写通道**——critical 级物理操控仍只走模型工具层 safetyGate + 审批管线；HTTP 操作面限于文件与记忆这类低危数据操作。

## 10. 跨应用交互编排（2026-12-29 用户追加）

> **优化 khyaihub 连跨多个应用的交互：一次请求跨多域执行。**

`POST /api/cross-app/batch`：`steps:[{domain, action, params}]`，按 `nativeApiRegistry` 域路由到各域执行器（`services/crossAppRunner.js`）：

| 域 | 已接线 action | 落点 |
|---|---|---|
| filesystem | read / write / delete | fs 直调，tmp+rename 原子写 |
| memory | read / write / delete | memoryBridge 门面（read/write/delete 对称） |
| os-desktop-ui | inspect / listWindows / desktopIcons / click / type / clickElement | DesktopController 过 safetyGate |

未接线域（web-page / code-intelligence / …）**诚实回报「执行器未接线」并列出已接线域**，绝不伪造执行。stopOnError 可选；每步结果独立返回（ok/domain/action/result|error）。

## 11. 不做清单

- 不做 HTTP actuate 以外的物理操控写通道（actuate 端点已按用户要求开放，仍过 safetyGate）：理由见 §3.3-1 与 §8 边界。
- 不做跨进程截屏代理：截图仍走工具层（vision 属识图通道，不在本 API 判据内）。
- 不引入第三方屏幕解析库：复用既有 UIA/AT-SPI/AX 后端。

## 12. 成功状态与异常状态契约（2026-12-29 用户要求）

> **万物 api 要有成功状态和异常状态；异常状态怎么办？**

真源 `services/apiEnvelope.js`（纯函数+纯数据）。所有端点同一信封骨架：

```
成功 { success:true,  code:'OK',     message, data }
异常 { success:false, code:'<CODE>', message, hint, status }
```

**异常处置 = 按 code 分支 + 按 hint 自愈**（规则 2.2 错误消息具体化：什么问题+怎么解决）：

| code | status | 何时 | hint（修复指引） |
|---|---|---|---|
| `INVALID_ARG` | 400 | 参数缺失/非法（含删除不带 confirm） | 按接口文档补齐/修正字段后重试 |
| `NOT_FOUND` | 404 | 目标不存在（文件/记忆/域） | 先确认目标真实存在（GET 查询），再执行写操作 |
| `GATE_DENIED` | 403 | safetyGate 拒绝（门未开/熔断） | 设置 KHY_DESKTOP_CONTROL=on\|ask 后重试 |
| `TOO_LARGE` | 413 | 载荷超限（文档 >2MB、batch >50 步） | 分片提交，或改用文件工具分段读写 |
| `UPSTREAM_ERROR` | 502 | 上游/执行器失败（后端不可用、写盘失败） | 稍后重试；持续失败时检查执行器依赖 |
| `INTERNAL_ERROR` | 500 | 内部错误（未预期异常） | 重试一次；仍失败则把 code+message 反馈给维护者 |

三条纪律：未知码归一为 `INTERNAL_ERROR`（不泄漏调用方拼错的码）；message 必含上下文（路径/op/步数）；hint 必给可执行的自愈动作，不空洞。

## 13. 自然语言 → API 翻译手册（2026-12-29 用户要求）

> **让直接在手机上允许的智能体知道怎么将用户的自然语言翻译为要调用的 api。**

真源 `services/nlApiPlaybook.js`（纯数据+纯函数）。手册本身也是 API（万物皆 API）：

| 路由 | 语义 |
|---|---|
| `GET /api/playbook/nl-to-api` | 拉全表（8 意图：screen-read/screen-act/file-read/file-write/memory/time/cross-app/native-api-route） |
| `GET /api/playbook/nl-to-api/:intent` | 按自然语言子串匹配意图；未命中 NOT_FOUND+已知意图清单 |

每条意图含 `keywords[]`（命中任一即路由）+ `calls[]`（该调哪个端点、带什么参数、期望什么响应）。
手机智能体工作流：用户 NL → 查手册匹配意图 → 按 calls[].api 派发 → 按 §12 信封处理响应。

**与 screenPlanner 的边界**：screenPlanner 是模型驱动的手机屏幕动作规划器（tap/type/scroll）；本手册是**确定性、机器可读**的万物 API 路由表——手机智能体不需要再问模型「这个意图调什么 API」，手册直接给答案。
