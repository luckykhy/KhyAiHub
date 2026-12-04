# [DESIGN-ARCH-245] 多策略屏幕识别与目标应用恢复

- 日期：2026-12-03
- 状态：已实现；2026-12-03 22:31 release 构建已做真机全链路验收（auto / vision / list_displays / return_to_target），目标包被输入法覆盖与文本协议丢 metadata 两项缺陷待修
- 关联：[DESIGN-ARCH-242] 无障碍就绪三态与手势反馈

## 1. 目标与边界

用户要求 GUI 操作同时支持 UI 树、OCR、纯模型视觉三种屏幕识别，并在用户离开目标操作界面后能够回到原任务。实现不新增权限，不发送测试消息，不改变既有审批与 no-replay 规则。

## 2. 识别策略

新增 `screen_recognize` 工具：

- `ui_tree`：读取无障碍树；给 `target` 时用现有 `a11yFindWithBounds` 返回中心坐标。
- `ocr`：无障碍截图 + 本机 MLKit 中文/拉丁 OCR，返回文本块和屏幕像素 bounds。工具 `metadata` 里带 `blocks`（每块 text/bounds/centerX/centerY）与 `screen_w`/`screen_h`，模型可直接取块坐标而不是只看整段文本。
- `vision`：截图交给已配置视觉模型；给 `target` 时解析 0-1000 坐标并换算像素。
- `auto`：UI 树 → OCR → 视觉模型自动回退；无目标时优先合并本地 UI 树与 OCR。
- `all`：三种策略全部执行并合并结果。

OCR 在原生侧完成，不上传图片；视觉模型仍遵循用户配置的端点与密钥规则。识别阶段通过既有 `visionStageObserver` 显示到 AI 页与任务胶囊。

## 3. 实时画面与主副屏判别

- `list_displays` 枚举主屏、副屏、VirtualDisplay 的 id、尺寸、焦点、owner package 与 sidecar 租约。
- `screen_recognize` 支持 `display=main/secondary/active` 和显式 `displayId`；`auto` 优先目标 App 所在副屏，否则当前焦点屏，最后主屏。只有 sidecar 租约、没有无障碍窗口的副屏用租约里的 `packageName` 判定目标 App（`topPackage` 为空时回退），不再只能靠 `focusedDisplayId` 兜到副屏。
- UI 树使用显示相关的 `a11ySnapshot(displayId)`，OCR 与视觉截图都使用同一 displayId；每次调用重新读取实时画面并返回 generation/capturedAt。
- 副屏坐标必须带同一 `displayId` 调用 `a11y_tap/a11y_swipe`，避免把副屏坐标点到主屏。
- 阶段提示明确显示“主屏/副屏 #id”，写入 AI 页当前动作；胶囊短标签（“读取界面 / OCR 识别中 / 检查显示器”）**尚未实现**，任务胶囊目前只显示阶段 detail。

## 4. 目标应用恢复

- `KhyAccessibilityService` 记录最近的非系统、非桌面、非权限设置页面包名，并持久化。
- `openApp` 显式设置目标包；后续进入其它 App 也会更新最近目标。
- `return_to_target` 工具与原生恢复入口已实现；展开面板（`TaskStatusOverlayService`）的“返回目标应用”按钮**尚未实现**，目前恢复入口只有工具调用。
- `screen_recognize` 默认先调用 `ensureTargetApp`，用户退出目标 App 后识别前自动回去。`ensureTargetApp` 的返回值只表示意图已发出，`resumed_package` 只在读回前台包（或某显示器 `topPackage`）确实等于目标包时写入；读不到或前台是别的 App 时写 `resume_confirmed:false` 并在输出里说明当前前台，不虚报已返回。`return_to_target` 同样校验。
- 权限页、设置页、SystemUI、桌面和本 App 不覆盖最近目标，避免授权返回后丢失原任务。

## 5. 关键文件

- `lib/core/tools/screen_recognition.dart`
- `lib/core/tools/vision_tools.dart`
- `lib/core/tools/builtin_tools.dart`
- `lib/core/services/device_control.dart`
- `android/app/src/main/kotlin/com/khyos/khy_os_client/KhyAccessibilityService.kt`
- `android/app/src/main/kotlin/com/khyos/khy_os_client/MainActivity.kt`
- `android/app/src/main/java/com/khyos/khy_os_client/bridge/ScreenOcr.java`
- `android/app/src/main/java/com/khyos/khy_os_client/bridge/TaskStatusOverlayService.java`

