# memoryStaleness — 记忆新鲜度判定（D2）

纯叶子功能单元：判断一条记忆是否超过保留视界，并生成非侵入的过期标注。
零 IO、零时钟，`updatedMs` 与 `nowMs` 都由调用方注入。

## 契约

- 门控 `KHY_MEMORY_STALENESS` 默认开，仅 `0/false/off/no` 关闭。
- 每类记忆的默认视界与 `memoryEngine/distiller` 的同名 env 旋钮保持一致。
- 缺失或非法时间戳保守判为不过期；未来时间戳视为刚更新。
- 只返回判定与文案，不读写记忆文件、不调用模型。

## 消费者

- `src/memdir/memdir.js`
- `src/services/domain/memory/memoryEngine/index.js`
- `src/services/domain/memory/memoryEngine/scoring.js`

## 验证

```bash
node --test core/runtime/node/backend/src/services/domain/memory/memoryStaleness/index.test.js
```
