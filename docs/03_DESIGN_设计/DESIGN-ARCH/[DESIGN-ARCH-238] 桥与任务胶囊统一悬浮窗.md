# [DESIGN-ARCH-238] 桥与任务胶囊统一悬浮窗

> 状态：已实现，核心真机场景通过（2026-12-02）；完整矩阵尚未全部执行。
> 关联：[DESIGN-ARCH-236] 任务终态前台返回与胶囊常驻、[DESIGN-ARCH-237] Amoo MITM 单 APK 双后端与 Apex 内迁。

## 1. 问题

桥悬浮框与任务悬浮窗原是两套独立窗口：桥使用气泡 + 面板两个 `WindowManager` 窗口，任务使用另一个根窗口。两者会重叠、互相遮挡，拖动、焦点和输入法策略也不一致。用户要求把桥和胶囊合并为一个。

## 2. 决策

### 2.1 唯一窗口所有者

`TaskStatusOverlayService` 是唯一 `TYPE_APPLICATION_OVERLAY` 根窗口所有者。桥渲染与动作迁移到非 Service 的 `BridgeOverlayContent`，不再创建窗口；旧 `BridgeOverlayService` 与 Manifest 声明移除。

### 2.2 一个根窗口，任务/桥两个页签

- 折叠胶囊左侧为桥五态灯，中间为任务摘要/计时，右侧为展开与终态返回。
- 展开面板有 `任务` / `桥` 页签；仅一个内容源启用时隐藏页签。
- 任务页复用既有状态、审批、截图、composer、终态操作。
- 桥页复用既有工作区、参考区、刷新、复制令牌、停桥、关闭、Amoo 输入/发送与无障碍恢复。
- 一个 body `ScrollView` 承载当前页，一个 resize handle，一套拖动/钳制/焦点策略。

### 2.3 状态优先级

- 新 run、审批、新终态强制任务页；审批保持自动展开。
- 空闲默认桥页；任务页仍可手动进入。
- 手动切页不被 1s 任务轮询或 2s 桥刷新打断。
- 桥状态变化不把用户从任务页抢走。

### 2.4 内容开关与统一关闭

复用 `khyos_overlay_pref / overlay_enabled` 控制桥内容；Dart `floating` 控制任务内容。两者都关闭时 detach 窗口，但服务继续任务轮询与终态通知。

新增 `unified_dismissed`：× 关闭整个统一窗，桥和任务继续运行；设置页显式开启任一方内容时清除关闭标记。无悬浮窗权限时不再停止服务，只跳过 attach。

### 2.5 焦点与输入法

- 折叠、桥页：`FLAG_NOT_FOCUSABLE`，不抢 IME。
- 任务页展开：focusable + `SOFT_INPUT_ADJUST_RESIZE`。
- 切到桥页前保存任务草稿、清焦点、隐藏 IME，不发 task `terminalNavigation`。
- Amoo 输入仍走 `PromptInputActivity`；无障碍恢复仍走权限中心，均为显式点击。

## 3. 关键组件

- `UnifiedOverlayPolicy`：无 Android 依赖的可见性、页签、桥五态与新鲜度策略。
- `UnifiedOverlayCoordinator`：偏好、统一关闭标记、服务启动/页签请求。
- `BridgeOverlayContent`：从旧桥服务迁移的 View 内容与动作，无 `WindowManager`。
- `TaskStatusOverlayService`：唯一根窗口、任务轮询、inbox、通知、页签与焦点协调。
- `BridgeService`：只确保统一服务运行；停桥不再收回统一窗。

## 4. 验证

### JVM

- `UnifiedOverlayPolicyTest`：可见性、idle 30s、active 2h、terminal 不过期、默认/强制页签、桥五态优先级。
- `OverlayUiTest`：既有任务阶段 helper。
- `AmooCommandRouteTest`：源断言改读 `BridgeOverlayContent`，命令分流仍只走 `AmooLoop.looksLikeCommand`。
- 源架构断言：只有 `TaskStatusOverlayService` attach overlay；桥内容无 `WindowManager`；Manifest 无旧服务。

### Dart

- `floating_task_state_test`、`floating_status_controller_test`、`floating_task_hub_test`、`overlay_approval_channel_test`。
- `settings_bridge_overlay_switch_test`、`device_control_bridge_overlay_test`，覆盖 `taskOverlayShow` 与统一窗副标题。

### 真机矩阵

1. 升级安装不卸载、不清数据，偏好保留，只有一个统一根窗口。
2. 双内容开启 idle 默认桥页；任务页可进入。
3. 任务运行/审批/终态自动任务页，审批身份与旧 approvalId 拒绝不变。
4. 桥五态与全部桥操作可用。
5. 停桥时任务与统一窗继续；两个内容开关四种组合正确。
6. × 关闭后桥/任务/通知继续，重启尊重关闭标记，设置可恢复。
7. IME、切页、草稿、拖动、resize、旋转/窄屏不越界。
8. 权限撤销/恢复、进程杀死 sticky 重启、开机、PC revive 不产生第二个窗口。
9. 轮询、审批、终态通知、boot/revive 不自动拉 Activity。

### 2026-12-02 实测结果

- Android 定向 JVM：`UnifiedOverlayPolicyTest`、`UnifiedOverlayArchitectureTest`、`OverlayUiTest`、`AmooCommandRouteTest` 全部通过。
- Dart 定向 analyze：0 error；7 条既有 info（空 catch / deprecated material import）。
- 真机通过：升级安装保留数据；同一时刻只有一个 Khy overlay 根窗口；任务/桥页签切换；桥页渲染与刷新；Amoo 输入打开 `PromptInputActivity` 后统一窗收起；任务 composer 调起 IME；任务→桥→任务切页保留草稿；× 关闭后桥/任务服务继续；重启尊重 `unified_dismissed`；恢复显示后单根窗口回来；桥内容关闭时任务独立显示且页签栏隐藏；resize handle 调整高度。
- 真机未逐项执行：桥五态全组合、停桥/重启桥、复制令牌、发送 Amoo、四种内容开关组合、审批强制页签、旋转/窄屏、权限撤销/恢复、开机与 PC revive。上述项目不得据此记为已通过。
- 交付 APK：`app-debug-unified-bridge-task.apk`，220,604,032 字节，SHA-256 `e66d797eebb392d0bbad4e9de50e6651fa7d43ca2ccb9a73bda0672256c5b24f`；真机 `base.apk` 哈希一致。

## 5. 非目标

- 不合并桥与任务的业务状态机。
- 不新增权限、后台 Activity、自动重试/重发或历史任务库。
- 不修改微信发送、审批正文、no-replay、抓包和 AgentLoop。
- 不升级版本、不提交、不推送。
