# [IMPL-DOC-009] Amoo 原生执行委托与任务完成裁决实施记录

> 状态：实施中；原生/JVM 与 Dart 核心测试通过，Flutter 接线与真机验收进行中（2026-12-03）。
> 设计：[DESIGN-ARCH-244] Amoo 原生执行委托与任务完成裁决。
> 关联：[IMPL-DOC-003] Amoo AgentBus OpenAI 适配器实现；[IMPL-DOC-008] Amoo 统一提供商入口实施记录。

## 1. 已实施

### 1.1 原生 history 收敛

- `AmooAgentBusClient.chatStream()` 不再首见文本即返回。
- 新增语义指纹、3 次稳定快照、5 秒安静窗口、pending 工具阻塞。
- 支持 assistant 内工具结果与 `role=tool` 结果回填。
- 新增 typed `AmooChatTimeoutException`，accepted 后超时不重发。
- `ChatResult` 增加 runId、unresolved/failures/unverified 与 completionBasis。

### 1.2 显式 native_agent 模式

- `AmooOpenAiServer` 接受 `amoo_execution_mode=native_agent|zcode_tool_bridge`，非法值 400。
- native 模式不调用 `AmooToolCallAdapter`，`tool_calls` 固定为空。
- SSE/JSON 终态返回 contract v2、runId、tools、completion、artifacts。
- timeout/歧义错误映射 `amoo_outcome_unknown`。

### 1.3 工件与完成裁决

- `AmooArtifactStore.publish` 增加 runId/nativeAgent；native 只发布成功 write。
- artifact 增加 run_id/source/absolute_path。
- 新增 `AmooArtifactImporter`：路径 containment、工作区导入、size/SHA-256 回读、同 hash 幂等、异 hash conflict。
- 新增 `TaskCompletionGuard`：progress-only 检测、文件任务工件门、动作任务证据门、一次有界回核、unknown/failed 裁决。
- 新增 `AmooNativeTurnRunner`：native 请求编排、文本流式投影、工件导入、回核与结果封装。

### 1.4 收尾补齐（2026-12-03）

- `chat_screen_new` 在 native 一轮结束后按 `result.tools` 生成 `ToolCardData`，[DESIGN-ARCH-244] §8 要求的「原生工具卡」自此可见；`completion` 报 `tool_failures` 或 `unverified_tool_calls` > 0 时整组判失败卡。
- 回退路径 `_sendWithAgentLoop` 对 Amoo destination 过一遍 `decideTaskCompletion`，无证据不再直接 `done`。
- 工件根目录改为原生侧单一来源：`MainActivity` 新增 `amooArtifactRoot` 通道方法返回 `AmooArtifactStore.DIR`，Dart 不再重复写一遍该路径；取不到根目录即不接管该轮。

## 2. 已验证

- `AmooAgentBusClientTest`：9/9；`AmooArtifactStoreTest`：2/2；`AmooToolCallAdapterTest`：14/14；合计 25/25，BUILD SUCCESSFUL。
- Flutter 核心 3 套件曾 13/13 passed；最终集成复跑被 WDAC 阻断，记 blocked。
- 纯 Dart 运行时断言：completion/importer PASS。
- Dart analyze：集成文件 0 error / 0 warning；1 条既存 Material deprecation info。

## 3. 待完成

- Flutter `chat_screen_new` native runner 接线与 `AmooStreamClient` 元数据保留已接入。
- 已生成并发布签名：`app-debug-amoo-native-execution-v3-signed.apk`，220931712 bytes，SHA-256 `b191bfe767a001aa2d5c54e42bad36bd7919b7a531df9ad14f75fff12fcb49d8`。
- v2 真机已确认原生 `write/exec/exec` 执行、artifact 1/1 verified、verdict done；成功收尾因 `ExecutionStep.metadata` 默认不可变 map 抛 UnsupportedError。已改为可变副本并新增回归测试。
- v3 安装成功并复测：UnsupportedError 已消失；原生 `write/read/read/exec/exec` 执行，但 artifact 0/0、verdict incomplete。已增加 write status 成功回退与安全诊断日志。
- v4 增加 artifact status 回退与安全诊断，已在共享工作树构建并签名（`app-debug-amoo-native-execution-v4-signed.apk`，221230720 bytes，SHA-256 `015c6e7d84fcc00a5c07453eb469b213274be75cdab4b2afc7649b76705a142b`）。协作会话记录显示已安装并拉起，但会话在取回结果前中断，v4 真机结果与 artifact 0/0 仍未闭合。

## 4. 证据

`core/works/evidence/amoo-native-execution-20261203/`（验收完成后补全）。
