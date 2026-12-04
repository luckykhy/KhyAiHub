# [DESIGN-ARCH-242] 无障碍就绪三态与手势反馈

- 日期：2026-12-03
- 状态：已实现，真机部分验收
- 关联：[DESIGN-ARCH-239] 统一胶囊内联工作台

## 1. 问题与人的意愿

用户在 AI 页看到“无障碍未授权”，设备页却显示无障碍已启用；同时希望 AI 的点按/滑动既使用 Android 手势 API，又在屏幕上看到反馈。

根因是 AI 页用 `late final Future<bool>` 缓存首次无障碍探测，之后不随 resumed/visibleTick 刷新；原生侧各页面实际共用 `KhyAccessibilityService.isReady()`，不存在两套判定。

## 2. 无障碍三态

- `DeviceControl.accessibilityStatus()` 返回 `unknown / ready / notReady`。
- 原生 `isAccessibilityReady` 返回 `{ready,status}`；`ready` 仍以 `KhyAccessibilityService.isReady()` 为 operational authority。
- 通道异常、MissingPlugin、malformed 一律为 unknown，不再伪装成未授权。
- AI、设备、设置三页消费三态；unknown 显示“状态未知/去检查”，不显示权威性的未启用或关闭。
- AI 页在 init、resumed、visibleTick 变化、能力面板打开前刷新，并用请求代际防止旧异步结果覆盖新结果。
- 三页在 App 前台且状态尚未 ready 时每 2 秒复读一次，ready 后停止；后台停止轮询。这样 `adb install -r` 后系统尚未重绑的十几秒过渡态不会在页面留下永久的“未绑定”旧提示。
- 布尔 `isAccessibilityReady()` 仅保留为 fail-closed 执行闸门。

## 3. 统一手势执行

- 坐标 tap/swipe/longpress 统一进入 `KhyAccessibilityService.dispatchGesture()`。
- 节点点击先取可点击目标 bounds；有有效坐标时调用同一 `tap()`，真实走 `dispatchGesture`。
- 仅在派发前无可用坐标时回退 `ACTION_CLICK/ACTION_LONG_CLICK`；手势已尝试但失败/取消时不回退，避免重复动作。
- `AccessibilityPrimitives.clickNode`、`WechatSend.click`、`KhyUi.click` 复用该入口；移除节点点击失败后再坐标点击的重试。
- MainActivity 的阻塞手势调用移到已有 `exec` 线程池，结果回主线程。
- AppFunction 的 `ui_tap/ui_click/ui_swipe/ui_longpress` 也移到工作线程；否则 AppFunctionService 主线程同步等待手势回调，反馈窗口拿不到帧，长手势还可能被系统取消。

## 4. 手势反馈层

新增 `GestureFeedbackOverlay`，由无障碍服务持有：

- `TYPE_ACCESSIBILITY_OVERLAY`，不新增权限。
- `FLAG_NOT_FOCUSABLE | FLAG_NOT_TOUCHABLE | FLAG_NOT_TOUCH_MODAL | FLAG_LAYOUT_IN_SCREEN`，事件穿透。
- 窗口显式使用目标 display 的 `getRealMetrics()` 像素尺寸，不再用 `MATCH_PARENT` 推断坐标空间。
- 派发前同步挂载反馈；主线程调用直接挂载，worker 调用有界等待，挂载失败不阻止真实手势。
- 点击圆形 ripple、长按按压圈、滑动轨迹与端点。
- `GestureFeedbackTimeline` 用真实 stroke 时长推进：点击完成后扩散，长按保持到结束，滑动头部按 `elapsed/duration` 前进；取消/拒绝/超时走中性淡出，不伪装成功。
- 使用 `Choreographer` 帧时钟，避免系统动画缩放为 0 时反馈瞬间消失。
- 每个 display 最多一个反馈窗口，session token 防止旧回调清理新反馈。
- **`onDisplayChanged` 不再无条件删除反馈**：StepOS 在 overlay 挂载后约 40ms 就会发一次该事件，旧实现因此把反馈立刻删掉。现在只在分辨率或旋转方向真实变化时清理。
- API 30+ 使用 display context；私有/VirtualDisplay 尽力显示，不镜像到物理屏；OEM 拒绝时只跳过反馈，不阻止手势。
- 任务/桥交互式 overlay 仍只有一个根窗口，反馈层不接管它。

### 4.1 视觉识别阶段提示

- `vision_tools` 统一发出 `capturing / analyzing / analyzed / tapping / failed` 阶段；`analyze_screen` 也复用同一截图与视觉请求通路，不再绕过提示。
- AI 页显示“正在截取屏幕… → 正在识别屏幕内容（模型）… → 正在点击识别到的目标…”，失败时显示明确失败提示。
- `ChatOverlayStatus.toolProgress` 把当前阶段同步到任务胶囊，步骤号沿用本次工具调用。
- 紧凑胶囊把阶段压缩为“正在截屏 / 视觉识别中 / 识别完成 / 正在点击目标 / 视觉识别失败”，避免 150dp 宽度截断长句；完整模型名与目标仍保留在展开面板，并写入胶囊 contentDescription。
- 视觉工具卡标签直接写明“正在识别屏幕/正在识别并点击”，不再只显示内部工具名。

## 5. 验证

- Dart：三态映射、异常=unknown、布尔包装、AI resumed/visibleTick 刷新、unknown 文案回归。
- Android：`GestureFeedbackTimelineTest` 5 个纯 Kotlin 用例通过；架构断言覆盖真实 display 尺寸、无 `MATCH_PARENT`、显示几何变化才清理、AppFunction 手势不阻塞主线程、无新增权限。
- 真机：5 秒 `ui_swipe` 与坐标 `ui_tap` 均确认反馈 window 为 `ACCESSIBILITY_OVERLAY`、`mHaveFrame=true`、`mHasSurface=true`、`HAS_DRAWN`、frame `[0,0][1200,2670]`、带 `NOT_TOUCHABLE`。诊断日志确认 5 秒 stroke 后约 327ms 完成收尾并清理。系统截图未捕获该 accessibility 层，动画像素未做截图级验收。
- 真机重绑回归：停在设备页不切走，删除本服务 accessibility setting 后重新写入；等待后页面自动显示“已启用，可模拟点击和滑动”，AppFunction `ui_dump` 同时恢复 `ok:true`，证明不是靠 resumed/visibleTick 一次性刷新。
- 最新签名 APK：`build/app/outputs/flutter-apk/app-debug-vision-progress-signed.apk`，220862080 bytes，SHA-256 `0be701f0278fea1897626b3126f8ed80fb43f888d2a17aec8ff545f530032897`。胶囊短状态标签的 7 个 JVM 用例与架构测试通过；本次构建后手机无线调试离线，安装与真机胶囊验收待设备恢复。上一已安装包为 `d20ca8f906a22c5da0785dd4e98a84fcd40d1691b195f41777d96bbb7873342f`。
- Flutter tester 被 WDAC 阻止，Dart 测试未执行断言。

## 6. 非目标

- 不新增权限、不自动修改无障碍设置、不升级版本、不提交/推送。
- 不改变审批身份、微信发送策略、no-replay 与任务总线规则。
