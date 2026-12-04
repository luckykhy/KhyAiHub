# [DESIGN-ARCH-246] 手机任务录制回放与报告

> 状态：已实现，定向 Flutter 测试 184/184 通过（`test/tasks` + `test/ui_agent` + 回放组件），
> Android Kotlin 编译通过；真机未验收（2026-12-04）。
> 上游：[DESIGN-ARCH-233] Android 视觉智能体、[DESIGN-ARCH-236] 任务终态前台返回与胶囊常驻、
> [DESIGN-ARCH-244] Amoo 原生执行委托与任务完成裁决、[DESIGN-ARCH-243] 跨设备会话消息中心。

## 1. 需求五问

1. **谁用**：用一句话让手机自己完成重复操作（每天签到、查游戏数据、来回切 App），
   并希望事后能回看每一步的人。
2. **什么时候用**：任务结束后想核对「它到底看了什么、点了什么、凭什么说完成」，
   或想把结果发给别人；以及需要每天固定时间自动执行同一句话时。
3. **现在替代做法**：只有工具级轨迹（`trajectory_store.dart`，无截图序列）、最新 5 张
   悬浮窗缩略图、任务副屏的纯文本结果分享；没有任务级回放、报告与定时 UI 任务。
4. **成功长什么样**：任务结束后从任务副屏能打开「过程回放」，逐步看到截图、动作、验证
   证据；能打开「任务报告」并一键分享脱敏文本；能创建「每天 08:00 去 Amoo 签到」并在
   App 运行期间按同一安全管线执行。
5. **不做会怎样**：UI 任务仍是黑盒——用户只能相信最终一句话，无法核对过程；重复任务
   只能每次手动说一遍。

## 2. 现状基线（已实现，本文不重复造）

- **感知**：`screen_recognition.dart` 的 UI 树 → 本机 OCR → 视觉模型三级回退；
  `vision_tools.dart` 的 `vision_locate` / `vision_tap`；无障碍截图优先于 MediaProjection。
- **执行**：`ui_agent_runner.dart` 的观察→模型 JSON→解析→安全策略→网关→验收→结算；
  `p2_ui_execution_gateway.dart` 的调用/效果/租约状态机；`ui_safety_policy.dart` 的
  授权信封、步数/写入上限、包名/显示器白名单、password/OTP 硬停、payment/login 审批。
- **任务**：`task_state_machine.dart` 的执行态/业务态分离，unknown 不自动重放；
  `task_store.dart` 的 SQLite 任务库；`task_approval_bridge.dart` 的动作级一次性审批。
- **既有审计**：`execution_log.dart` + `trajectory_store.dart`（JSONL + 边车哈希链）。
- **界面**：`task_status_screen.dart` 任务副屏、`floating_task_hub.dart` 悬浮胶囊、
  `task_completion_guard.dart` 完成裁决。

## 3. 缺口

| 缺口 | 本方案的落点 |
|---|---|
| 无任务级截图/动作序列 | `task_recording*` + `task_recorder` + 回放页 |
| 无持久化任务报告 | `task_report` + 报告面板 |
| 分享只有结果文本 | 报告文本 +「分享回放（含截图）」二次确认 |
| 调度器只调度 VFS 文件脚本 | 自然语言定时任务 + 系统闹钟唤醒 + 通知兜底 |
| 跨 App 一句话任务需要手写包名 | `ui_app_allowlist` 从原话解析已安装应用 |
| password/OTP 暂停后无继续入口 | 任务副屏「我已处理，继续」 |
| 成功路径不能复用 | 成功录制可「保存为技能」，语义重跑 |

## 4. 设计

### 4.1 录制数据面

新增四个纯 Dart/轻 IO 叶子（`lib/core/tasks/`）：

- `task_recording.dart`：`TaskRecording` / `TaskRecordingStep` / `TaskRecordingUsage` /
  `TaskRecordingVerification`。Schema 版本 1；步骤含时间、阶段（observe/action/
  verification/finish）、动作类型与目标、包名/显示器/观察 id、截图相对路径或**未截屏
  原因**、验证状态与证据。`fromJson` 对损坏文件或更高版本返回 null。
- `task_recording_store.dart`：落
  `<应用文档>/task-recordings/<safe(taskId)>/recording.json` 与 `frames/step-<seq>.jpg`。
  整文件原子写；单帧上限 640KB、任务上限 24 帧/8MB、最多 128 步；超限裁最旧帧。
  路径只接受 `frames/<name>.jpg`，拒绝 `..` 与绝对路径。
- `task_recorder.dart`：挂在 `UiAgentRunner` 的四个点。初始观察与每个非 wait 动作各截一帧；
  验证结果回填到最近动作步骤；`finish` 幂等。所有方法 fail-soft——录制失败绝不让任务失败。
- `task_report.dart`：从录制生成计数、时长、首响、token、证据与分享文本；分享文本再次
  调用 `sanitizeUiReportText` 脱敏。

