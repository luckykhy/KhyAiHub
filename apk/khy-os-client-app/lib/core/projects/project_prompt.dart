import 'project_scope.dart';

/// Prompt block for the active project. Returns an empty string when no
/// project is selected, so existing chats keep their behavior unchanged.
String projectPromptSection() {
  final info = ProjectScope.current;
  if (info == null) return '';
  return '''当前打开的项目（工作区真源）：
- 名称：${info.name}
- 项目 ID：${info.id}
- 入口：${info.entry}
- 根目录：${info.rootPath}

在这个项目内修改代码时：
- 优先使用 project_* 工具；它们只会操作当前项目根目录，拒绝 ../ 与越界路径。
- 修改前先用 project_read_file 读取最新内容；批量改写可用 project_apply_edits（返回快照 id，失败整批不写）。
- 改完后用 project_preview_start 让用户预览；不要声称已经运行或验收。
- 需要回滚时用 project_restore_snapshot；不要删除入口文件。''';
}
