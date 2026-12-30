import 'ui_models.dart';

/// Declarative candidate preference. It never authorizes or executes an action.
enum UiCandidatePreferenceKind { focusedInput, roleContains, uniqueInput }

class UiCandidatePreference {
  final UiCandidatePreferenceKind kind;
  final List<String> tokens;
  final int priority;

  const UiCandidatePreference({
    required this.kind,
    this.tokens = const [],
    this.priority = 0,
  });
}

/// A recipe supplies task shape and preferences only. Policy remains authoritative.
abstract class UiRecipe {
  const UiRecipe();

  String get id;

  List<UiCandidatePreference> get candidatePreferences => const [];

  List<String> get acceptanceCriteria;

  UiTaskSpec buildTaskSpec({
    String? goal,
    List<String> allowedPackages = const [],
    List<int> allowedDisplayIds = const [],
    int maxSteps = 24,
    int maxWrites = 8,
    String policyVersion = uiPolicyVersionV1,
  });
}
