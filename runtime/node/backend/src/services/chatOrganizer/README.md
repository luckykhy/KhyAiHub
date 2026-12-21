# chatOrganizer — 本地智能整理规则单元

历史会话的**零 AI**整理规则。全部纯本地计算：不调用模型、不发送聊天内容、不消耗 Token。

| 文件 | 职责 |
| --- | --- |
| `testPhrases.js` | 测试用语词典与归一化匹配（整句强命中 / 短句弱命中） |
| `contentFingerprint.js` | 文本标准化、SHA-256 指纹、SimHash、Jaccard |
| `classifySession.js` | 特征提取、加权评分、六类分类与推荐动作 |
| `scanSessions.js` | 分页扫描编排、重复分组、连续创建检测、可取消 |
| `organizerPolicy.js` | 服务端保护策略（收藏/置顶/重要/删除闸门） |
| `organizerStore.js` | 撤销日志、指纹缓存、上次扫描（项目数据家 `organizer/`） |

调用方：`apps/khyos-desktop/src/main/chatOrganizer.ts`（IPC 与后台扫描作业）。
跨栈测试：`apps/khyos-desktop/tests/chatOrganizer.test.cjs`。

边界：本单元只产出**建议**；归档 / 标记 / 删除由调用方在用户确认后执行，且永久删除仅允许已归档或已标记 API 测试的会话。
