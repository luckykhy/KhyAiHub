# [OPS-MAN-210] StepX 独立 Web-App 接入指南

<!-- RULES-REGISTRY: DOCS-001 -->

> **状态**：在产（代码实现中，live 验收未完成）
> **适用范围**：StepX Studio 上独立部署的 Web App；不改变各 App 的独立仓库、独立数据与独立著作权属性。
> **上位真源**：[DESIGN-LAY-005] 仓库层级板块规范、[DESIGN-ARCH-071] 通道选择决策矩阵、[DESIGN-API-002] 外部错误信封与版本弃用政策。

## 1. 红线

1. 前端只能通过同源 `/api/*` 访问 Khy，不得 import `core/runtime/node/**`，不得直连 Khy 数据库。
2. AI 文本能力默认走 **9100 数据面**；9090 仅用于管理面，不作为本轮前端默认上游。
3. Token 只由部署代理/BFF 注入；浏览器 bundle、localStorage、日志、URL 均不得出现 Token。
4. 游客可完整预览和本地使用；手机号登录是可选增强，不得作为访问前置条件。
5. 未完成 live smoke 前，只能宣称“方案已确定/代码已实现”，不得宣称“已打通”。
6. 最终发布、提交、推送、外发、删除、安装与系统配置变更必须人工审批。

## 2. 应用清单

| App ID | 项目 | 类别 | 存储命名空间 |
| --- | --- | --- | --- |
| `khy.memory-cards` | 记忆卡片 | 学习 | `khy.memory-cards.*` |
| `khy.habit-forest` | 习惯森林 | 生活 | `khy.habit-forest.*` |
| `khy.copywriting-studio` | 文案灵感机 | 创意 | `khy.copywriting-studio.*` |
| `khy.inspiration-library` | 灵感库 | 个人知识管理 | `khy.inspiration-library.*` |
| `khy.meeting-notes` | 会议纪要助手 | 办公 | `khy.meeting-notes.*` |
| `khy.family-ledger` | 家庭账本 | 生活 | `khy.family-ledger.*` |
| `khy.focus-timer` | 专注番茄钟 | 效率 | `khy.focus-timer.*` |
| `khy.travel-checklist` | 旅行清单 | 生活 | `khy.travel-checklist.*` |
| `khy.reaction-arena` | 反应力竞技场 | 游戏 | `khy.reaction-arena.*` |
| `khy.ai-security-arena` | AI 安全靶场 | 授权竞赛训练 | `khy.ai-security-arena.*` |
| `ai_p_ae0b5994dd35332a` | 游戏平台 / 一生之城 | 游戏 | `khy.game-platform.*` |
| `ai_p_fd85a14e84da57b5` | Khyaihub 包装壳 | 网页/APK 包装 | `khy.khyaihub-shell.*` |

## 3. 统一网关契约

浏览器只请求同源路径：

- `GET /api/health`
- `GET /api/v1/models`
- `POST /api/v1/chat/completions`

部署代理转发到 Khy 9100，并注入 `Authorization: Bearer <managed token>`。前端不得硬编码 `9100`、`127.0.0.1` 或 Token。

`GatewayClient` 最小行为：

- SSE 追加 `choices[0].delta.content`；遇到 `[DONE]` 成功结束。
- `data: {"error":...}` 必须进入失败终态，不得显示为成功。
- 用户取消返回 `cancelled`；网络中断返回 `failed`。
- 每收到 chunk 重置 idle timer；POST 不自动重试，GET 最多重试一次。
- 模型名从 `/api/v1/models` 获取，不硬编码供应商模型名。

## 4. 同源代理模板

Vite 开发代理从进程环境读取 `KHY_PROXY_ORIGIN` 与 `KHY_PROXY_AUTH_TOKEN`，将 `/api` 重写到 9100 根路径。Nginx 模板使用部署 Secret 渲染 Token，并关闭 `proxy_buffering` 以支持 SSE。

模板不得提交真实 Token；生产环境优先使用独立 managed token，便于单 App 撤销。

## 5. Khyaihub 登录与游客模式

- 所有 App 统一使用 Khyaihub SSO，不使用 StepX 手机号作为业务账号。
- 授权入口：`GET {KHY_API_BASE}/sso/authorize?app={applicationId}&return={returnUrl}&state={state}`。
- 票据核销：`POST {KHY_API_BASE}/api/auth/sso/redeem`，必须由 BFF/服务端完成；浏览器不得自行信任 URL 中的 ticket。
- 消费者白名单登记在 `KHYOS_SSO_CONSUMERS`；回跳 origin 必须精确匹配，禁止通配符。
- 游客可完整预览公开内容与本地功能；登录用于私有空间、分享、协作和同步。
- 业务 token 不得写入 localStorage；优先使用 HttpOnly 会话或平台宿主会话。
- 个人不得运营应用市场；灵感接力已改造为个人工具“灵感库”，旧市场数据仅存档、不展示、不分发。

## 6. 社区、私有与分享权限

社区资源统一走 `3000` 主后端的 `/api/community/*`，与 `9100` AI 数据面分离。

- `POST /api/community/resources`：创建资源，默认 `private`。
- `GET /api/community/resources?scope=public|mine|shared&appId=`：发现、我的、协作空间。
- `GET /api/community/resources/:id`：读取；`public` 可游客读取，其余按成员权限。
- `PATCH /api/community/resources/:id`：编辑；仅 `owner/editor`。
- `DELETE /api/community/resources/:id`：删除；仅 `owner`。
- `POST /api/community/resources/:id/members`：添加 `editor/viewer`；仅 `owner`。
- `DELETE /api/community/resources/:id/members/:userId`：移除成员；仅 `owner`。
- `POST /api/community/resources/:id/favorite`：收藏。
- `POST /api/community/resources/:id/clone`：复制为当前用户私有资源。

权限必须在服务端校验；前端隐藏按钮不等于权限控制。资源可见性为 `private/shared/public` 三档，角色为 `owner/editor/viewer`。

## 7. 游戏与美学门槛

- 游戏类项目使用 Godot 4 Web 导出作为核心玩法载体，Three.js 用于网页 3D 场景、特效与 HUD 增强。
- StepX 不支持 Godot Web 导出时，必须保留完整 Godot 工程与导出脚本，并提供如实标注的 Three.js 可玩降级版。
- 手机触控与桌面键鼠均需验证，覆盖横竖屏、安全区、暂停恢复、音效与性能档位。
- 美学评价至少包含：配色、信息层级、动效、可读性、移动端溢出、桌面布局与可玩性。

## 8. 验收

### 7.1 网关 live smoke

```text
GET <app-host>/api/health
GET <app-host>/api/v1/models
POST <app-host>/api/v1/chat/completions  (stream=true)
```

通过标准：健康检查 200、模型列表非空、文本 chunk 正常、 `[DONE]` 收尾、无 SSE error、取消与断网终态正确。

### 7.2 每个 App 最小测试集

配置解析、模型解包、SSE chunk、SSE error、`[DONE]`、断网、abort、idle timeout 重置、Token 不进 bundle、无硬编码端点、游客模式、登录降级。

### 7.3 文档门禁

```text
npm run docs:build
npm run docs:verify
npm run docs:lint
npm run check:layout
```

## 9. 版本历史

| 版本 | 日期 | 变更 |
| --- | --- | --- |
| 1.0.0 | 2026-12-02 | 初始版本：登记 10 个 StepX 独立 Web-App 的 9100 同源网关、游客优先登录、游戏引擎与美学验收契约 |
