# Backend routes

HTTP 路由单元由 `core/runtime/node/backend/server.js` 统一挂载。路由负责参数校验、鉴权接线与响应映射，业务副作用下沉到服务层。

社区资源路由契约见 `community.test.js`；各子目录的专属契约与生命周期记录留在对应子目录。
