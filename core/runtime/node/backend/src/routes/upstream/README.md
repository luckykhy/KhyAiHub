# Upstream routes

- **谁要**：主服务与管理服务中的 `/api/upstream` 路由。
- **为什么**：提供统一的上游配置 API 入口。
- **怎么验**：`node --test core/runtime/node/backend/src/routes/upstream/index.test.js`。
