# apiTest — 一键 API 连通性测试单元

只经既有 AI Gateway 的 `generate` / `verifyToolCalling` 发请求，不自建 HTTP 客户端、不读密钥、不拼上游 URL。

| 文件 | 职责 |
| --- | --- |
| `apiTestRunner.js` | 薄执行壳：text / stream / tool 三类测试，返回脱敏后的判定结果 |
| `apiTestStore.js` | 独立测试记录存储（`<projectDataHome>/api-tests/records.json`），原子写、脱敏、清理与汇总 |
| `apiTestSuspects.js` | 疑似测试会话建议器（纯函数：归一化精确匹配，只建议不自动处理） |

调用方：`apps/khyos-desktop/src/host/index.ts`（runner）与 `apps/khyos-desktop/src/main/apiTests.ts`（store / suspects）。

边界：测试记录与会话真源分离；清理只处理 `kind === 'api_test'` 且非 `important` 的记录，不会触碰普通聊天。
测试：同目录 `apiTestRunner.test.js`、`apiTestStore.test.js`、`apiTestSuspects.test.js`。
