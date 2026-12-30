# ADR-0008 Android 系统桌宠与 Khy 状态联动

- 状态：Accepted
- 日期：2026-12-30
- 需求存证：`core/works/data/khy/feedback/android-pet-20261230/requirement-5q.md`
- 批准人：用户（2026-12-30 明确选择「确认，开始实现」）

## 背景

Android 客户端已有应用内桌宠和任务/桥统一悬浮窗，但二者分离：应用内桌宠不能跨应用显示，任务胶囊也不能承担桌宠的动作表达。用户提供 Amoo 桌宠 APK，要求把其小宠物接入 KhyAiHub APK，并与 Khy 状态更好配合。

## 决策

1. 在现有 Android 客户端内新增原生系统桌宠，不内嵌第二个 APK。
2. 复用 Amoo 的动作/表情美术资产；桌宠服务、窗口管理、状态映射和交互由 Khy 自研。
3. 保留现有应用内桌宠，系统桌宠使用独立开关，默认关闭。
4. 系统桌宠复用既有状态真源：`task_state.json`、`BridgeLinkState`、`BridgeService`、`NotificationMirrorNative`，不新增协议、端口或网络权限。
5. 状态优先级：待审批 > 执行中 > 失败/取消 > 完成 > 通知 > 连接变化 > 空闲。
6. 悬浮窗权限被收回、服务停止或开关关闭时，立即移除窗口；不自动请求敏感权限。

## 能力归属

- canonical：`apk/khy-os-client-app/android/app/src/main/java/com/khyos/khy_os_client/bridge/PetOverlayService.java`
- 纯策略：`PetPolicy.java`
- 视图：`PetOverlayView.java`
- 资产：`apk/khy-os-client-app/assets/brand/pet/amoo/`

## 不做

- 不复制 Amoo 的截图、无障碍、应用选择器等无关实现。
- 不新增网络权限、CLI 命令、别名、handler、端口或跨端协议。
- 不替换现有应用内桌宠。
- 不把自动化测试通过写成真机验收通过。

## 验收

- 设置页可独立开关；未授权时引导系统悬浮窗权限。
- 开启后可拖动、点击、长按菜单；关闭或权限收回后窗口消失。
- 任务、审批、完成/失败、电脑连接、通知、桥状态可驱动动作和气泡。
- `PetPolicyTest`、现有 `khy_pet_test.dart`、`flutter analyze` 通过；真机显示与联动需另验。
