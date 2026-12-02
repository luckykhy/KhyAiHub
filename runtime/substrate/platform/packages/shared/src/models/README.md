# Shared models

`@khy/shared` 的 Sequelize 模型单元。模型只声明表结构、索引与关联，不直接执行请求鉴权或业务编排。

社区资源、成员与收藏模型的表映射契约由同目录 `Community*.test.js` 钉住；家族模型单元保留在 `family/` 子目录。
