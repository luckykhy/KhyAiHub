# Markdown editor routes

- **谁要**：需要读写 Markdown 编辑材料的后端调用方。
- **为什么**：把编辑路由从其它 API 路由中隔离，保持单一入口。
- **怎么验**：`node --test core/runtime/node/backend/src/routes/mdEditor/index.test.js`。
