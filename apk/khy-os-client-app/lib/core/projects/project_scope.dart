import 'package:flutter/foundation.dart';

import 'project_store.dart';

/// Active project shared by the workbench, chat tools, and prompt section.
///
/// It is deliberately global-but-observable: the standalone chat loop is
/// created once per screen, while opening a project happens on another route.
/// Rebuilding the chat screen to pass a parameter would lose the conversation.
class ProjectScope {
  ProjectScope._();

  static final ValueNotifier<ProjectInfo?> active = ValueNotifier<ProjectInfo?>(
    null,
  );

  static ProjectInfo? get current => active.value;

  static void select(ProjectInfo? info) {
    active.value = info;
  }

  static void clear() {
    active.value = null;
  }

  static void resetForTest() {
    active.value = null;
  }
}
