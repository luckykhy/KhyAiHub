# [DESIGN-ARCH-244] Amoo 原生执行委托与任务完成裁决

> 状态：实施中；原生等待、模式分流、Dart 完成裁决与工件导入已实现，Flutter 接线与真机验收进行中（2026-12-03）。
> 上游：[DESIGN-ARCH-241] 统一 Amoo 提供商入口与原生自动化边界；[IMPL-DOC-003] Amoo AgentBus OpenAI 适配器实现。

## 1. 问题

普通 Amoo provider 对「帮我做一个贪吃蛇小游戏」只回复「我来做一个……做成一个网页文件交给你」，没有工具卡、没有文件产出，却显示完成。

根因：

1. `AmooAgentBusClient.chatStream()` 首次看到非空 assistant 文本就返回，把前置计划当终态。
2. Amoo 原生工具调用被适配成 ZCode `Write/Read/Edit/Bash`，再按请求 tools 过滤；Dart 实际注册 snake_case 工具，名称无交集，调用被静默丢弃。
3. Dart 把“无 tool_calls + 非空文本”直接判为 `done`；`amoo_artifacts` 又被传输层丢弃，没有交付物校验。

## 2. 架构

```text
Amoo destination
  → AmooNativeTurnRunner
  → AmooStreamClient(amoo_execution_mode=native_agent)
  → AmooOpenAiServer
  → AmooAgentBusClient 等待 history 静默 + 工具结果收敛
  → Amoo 原生工具执行 / artifacts
  → Dart 安全导入当前对话工作区 + size/SHA-256 校验
  → TaskCompletionGuard 业务裁决
```

不变量：

- native 模式不发送 Flutter tools schema，不进入 `activeEngine.execute`，避免原生/Flutter 双重执行。
- native 模式收到 `tool_calls` 视为协议违规，绝不执行。
- ZCode 模式保留现有 `AmooToolCallAdapter` 与 PascalCase 工具桥。
- AgentBus 静默不是协议终态；业务完成由 Dart 证据裁决。
- 已接受请求超时、断连、取消一律 `unknown`，不自动重发。
- 已知原生写成功但工件缺失时禁止盲目重写。

## 3. 原生 history 收敛

`AmooAgentBusClient`：

- 按 run 收集 assistant 文本、工具调用与工具结果；同一 call 先出现、结果后到达时合并更新。
- 工具状态归一为 pending / succeeded / failed / result_known_unverified；pending 阻塞返回。
- 语义指纹只包含文本、call id/状态/结果、错误与运行状态，排除 timestamp/streaming 噪声。
- 连续 3 次语义稳定且安静窗口达到 5 秒、无 delta、无 pending 工具后才返回。
- 明确 `errorMessage` 立即失败；idle timeout 抛 typed unknown。
- `ChatResult` 返回 runId、nativeTools、unresolved/failures/unverified 指标与 `completionBasis=history_quiescent_v1`。

## 4. 显式执行模式

请求字段 `amoo_execution_mode`：

- `native_agent`：普通 Amoo provider；不调用 adapter，`tool_calls` 固定为空，`finish_reason=stop`。
- `zcode_tool_bridge`：默认；保留外部 ZCode 工具桥。
- 非法值 400，不静默 fallback。

终态响应返回 `amoo_contract_version=2`、`amoo_run_id`、`amoo_tools`、`amoo_completion`、`amoo_artifacts`。`amoo_completion.terminal=false` 表示 AgentBus 未给出协议终态，当前只是历史静默。

## 5. 工件发布与导入

`AmooArtifactStore`：

- `publish` 接收 runId；native 模式只发布有明确成功结果的 write。
- artifact 增加 `run_id/source/absolute_path`，size 使用 UTF-8 字节数，保留 SHA-256。
- 保留现有 PC 同步目录与 manifest 兼容性。

`AmooArtifactImporter`：

- 只接受 artifact 根目录内的规范相对路径，拒绝 `..`、绝对路径、manifest、canonical/symlink escape。
- 复制到当前对话工作区，临时文件 + rename；复制后回读校验 size/SHA-256。
- 目标同 hash：幂等成功；目标异 hash：不覆盖，追加 `.amoo-<时间戳>`。
- 校验失败返回 conflict/unverified，不冒充交付。

## 6. 完成裁决

`TaskCompletionGuard` 输入用户原文、最终回复、动作/文件任务分类、工具证据、verified artifacts、unresolved/ambiguous、unknown 与回核状态。

- 纯聊天、解释、创作文本不要求工具或工件。
- 文件任务必须有 verified artifact 才能 `done`。
- 动作任务零证据且有界回核一次；仍无证据为 `incomplete/unknown`。
- 已知写成功但工件缺失不重试。
- unresolved、ambiguous、transport unknown 一律 `unknown`。
- 明确失败为 `failed`。

本阶段不新增 `TaskPhase.partial`；未确认完成统一映射 `TaskPhase.unknown` 并给出明确文案。
动态持续执行见 `[DESIGN-ARCH-241]` §11：执行层不设固定步数上限，只按完成信号与运行健康
停止；持续执行不降低工件、工具证据、unknown 或失败判据，也不能把未完成变成完成。

## 7. 安全边界

- 不自动安装 CA、不自动启动 VPN、不改 MITM 默认策略。
- 不重放歧义请求，不盲目覆盖用户文件。
- 不记录 token、prompt、write 内容或敏感命令全文。
- Amoo destination 排除 `amoo_ask`，避免自调用；微信 scoped 任务明确阻塞，不静默切换执行器。
- Apex/无障碍仍只保留为高级工具，不恢复第二个聊天入口。

## 8. 验证

- JVM：计划文本先于工具、pending 工具、结果回填、语义稳定/安静窗口、明确错误、timeout unknown。
- Dart：progress-only 回核、verified artifact 才 done、纯聊天豁免、工件缺失不重写、路径穿越拒绝、同 hash 幂等、异 hash conflict。
- 真机：原句贪吃蛇任务必须出现原生工具卡并产出可导入 HTML；path/size/SHA-256 匹配后才 done；无 Flutter 重复写入；纯聊天无回核；timeout/cancel 为 unknown；ZCode 旧模式兼容。