**敏感界面不截屏**：图或候选中出现 `UiRisk.password` / `otp` / `payment` 时不调用截图，
步骤记 `screenshot_omitted: sensitive`。回放如实显示「敏感页面未截屏」，不假装有图。

### 4.2 回放、报告与分享

- `lib/ui/screens/task_replay_screen.dart`：摘要卡 + 时间轴 + 播放/上一步/下一步；
  每步缩略图、动作、验证状态；点开看大图与证据。
- `lib/ui/widgets/task_report_sheet.dart`：结果、耗时、首响、动作数、模型次数、token、
  验证统计、证据、未完成、需要你；「复制报告」「分享报告」「查看完整回放」。
- 分享走既有 `DeviceControl.shareTaskStatus`（Android 系统分享面板）；**默认只分享
  文本**。另提供「分享回放（含截图）」：先弹二次确认，再经 FileProvider 逐张签发
  读权限，用 `ACTION_SEND_MULTIPLE` 把报告文本与回放帧一起交给系统分享面板。
  不点这个按钮，截图不出本机。
- 任务副屏终态新增「任务记录」卡：有录制才出现，提供「任务报告」「过程回放」。

### 4.3 定时 UI 任务

- `ui_task_schedule.dart`：`id/goal/appQuery/rule/enabled/nextDueAtMs/lastRunAtMs/
  lastOutcome`。规则解析复用 VFS `ScheduleSpec`（`daily HH:MM` / `every Nm|h`），
  不造第二种方言。新建时下一次执行是规则的**下一次**，不会「10 点创建 8 点任务立刻跑」。
- `ui_task_schedule_store.dart`：`<应用文档>/ui_task_schedules.json`，原子写，
  支持 upsert/toggle/remove。
- `ui_task_scheduler.dart`：60 秒内 30 秒心跳；串行执行；无执行器记 `missed`，
  执行异常记 `failed`；执行期间用户增删的条目通过「按 id 合并最新文件」保留。
- 执行器由 `chat_screen_new.dart` 注册，复用 `UiAgentRunner` 与统一审批通道；
  当前有任务/聊天回合在跑时返回 `busy`，不并发抢设备。
- **系统级唤醒**：`UiTaskAlarmReceiver` + `AlarmManager`（有精确闹钟权限用
  `setExactAndAllowWhileIdle`，否则降级 `setAndAllowWhileIdle` 并如实回报）。
  到点优先经悬浮窗权限的后台启动豁免拉起 App；没有该权限时改发高优先级通知，
  用户点开才执行——不把「没跑」说成「跑过了」。
- **能力边界（如实）**：闹钟负责唤醒，任务执行仍需要 App 进程、无障碍服务与
  正常审批门。原生侧不复制一套执行器，也不绕过 `UiAgentRunner`。

### 4.4 跨 App 自然语言授权

- `ui_app_allowlist.dart`：从原话里找**已安装应用**的标签，只有在启动线索
  （打开/启动/进入/切到/切换/回到/去/open/launch/switch）附近出现时才纳入；
  当前屏幕所属包始终纳入；最多 4 个包；本 App 与系统界面永不纳入。
- 授权对话框展示最终包名列表（`ui.authorize_task` 的 `allowed_packages`），
  用户看到的就是任务能碰到的全部应用。
- `launch_app` 的 `appQuery` 允许写应用名：`UiAgentRunner` 在安全策略前把它
  归一化成已安装包名，策略仍只认包名，未解析成功则 `reobserve`，不放宽。
- 解析结果未覆盖目标包时 **fail-closed**（拒绝执行），不静默扩大授权。

### 4.5 成功路径变技能与本机知识库

- `ui_task_skill.dart` / `ui_task_skill_store.dart`：只有 `done` 的录制可保存为
  技能（目标句子 + 去重后的包名 + 验收条件 + 运行历史）。
- 运行技能 = **语义重跑**：重新观察、重新走安全策略与审批，绝不按坐标重放旧动作。
- 入口：报告面板「保存为技能」；定时任务页「技能」区可运行/删除并显示上次结果。
- `ui_task_knowledge.dart` / `ui_task_knowledge_store.dart`：每次成功任务自动沉淀
  本机知识（目标、涉及的包、去重后的动作/验证提示，最多 8 条）。后续同类任务
  按「同包优先 + 目标双字重叠」取最多 6 条，作为**提示**注入系统提示词；
  提示经过 `sanitizeUiReportText` 脱敏，并明确标注「当前屏幕与验收条件优先」。
- 知识同时记录**屏幕上真实可见的站点主机**（地址栏/页面文本里的 `https://…` 或
  域名）。检索时同包 +3 分、同站 +4 分、目标双字重叠再加分；屏幕上没有 URL 的
  应用不会被猜出一个站点。
