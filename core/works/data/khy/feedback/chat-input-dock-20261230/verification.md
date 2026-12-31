# 聊天页底部输入坞布局修复验证

- 日期：2026-12-30
- 文件：`apk/khy-os-client-app/lib/ui/screens/chat_screen_new.dart`
- 回归测试：`apk/khy-os-client-app/test/chat_input_dock_layout_test.dart`

## 修复前

- 390×844 widget 测试实测输入坞高度：**208dp**。
- 结构：上下文栏 + 44dp 快捷操作栏 + 输入框 + 统计栏，四段垂直堆叠。

## 修复后

- 三行紧凑结构：32dp 上下文栏、44–96dp 输入框、32dp 工具/统计栏。
- 目录 chip 自适应省略；模型 chip 最大 116dp；附件按钮 32dp；发送按钮 44dp。
- 截屏/主页/返回/更多改为 32dp 图标按钮，保留 Tooltip 与 Semantics 文案。
- 统计压缩为 `字符/附件/~tokens`，忙碌时显示“输出中”。
- 390×844 与 360×760 两个布局用例均通过，输入坞高度 ≤152dp。

## 验证

| 检查 | 结果 |
|---|---|
| `flutter test test/chat_input_dock_layout_test.dart` | 2 pass |
| `dart analyze lib/ui/screens/chat_screen_new.dart test/chat_input_dock_layout_test.dart` | 0 error / 0 warning；2 个既有 material deprecation info |
| `git diff --check` | 通过 |
| `flutter build apk --debug --no-pub` | 被既有 `desktop_mirror_screen.dart` 编译错误阻断：缺少 `dart:ui as ui`，该文件本轮未改 |

## 边界

- 未安装真机、未做视觉截图验收。
- 未修改顶部标题栏、桌面投屏页或任何发送/附件/模型选择逻辑。
