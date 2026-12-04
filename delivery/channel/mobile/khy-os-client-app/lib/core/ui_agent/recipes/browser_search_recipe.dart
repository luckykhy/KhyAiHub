import '../ui_models.dart';
import '../ui_recipe.dart';

/// Generic browser-search recipe with no vendor-specific submit label.
class BrowserSearchRecipe extends UiRecipe {
  final String query;

  const BrowserSearchRecipe(this.query);

  @override
  String get id => 'browser_search.v1';

  @override
  List<UiCandidatePreference> get candidatePreferences => const [
    UiCandidatePreference(
      kind: UiCandidatePreferenceKind.focusedInput,
      priority: 0,
    ),
    UiCandidatePreference(
      kind: UiCandidatePreferenceKind.roleContains,
      tokens: ['search', 'address', 'omnibox', 'url', '搜索', '地址', '网址'],
      priority: 1,
    ),
    UiCandidatePreference(
      kind: UiCandidatePreferenceKind.uniqueInput,
      priority: 2,
    ),
  ];

  @override
  List<String> get acceptanceCriteria => [
    'screen_changed',
    'text_anchor_contains:$query',
  ];

  @override
  UiTaskSpec buildTaskSpec({
    String? goal,
    List<String> allowedPackages = const [],
    List<int> allowedDisplayIds = const [],
    int maxSteps = 24,
    int maxWrites = 8,
    String policyVersion = uiPolicyVersionV1,
  }) {
    if (query.trim().isEmpty) {
      throw ArgumentError('搜索查询词不能为空。');
    }
    return UiTaskSpec(
      goal: goal ?? '搜索 $query',
      recipeId: id,
      acceptanceCriteria: acceptanceCriteria,
      allowedPackages: allowedPackages,
      allowedDisplayIds: allowedDisplayIds,
      maxSteps: maxSteps,
      maxWrites: maxWrites,
      policyVersion: policyVersion,
    );
  }
}