- 知识只作为提示注入；不改变安全策略，也不重放动作。
- 定时任务页「知识库」区可查看与删除，用户对这份本机记忆有最终处置权。

### 4.6 代词与上下文

- 「它 / 那个 App」等代词在发起任务时按**上一次任务的应用范围**解析：
  - 上一次范围来自最近一条本机知识，跨重启仍可用；
  - 有代词且未显式给白名单时，沿用上次包名，并把代词展开成「应用 <包名>」；
  - 未解析成功时保持原句，交给模型结合当前屏幕判断，绝不猜一个应用。

### 4.7 接管后继续

- `_pauseForUser` 已把任务转入 `waitingExternal` 并生成 `needsUser` 录制。
- 任务副屏在 `awaitingApproval` 且无待审批弹窗时显示「我已处理，继续」；
  `FloatingTaskHub.resumeUiTask(goal)` 调用聊天页注册的执行器。
- 继续 = **新 run 重新观察**，绝不重放暂停前的动作；支付仍按原策略逐动作审批，
  password/OTP 仍硬停。

### 4.8 安全与隐私

- 录制的截图与 JSON 只写应用文档目录，不上传；分享文本不含截图，截图只在
  「分享回放」二次确认后经 FileProvider 发出。
- 报告/证据/摘要统一经 `sanitizeUiReportText`；本轮同时修正其 `$1$2` 未展开的缺陷
  （改为 `replaceAllMapped`），以及 6 位验证码脱敏。
- 任务录制不改变任何审批决策：`ui_safety_policy` 与 `TaskApprovalBridge` 仍是唯一裁决面。

## 5. 数据落点

| 数据 | 位置 | 性质 |
|---|---|---|
| 任务录制 | `<应用文档>/task-recordings/<taskId>/` | 本机证据，可删除 |
| 回放帧 | 同上 `frames/` | 本机图片，默认不分享 |
| 定时任务 | `<应用文档>/ui_task_schedules.json` | 本机配置 |
| 技能 | `<应用文档>/ui_task_skills.json` | 本机配置，可删除 |
| 知识库 | `<应用文档>/ui_task_knowledge.json` | 本机经验，可删除 |

移动端使用 `path_provider` 的应用文档目录（与 `trajectory_store.dart`、`ui_agent_tasks.db`
同一家族），不走 Node 侧 `utils/dataHome`。

## 6. 验证

- `flutter test`：录制存储 5、报告 5、录制器 6、runner 集成 2、回放组件 2、
  定时模型/存储 6、调度器 11、跨 App 授权 5、技能 3、知识库 4，连同既有
  `test/tasks` 与 `test/ui_agent` 全量跑 **184/184 通过**。
- `flutter analyze`：改动文件 0 error、0 warning（仅存量 info 级风格提示与
  `material.dart` 全仓弃用提示）。
- Android：`gradlew :app:compileDebugKotlin` **BUILD SUCCESSFUL**（仅存量弃用告警）。
- 顺带修复三处阻断 runner / 网关用例的状态机不一致（均为既有未提交代码）：
  1. `authorizeUiTask` 原直接 `queued -> running`，现补 `queued -> preparing`；
  2. `P2UiExecutionGateway` 原 `dispatched -> result_known`，现补 `executing` 边界；
  3. 调用态 `executing -> rejected`：适配器已被进入但明确回报 `dispatchMayHaveOccurred: false`
     的非派发拒绝，是已知的「无效果」，应允许落到 `rejected`。
- 同步修正两处测试夹具：审批回调把假时钟拨到 `DateTime.now()`（真实日期），导致 120 秒
  TTL 必然过期、24 个网关用例在 `setUp` 就拿到空信封；改为从夹具时钟自身 +1 秒。
- **真机未验收**：需在测试 App 上跑一次多步任务，核对每步截图与报告数字，
  并验证定时到点、锁屏/切后台、审批弹窗。

## 7. 已知限制与后续

1. 系统闹钟负责唤醒；若用户未授予悬浮窗权限、且系统拦截后台启动，则退化为
   通知提醒，需用户点按后才执行。执行本身仍依赖 App 进程、无障碍服务与审批门。
2. 跨 App 授权只覆盖**已安装且在原话中被点名（且在启动线索附近）**的应用；
   代词（「它」「那个 App」）按上一次任务的应用范围解析，没有上次范围时保持原句，
   不猜应用。最多 4 个包。
3. 回放帧只覆盖 observe/action；`wait` 不截屏；验证证据来自既有 `UiActionResult`。
4. 分享截图需要用户在报告面板二次确认；分享面板本身由系统决定可用目标。
5. 技能是语义重跑，不保证与上次路径逐字相同；屏幕结构变化时会重新规划。
6. 站点知识只在 URL 真实出现在屏幕上时建立；无法从截图/无障碍文本读到 URL 的
   页面不会生成站点条目，也不做主机猜测。
