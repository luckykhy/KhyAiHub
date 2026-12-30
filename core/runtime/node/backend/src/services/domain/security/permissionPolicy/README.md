# Permission policy

- **谁要**：工具执行与配置管理需要统一权限判决的调用方。
- **为什么**：把权限配置、匹配器和 JSON 投影收在一个可测试单元。
- **怎么验**：`node --test core/runtime/node/backend/src/services/domain/security/permissionPolicy/*.test.js`。
