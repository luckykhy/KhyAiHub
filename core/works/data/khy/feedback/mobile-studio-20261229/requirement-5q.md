# 需求五问 — 手机端 AI 开发与交付终端（Mobile Studio）

- 任务：mobile-studio-20261229（Khy Mobile Studio P0/P1/P2）
- 触发规则：`RUNTIME-008` 新增先提问（S1 观察者档）
- 来源：用户 2026-12-28 / 2026-12-29 原话

## 五问

1. **谁用？**
   - 手里有 AI 订阅、想在手机上直接做完一个小项目/原型的 Khy OS 重度用户与开发者。
   - source: 用户 2026-12-28「我需要手机本身就是完整的 AI 开发与交付终端，但保持和pc的连接给出方案」

2. **什么时候用？**
   - 没有电脑、或不想开电脑时：在手机上新建项目、让 AI 改代码、预览、撤销、导出。
   - 回到电脑边时：同一项目同步到 PC，继续用 PC 的完整工作区、模型网关与构建能力。
   - source: 用户 2026-12-28 同上；用户 2026-12-29「按照上面的方案和你的建议实现」

3. **现在的替代做法是什么？**
   - 手机端只有通用文件管理器 + 通用文件/命令工具（`list_files/read_file/write_file/edit_file/exec_shell`），没有项目作用域、项目快照/撤销、隔离预览与项目级同步；对话独立模式走 `chat_screen_new.dart` 的 `_sendWithAgentLoop`，远程模式把问题发给 PC `/api/ai/chat/stream`。
   - PC 侧的 `khy build android` 是 Capacitor 工程构建器，无法直接从手机上的普通项目目录触发。
   - source: 核验记录（2026-12-28 方案复验，代码路径 `apk/khy-os-client-app/lib/core/tools/builtin_tools.dart`、`lib/ui/screens/chat_screen_new.dart`、`core/runtime/substrate/platform/khy_platform/android_build.py`）

4. **成功长什么样？（命令 + 期望输出）**
   - `cd apk/khy-os-client-app && flutter test test/project_store_test.dart test/project_sync_test.dart test/project_tools_test.dart` → 全绿；覆盖路径逃逸拒绝、基线不匹配整批拒绝、快照恢复、三方合并冲突拒绝。
   - 真机（无 PC，手机联网直连 provider）：能力页 →「项目工作台」→ 新建项目 → 设为当前 → 对话让 AI 用 `project_apply_edits` 修改 `index.html` → `project_preview_start` 打开隔离预览 → `project_snapshot` 后可恢复 → 导出。
   - 反例：`../` 路径、超限批次、陈旧基线、未打开项目时调用项目工具 → 明确失败且不部分写入。
   - source: 用户 2026-12-29「按照上面的方案和你的建议实现」；方案 §5 修订后的验收

5. **不做会怎样？**
   - 手机端继续停留在「PC 遥控器 + 通用文件管理器 + 独立视觉模型」，无法成为用户要求的完整 AI 开发与交付终端；「无 PC 独立闭环」与「双端续接」都不会存在。
   - source: 用户 2026-12-28「我需要手机本身就是完整的 AI 开发与交付终端」；用户 2026-12-29「按照上面的方案和你的建议实现」

## 压缩复述（3 行）

- 我理解你要的是：手机本地有项目工作台，AI 能在项目作用域内改代码、预览、撤销/快照、导出，不依赖 PC。
- 影响：新增手机端项目存储/工具/隔离预览 UI，工具注册进现有 standalone 对话引擎；不动 PC 主 loop，不新增 CLI/端口。
- 验收：定向 Flutter 测试全绿 + 真机（无 PC）先完成项目闭环；PC 连接走既有设备链路的下一阶段增量。
