import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/projects/project_prompt.dart';
import 'package:khy_os_client/core/projects/project_scope.dart';
import 'package:khy_os_client/core/projects/project_store.dart';

void main() {
  tearDown(ProjectScope.resetForTest);

  test('returns empty string when no project is active', () {
    ProjectScope.resetForTest();
    expect(projectPromptSection(), isEmpty);
  });

  test('includes project identity and sandbox rules when active', () {
    ProjectScope.select(
      const ProjectInfo(
        id: 'p1',
        name: 'demo',
        kind: 'web',
        entry: 'index.html',
        template: 'blank',
        createdAt: 1,
        updatedAt: 1,
        rootPath: '/sdcard/khy-os/projects/p1',
      ),
    );
    final text = projectPromptSection();
    expect(text, contains('demo'));
    expect(text, contains('/sdcard/khy-os/projects/p1'));
    expect(text, contains('project_apply_edits'));
    expect(text, contains('project_preview_start'));
  });
}
