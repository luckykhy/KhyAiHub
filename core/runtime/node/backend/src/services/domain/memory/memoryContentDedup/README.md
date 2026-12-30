# memoryContentDedup — 记忆写入内容查重（D2）

纯叶子功能单元：在写入新记忆前，对候选正文与既有记忆做归一化精确等价比较。
零 IO、确定性、绝不抛；记忆枚举与读取由调用方负责。

## 契约

- 门控 `KHY_MEMORY_CONTENT_DEDUP` 默认开，仅 `0/false/off/no` 关闭。
- 只认归一化后完全相等的正文，不做模糊合并。
- 空正文、畸形入参、门控关闭均返回 `null`，不介入写入。
- 跳过与候选自身 `filename` 相同的记录。

## 消费者

- `src/services/domain/memory/memoryEngine/index.js`

## 验证

```bash
node --test core/runtime/node/backend/src/services/domain/memory/memoryContentDedup/index.test.js
```
