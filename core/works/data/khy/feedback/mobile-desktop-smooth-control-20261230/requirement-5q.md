# 需求五问：手机流畅操作电脑

## 1. 谁用？

- 角色：Khyaihub 用户，本机 Windows 电脑与 Android 手机的所有者/操作者。
- source: 用户原话「希望手机上可以流畅操作电脑」。

## 2. 什么时候用？

- 触发时机：手机不在电脑前，需要查看电脑桌面并用鼠标/键盘完成操作；包括同一 Wi-Fi 局域网和 Relay 跨网回退。
- source: 用户在场景选择题中选择「两者都要」；在优先级选择题中选择「操作优先（推荐）」；在操作方式选择题中选择「触控板 + 点按（推荐）」。

## 3. 现在的替代做法是什么？

- 现有 F-11 投屏：默认 5 fps、最高 10 fps，绝对坐标点按；无触控板模式、无键盘/文本工具栏、无光标位置反馈。
- 桌面端每个输入启动一次 PowerShell，输入与采集串行，实际帧率约 4–5 fps。
- 其他替代：电脑前直接操作、adb/scrcpy/第三方远控；这些要么不在手机上，要么依赖额外调试链路。
- source: 本轮代码与真机基线实测；用户原话「希望手机上可以流畅操作电脑」。

## 4. 成功长什么样？

- 同一 Wi-Fi 直连：720p 持续帧率目标 ≥15 fps（以真机实测为准），输入到电脑应用 p95 ≤80ms，输入队列不持续增长，直接点按不丢。
- Relay：目标 ≥8 fps，输入 p95 ≤150ms，60Hz 触控板不饿死控制消息，离线时不堆积桌面帧。
- 手机提供「触控板 / 点按」切换：相对移动、当前光标点击、双指滚动；直接点按保持绝对坐标。
- 手机可发送文本与常用组合键；本地光标随电脑回执校正。
- 验收命令：
  - 桌面：`node --experimental-strip-types --test tests/deviceDesktopMirror.test.mjs tests/desktopInputInjector.test.mjs`
  - 后端：`node --require ./tests/nodeTestEnvPin.cjs --test tests/deviceLink/deviceDesktopMirrorService.test.js tests/deviceLink/relay*.test.js`
  - Flutter：`flutter test --no-pub test/desktop_mirror_test.dart test/desktop_touchpad_test.dart test/device_link_contract_test.dart`
  - 真机：触控板移动/点击/滚动、直接点按、文本/组合键、停止清屏、桌面重启恢复，并记录 fps/RTT/队列长度。
- source: 用户选择「操作优先（推荐）」「触控板 + 点按（推荐）」；性能阈值为本轮实施验收标准。

## 5. 不做会怎样？

- 不做：手机仍只能低帧率观看，无法可靠移动光标、点击小目标、输入文字；提高帧率反而会加剧输入延迟。
- 明确不做：
  - 不承诺 30 fps；
  - 不引入 H.264 硬件编码/解码新管线；
  - 不做 iOS 端；
  - 不新增 npm/native 依赖；
  - 不放宽证书 pin、设备签名、operator/allowInput 审批与敏感文本日志边界。
- source: 用户选择「操作优先（推荐）」，本轮方案边界。
