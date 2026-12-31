# 主诉

- 谁：需要把最新 KhyAiHub APK 安装到真机的用户。
- 条件：执行 `flutter build apk --debug --no-pub`。
- 现象：构建在 `desktop_mirror_screen.dart` 报 `ui.Image`/`ui.Codec` 无定义，无法生成包含最新布局的 APK。
- 本记录不直接断定病因。
