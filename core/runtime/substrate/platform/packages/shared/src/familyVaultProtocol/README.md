# Family vault protocol

- **谁要**：backend、ai-backend 与其它家庭 vault 客户端。
- **为什么**：提供唯一的 envelope、wrap、sync 与明文校验协议，避免跨 workspace 反向依赖。
- **怎么验**：`node --test core/runtime/substrate/platform/packages/shared/src/familyVaultProtocol/index.test.js`。
