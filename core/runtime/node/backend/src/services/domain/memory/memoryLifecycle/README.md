# memoryLifecycle — 记忆生命周期与保留权重（D2）

纯叶子功能单元：定义记忆的六阶段生命周期、合法迁移、按类型保留权重与年龄到初始阶段的推导。
零 IO、确定性；`pruned` 表示退出活跃集但仍可恢复，不等于物理删除。

## 契约

- 阶段顺序固定为 `active → recent → archived → dream → compressed → pruned`。
- 每个阶段都保留回到 `active` 的路径，保证可恢复。
- 未知类型使用默认保留权重；非法年龄回退 `active`。
- 只提供判定与常量，不读写记忆文件。

## 消费者

- `src/services/memoryDreaming.js`

## 验证

```bash
cd core/runtime/node/backend
node node_modules/jest/bin/jest.js src/services/domain/memory/memoryLifecycle/index.test.js --runInBand
```
