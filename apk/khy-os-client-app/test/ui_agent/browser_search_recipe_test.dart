import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/ui_agent/recipes/browser_search_recipe.dart';
import 'package:khy_os_client/core/ui_agent/ui_recipe.dart';

void main() {
  group('BrowserSearchRecipe', () {
    test('declares generic input preferences in priority order', () {
      final recipe = BrowserSearchRecipe('Dart 文档');
      final preferences = recipe.candidatePreferences;

      expect(preferences.map((preference) => preference.kind), [
        UiCandidatePreferenceKind.focusedInput,
        UiCandidatePreferenceKind.roleContains,
        UiCandidatePreferenceKind.uniqueInput,
      ]);
      expect(
        preferences[1].tokens,
        containsAll(['search', 'address', 'omnibox', '搜索', '地址']),
      );
    });

    test('builds a task with navigation and query-anchor acceptance', () {
      final recipe = BrowserSearchRecipe('Dart 文档');
      final task = recipe.buildTaskSpec(
        allowedPackages: ['com.example.browser'],
        allowedDisplayIds: [0],
      );

      expect(task.goal, '搜索 Dart 文档');
      expect(task.recipeId, 'browser_search.v1');
      expect(task.acceptanceCriteria, [
        'screen_changed',
        'text_anchor_contains:Dart 文档',
      ]);
      expect(task.allowedPackages, ['com.example.browser']);
      expect(task.allowedDisplayIds, [0]);
    });

    test('contains no device access or vendor-specific submit hardcoding', () {
      final source = File(
        'lib/core/ui_agent/recipes/browser_search_recipe.dart',
      ).readAsStringSync();

      expect(source, isNot(contains('DeviceControl')));
      expect(source, isNot(contains('MethodChannel')));
      expect(source, isNot(contains('UiAdapter')));
      expect(source, isNot(contains('百度一下')));
    });

    test('rejects an empty query when building a task', () {
      expect(
        () => BrowserSearchRecipe('   ').buildTaskSpec(),
        throwsArgumentError,
      );
    });
  });
}
