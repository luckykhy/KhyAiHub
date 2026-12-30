# memoryOpsNotice — 记忆操作可见告知（D2）

纯叶子功能单元：把「写入记忆 / 召回记忆」渲染成确定性、用户可见的告知文案。
零 IO、绝不抛；只负责表达，不改变记忆写入或召回决策。

## 契约

- 门控 `KHY_MEMORY_NOTICE` 默认开，仅 `0/false/off/no` 关闭。
- 写入告知区分落盘、本会话、已存在与原地替换，不谎报新写入。
- 召回告知只点名具名可核的记忆文件，并限制逐条展示数量。
- 召回过程态必须成对发送 `starting` / `done`，避免 spinner 永久停留。
- 所有畸形输入均 fail-soft 返回空值。

## 消费者

- `src/cli/aiChatCore.js`

## 验证

```bash
node --test core/runtime/node/backend/src/services/domain/memory/memoryOpsNotice/index.test.js
node --test core/runtime/node/backend/tests/services/memoryNoticeDelivery.test.js core/runtime/node/backend/tests/services/memoryRecallProcessWiring.test.js
```
