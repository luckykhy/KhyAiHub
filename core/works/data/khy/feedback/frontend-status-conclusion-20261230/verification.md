# 前端状态/结论展示区分度修复验证

## 复现（repro-before.txt）
- `delivery_verdict`: fail/warn 无 blockedBy 时共用「目标达成的证据不充分」；pass 与 verdict 缺失同返 null。
- `describeToolEvent`: `tool_result` 缺 success 与 `tool_use`、成功结果同返 `type:'status'`。
- `mapEventToOrbState`: stream error→idle，ws error→null（不带入终止态）。
- `AIChat.vue`: 4 处用户停止日志用 `done`（绿色「完成」）；`thinkingTagType`/`thinkingTypeText` 把 status/thinking/unknown 全染成黄色「状态」。

## 修复
- `aiChatEventUtils.js`: delivery_verdict 三档各给结论（pass→「交付已达成」、warn 缺细节→「存在待人工确认项」、fail 缺细节→「目标达成的证据不充分」），缺失 verdict 仍返 null；未知 tool_result 返 `type:'unknown'`；ws error 归 idle。
- `AIChat.vue`: 新增 `cancelled` 档（warning「已停止」）替换 4 处停止日志的 `done`；`thinkingTagType`/`thinkingTypeText` 区分 error/done/cancelled/control/unknown/thinking/heartbeat/status；工具详情标签对 unknown 显示「未返回结果」。
- 契约测试补齐：`aiChatEventUtils.toolEvents.test.js`（delivery_verdict 三档、ws error、unknown 结果类型）、`chatStopState.wiring.test.js`（停止不写成 done + 标签分档）。

## 验证
- Node 直接跑纯 ESM 工具与源码接线断言：全绿（repro-after.txt）。
- `node --check` 三个改动 JS 文件通过。
- `check-agent-rules.js --changed` / `check-repo-layout.js` 对本次改动文件 0 命中；仓库既有 3 条 agent-rules error 与布局基线反弹来自工作区另一批未提交改动。
- 限制：本机 vitest 指向的 pnpm store 未安装，无法执行 vitest 套件；已用 Node 等价断言覆盖本次新增/修改的全部用例。