## 6. 验证

- Dart 定向测试（`test/screen_recognition_test.dart`、`test/vision_display_capture_test.dart`）：UI 树命中、auto 回退 OCR、OCR blocks 进 metadata、主/副屏选择、返回目标包名与恢复校验（前台包一致才写 `resumed_package`，不一致如实说明）、副屏截屏阶段。WDAC 仍拦 flutter tester，**本轮未执行**。
- Android JVM：OCR 依赖与 MethodChannel 路由、目标包记录/恢复入口的断言目前是**源码字符串断言**（`UnifiedOverlayArchitectureTest`），不是行为断言——JVM 单测无法执行 ML Kit 与 Bitmap。
- 真机（16:07 签名、SHA-256 `8b6aaa…`）：控制台 `ui_ocr` 返回中文文字块与 1200×2670 量级坐标；`ui_dump` 正常；微信 → 桌面 → `ui_return_target` 返回微信，`ui_dump` 确认前台包为 `com.tencent.mm`。这一轮走的是控制台/Amoo 的 `ui_ocr`，**不是** Flutter 的 `screen_recognize(method=ocr)`；后者当时因 `ok`/`success` 契约断裂不可能成功。
- `8b6aaa` 之后的主副屏选择、`displayId` 回传、目标包记录与恢复改动只进了 16:49 的 `app-debug.apk`（221,177,487 B，SHA-256 `1afa9172…`），未上真机。Flutter 的 OCR 响应契约（原生归一化 `ok` → 通道 `success`）已修，只有单元测试覆盖，未经真机。
- 最终签名 APK：`build/app/outputs/flutter-apk/app-debug-screen-recognition-signed.apk`，SHA-256 `8b6aaa5355b74b3e6ee5dd1f46b46f2ea1d32f7661798a91d940c6adc997f199`；设备 base.apk 哈希一致，`ui:true`。该包早于上述后续改动。
- 纯模型视觉沿用既有端点，本轮未发起外部视觉请求。
- 真机复验（2026-12-03 22:31 构建，`app-release.apk` 89,870,195 B，v1.1.54+44；设备 `adb-ZYPZ261A01M6870010L-R9QdlL._adb-tls-connect._tcp`，PZ261A / Android 16）：
  - `screen_recognize(method=auto)` 经本机网关 `openclaw/main` 实际执行：先 UI 树、再本机中文 OCR；回读的界面摘要与真实前台一致（工作台、目录 `/sdcard`、`http://127.0.0.1:8787/v1`、「发送」）。
  - `screen_recognize(method=vision)` 无可用视觉端点，按契约失败并返回「主屏识别失败：UI 树、OCR 和视觉模型都没有返回可用内容」，未崩溃；该轮聊天界面原样显示了 `{"content":"…"}` 文本协议外壳。
  - `list_displays`：1 块显示器，id=0，内置屏幕，1200×2670，rotation 0；本机无副屏，`secondary` 路径未能在真机复现。
  - `return_to_target` 真实流程：`open_app(微信)` → `open_app(设置)` → `return_to_target`；工具输出「已返回目标应用：com.tencent.mm」，`dumpsys window` 独立确认前台为 `com.tencent.mm/com.tencent.mm.ui.LauncherUI`。
  - 观察到的缺陷（未修）：① `KhyAccessibilityService.kt:719-721` 把任意 `TYPE_WINDOW_STATE_CHANGED` 的包名记为目标应用，输入法 `com.sohu.inputmethod.sogou.oem` 会覆盖真实目标，导致「刚打字后直接 return」失败——建议排除输入法包；② `ToolProtocol.formatToolResult` 丢弃 metadata，`methods_tried` / `resume_confirmed` 对模型不可见；③ 22:12 安装的 release 包曾因 `GeneratedPluginRegistrant` 未注册卡在启动页，22:31 重建包运行正常、未能复现，`proguard-rules.pro` 仍无 keep 规则；④ 日志每约 15 s 出现 `BridgeService: a11y 运行期失联` 并自动重绑。
