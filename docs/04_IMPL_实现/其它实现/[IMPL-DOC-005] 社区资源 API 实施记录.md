# [IMPL-DOC-005] 社区资源 API 实施记录

> 状态：代码已实现并挂载，未做 live 验收（2026-12-02）。
> 范围：`/api/community` 的资源、成员、收藏与克隆能力；不包含前端页面、推荐流或公开市场运营。
> 相关契约：[DESIGN-API-002] 外部错误信封与版本弃用政策。

## 1. 实现入口

- 路由：`core/runtime/node/backend/src/routes/community.js`
- 挂载：`core/runtime/node/backend/server.js` 的 `app.use('/api/community', communityRoutes)`
- 模型：`core/runtime/substrate/platform/packages/shared/src/models/CommunityResource.js`
- 模型：`core/runtime/substrate/platform/packages/shared/src/models/CommunityMember.js`
- 模型：`core/runtime/substrate/platform/packages/shared/src/models/CommunityFavorite.js`
- 注册与关联：`core/runtime/substrate/platform/packages/shared/src/models/index.js`

## 2. 数据模型

| 表 | 关键字段 | 说明 |
| --- | --- | --- |
| `community_resources` | `app_id`、`owner_id`、`title`、`description`、`visibility`、`payload`、`tags` | 资源主体；`payload` 为 JSON，标签最多 20 个 |
| `community_members` | `resource_id`、`user_id`、`role` | 角色为 `owner` / `editor` / `viewer`；同资源同用户唯一 |
| `community_favorites` | `resource_id`、`user_id` | 收藏关系；同资源同用户唯一 |

`visibility` 为 `private` / `shared` / `public`。关联使用 `constraints: false`，隔离由路由中的成员与所有权判定保证。

## 3. 端点

| 方法 | 路径 | 认证 | 行为 |
| --- | --- | --- | --- |
| GET | `/resources` | 可选 | 按 `scope=public|mine|shared`、`appId`、`q` 查询；`limit` 1–100 |
| GET | `/resources/:id` | 可选 | 公开资源可读；私有/分享资源要求成员关系 |
| POST | `/resources` | 必需 | 创建资源，创建者自动成为 `owner` |
| PATCH | `/resources/:id` | 必需 | `owner` / `editor` 可改标题、描述、可见性、payload、标签 |
| DELETE | `/resources/:id` | 必需 | 仅 `owner` 可删除 |
| GET | `/resources/:id/members` | 必需 | 可查看资源的已登录用户可读成员列表 |
| POST | `/resources/:id/members` | 必需 | 仅 `owner` 可添加 `editor` / `viewer` |
| DELETE | `/resources/:id/members/:userId` | 必需 | 仅 `owner` 可移除成员，不能移除所有者 |
| POST | `/resources/:id/favorite` | 必需 | 可查看资源的已登录用户可收藏，幂等 |
| DELETE | `/resources/:id/favorite` | 必需 | 取消当前用户收藏，幂等 |
| POST | `/resources/:id/clone` | 必需 | 可查看资源的已登录用户可复制为私有资源，并成为副本所有者 |

## 4. 权限判据

- `public`：任何请求可查看。
- `private` / `shared`：只有资源成员可查看。
- 编辑：`owner` / `editor`。
- 删除与成员管理：仅 `owner`。
- 收藏与克隆：已登录且可查看资源。
- 创建资源默认 `private`；未知 `visibility` 回退为 `private`。

## 5. 错误与安全边界

- 路由使用 `apiResponse.success/fail` 返回统一信封。
- 当前使用的机器码包括 `UNAUTHORIZED`、`VALIDATION_ERROR`、`NOT_FOUND`、`PERMISSION_DENIED`、`INTERNAL`。
- 不在日志中打印 token；当前路由不接收 token 字段。
- `payload` 只校验为非数组对象，不限制字段、大小或内容；公开共享前必须由调用方完成业务级敏感信息检查。
- 列表与详情不返回成员隐私扩展字段；成员列表仅返回 `User.PUBLIC_ATTRIBUTES`。

## 6. 验证状态

- 已确认：路由与模型文件存在，`server.js` 已挂载，模型已注册并建立关联。
- 未确认：无社区资源专项测试；未执行数据库迁移、HTTP live smoke、前端联调或权限负向用例。
- 因此当前只能记为**实现级**，不得记为**已验收**或**已上线**。

## 7. 后续验收门槛

1. 为三张表补迁移与回滚验证。
2. 覆盖公开/私有/分享资源的读写、成员管理、收藏与克隆正反用例。
3. 验证未登录、非成员、viewer、editor、owner 五类权限矩阵。
4. 验证 payload 大小与敏感字段策略，并补限流。
5. 跑 HTTP live smoke，记录命令、响应与 traceId 后更新本文状态。
