# [IMPL-DOC-006] OAuth2 授权服务器最小实现记录

> 状态：代码已实现并挂载；授权码 + PKCE + scope 裁剪 + revoke + StepX 手机号绑定的本地自动化测试通过。浏览器授权页脚本已可解析并完成模拟授权回跳；授权码并发重放已验证只能成功一次。公网部署、真实浏览器、真机与四端联调仍未验收（2026-12-04）。
> 范围：Khyaihub 作为**单客户端、自家壳适配**的 OAuth2 授权服务器子集，不是通用企业级授权服务器。
> 设计：[DESIGN-ARCH-192] 四端统一 OAuth2 登录与统一路由管理平面；本文只记录当前实现，不代表该设计已全部完成。

## 1. 实现入口

- 路由：`core/runtime/node/backend/src/routes/oauth.js`
- 挂载：`core/runtime/node/backend/server.js` 的 `/api/oauth`
- 元数据：`/.well-known/oauth-authorization-server`
- 授权码模型：`core/runtime/substrate/platform/packages/shared/src/models/OAuthAuthorizationCode.js`
- 模型注册：共享模型 `index.js`；backend vendored shared 同步登记
- 会话签发：复用 `authSessionService.issueSessionForUser()` 与 `refreshSession()`
- 代理：Vite 与 Nginx 已增加 `/.well-known/oauth-authorization-server`、`/api/oauth`、`/api/community`、`/api/auth`、`/api/users` 到 backend:3000 的精确转发

## 2. 已实现端点

| 方法 | 路径 | 认证 | 行为 |
| --- | --- | --- | --- |
| GET | `/.well-known/oauth-authorization-server` | 公开 | 返回 issuer、授权/令牌/userinfo 端点与支持能力 |
| GET | `/api/oauth/authorize` | 公开页面 | 校验客户端、回跳地址、`response_type=code`、PKCE S256，渲染确认页 |
| POST | `/api/oauth/authorize/complete` | Bearer | 为当前用户签发 60 秒一次性授权码，返回带 `code/state` 的回跳地址 |
| POST | `/api/oauth/token` | 公开 | 支持 `authorization_code` 与 `refresh_token` 两种 grant；授权码以条件更新原子消费 |
| GET | `/api/oauth/userinfo` | Bearer | 强制 `openid`，按 `profile` / `email` scope 裁剪 claims |
| POST | `/api/oauth/revoke` | 公开 | 使 refresh token 与关联 access session 同时失效 |
| POST | `/api/oauth/stepx/bind` | Bearer | 校验 StepX BFF 的 HMAC assertion，绑定手机号（5 分钟有效、nonce 防重放） |
| GET | `/api/oauth/stepx/status` | Bearer | 返回绑定状态与脱敏手机号 |

## 3. 授权码契约

- 客户端 ID 来自 `KHY_OAUTH_CLIENT_ID`，默认 `khyaihub-shell`。
- 回跳地址来源白名单来自 `KHY_OAUTH_SHELL_ORIGINS`，路径必须精确匹配 `KHY_OAUTH_SHELL_REDIRECT_PATH`（默认 `/auth/callback`）。
- PKCE 只接受 S256；challenge 长度为 43–128 的 base64url 字符。
- 原始授权码只存 SHA-256 哈希；有效期 60 秒。
- 授权码兑换先校验客户端、回跳地址、PKCE verifier 与有效期，再以 `UPDATE ... WHERE id = ? AND used_at IS NULL` 原子消费；影响行数不为 1 即拒绝。并发重放不能重复签发会话。
- `state` 由调用方传入并原样回传；当前服务端不建立待授权请求记录，也不校验 state 与浏览器会话的绑定关系。

## 4. 令牌与用户信息

- `authorization_code` 兑换成功时复用既有会话服务签发 access/refresh token。
- `refresh_token` 复用既有轮换逻辑，不新建第二套令牌存储。
- `/userinfo` 使用既有 `authMiddleware`，从当前用户对象返回最小公开字段。
- 当前不签发 `id_token`，不提供 JWKS；已实现 `openid` / `profile` / `email` 三种 scope 的持久化与 userinfo 裁剪。

## 5. 明确未实现

以下能力属于 [DESIGN-ARCH-192] 目标态，但当前代码不存在，不得据本文宣称已完成：

- 设备码 grant、`/activate`、`/device_verify`。
- `khy_as` / `khy_ap` / `khy_rt` cookie 会话。
- `profile.read`、`management.*` 等当前三种 scope 之外的授权模型。
- MCR `/api/manage` 适配器与新增管理资源。
- 网页、桌面、手机、终端四端接入。
- `KHY_OAUTH_AS` 门控与完整能力发现。

## 6. 验证状态

- 已确认：路由、模型、共享模型注册与 `server.js` 挂载存在。
- 已通过：`node --check`；路由测试覆盖授权码、PKCE、state 回传、access token、scope 裁剪、revoke、StepX HMAC 绑定与脱敏状态。
- 已通过：2026-12-04 `npx jest tests/routes/oauth.test.js --runInBand`，11/11；包含三路并发授权码重放（1 成功 / 2 拒绝）。
- 已通过：浏览器授权页脚本以 `vm.Script` 解析；模拟执行覆盖正常回跳、未登录跳转登录页、错误页无可执行脚本，并验证 `</script>&` 等输入不会突破 JSON 字面量。
- 未确认：未执行真实浏览器、生产数据库迁移、公网 live smoke、四端联调与反向代理元数据验收。
- 因此当前记为**HTTP 实现 + 本地自动化验证通过，浏览器模拟闭环通过**，不得记为“四端统一登录已完成”或“已上线”。

## 7. 已知风险与验收门槛

1. **state 未绑定服务端会话**：当前只原样回传，不能防止授权码注入或跨标签页混淆；客户端必须校验 state，服务端待授权请求记录尚未实现。
2. **localStorage token**：授权确认页读取既有 localStorage access token，不等同于 HttpOnly cookie 会话；XSS 风险与 token 生命周期需独立治理。
3. **过期码回收**：过期授权码没有清理任务，需补 TTL 回收与备份策略。
4. **issuer 信任 Host**：issuer 由请求 Host 生成；反向代理与 `trust proxy` 配置必须验证，避免元数据被伪造 Host 污染。
5. **单客户端子集**：回跳白名单是静态 env 配置，只注册一个客户端 `khyaihub-shell`，其他项目通过包装壳 Broker 接入；不宣称通用企业级授权服务器。
6. **StepX 部署未验收**：绑定依赖 BFF 使用 `KHY_STEPX_BIND_SECRET` 生成 assertion；官方短信 SDK 的部署接线仍需 live 验收。
7. **四端与公网未验收**：真实浏览器、手机/桌面/终端四端、公网 HTTPS、代理元数据与生产迁移仍未完成。
8. 后续验收必须覆盖：真实浏览器授权、过期/重放授权码、redirect/client 不匹配、refresh 轮换、StepX 绑定正反用例、公开元数据经代理可达。
