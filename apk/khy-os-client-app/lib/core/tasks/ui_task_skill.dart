// A successful task becomes a reusable "skill".
//
// We deliberately do NOT store raw taps as a macro: the screen changes, and
// replaying coordinates would be both brittle and unsafe. A skill stores the
// sentence, the apps the user authorised, and the acceptance criteria; running
// it observes the screen fresh and goes through the same safety/approval gate
// as a typed request. That is semantic replay, not action replay.

import 'dart:convert';

import 'package:crypto/crypto.dart';

import 'task_recording.dart';

class UiTaskSkill {
  const UiTaskSkill({
    required this.id,
    required this.goal,
    required this.appQuery,
    required this.allowedPackages,
    required this.acceptanceCriteria,
    required this.createdAtMs,
    this.lastRunAtMs,
    this.lastOutcome = '',
    this.runCount = 0,
  });

  final String id;
  final String goal;

  /// Package name or label used to pick the starting app. Empty = whatever is
  /// on screen when the skill starts.
  final String appQuery;
  final List<String> allowedPackages;
  final List<String> acceptanceCriteria;
  final int createdAtMs;
  final int? lastRunAtMs;
  final String lastOutcome;
  final int runCount;

  static const String selfPackage = 'com.khyos.khy_os_client';

  /// Builds a skill from a recording. Only a `done` recording qualifies — a
  /// partial/unknown run is not evidence that the path works.
  static UiTaskSkill? fromRecording(
    TaskRecording recording, {
    List<String> acceptanceCriteria = const <String>[],
  }) {
    if (recording.verdict != 'done') return null;
    final goal = recording.goal.trim();
    if (goal.isEmpty) return null;
    final packages = <String>{};
    for (final step in recording.steps) {
      final pkg = step.packageName.trim();
      if (pkg.isEmpty || pkg == selfPackage) continue;
      if (!packages.contains(pkg)) packages.add(pkg);
    }
    return UiTaskSkill(
      id: 'skill-${sha256.convert(utf8.encode(goal)).toString().substring(0, 16)}',
      goal: goal,
      appQuery: packages.isEmpty ? '' : packages.first,
      allowedPackages: List<String>.unmodifiable(packages),
      acceptanceCriteria: List<String>.unmodifiable(
        acceptanceCriteria.map((value) => value.trim()).where(
          (value) => value.isNotEmpty,
        ),
      ),
      createdAtMs: recording.endedAtMs ?? recording.startedAtMs,
    );
  }

  UiTaskSkill copyWith({
    String? appQuery,
    List<String>? allowedPackages,
    List<String>? acceptanceCriteria,
    int? lastRunAtMs,
    String? lastOutcome,
    int? runCount,
  }) => UiTaskSkill(
    id: id,
    goal: goal,
    appQuery: appQuery ?? this.appQuery,
    allowedPackages: allowedPackages ?? this.allowedPackages,
    acceptanceCriteria: acceptanceCriteria ?? this.acceptanceCriteria,
    createdAtMs: createdAtMs,
    lastRunAtMs: lastRunAtMs ?? this.lastRunAtMs,
    lastOutcome: lastOutcome ?? this.lastOutcome,
    runCount: runCount ?? this.runCount,
  );

  Map<String, dynamic> toJson() => <String, dynamic>{
    'id': id,
    'goal': goal,
    if (appQuery.isNotEmpty) 'app_query': appQuery,
    'allowed_packages': allowedPackages,
    if (acceptanceCriteria.isNotEmpty)
      'acceptance_criteria': acceptanceCriteria,
    'created_at_ms': createdAtMs,
    if (lastRunAtMs != null) 'last_run_at_ms': lastRunAtMs,
    if (lastOutcome.isNotEmpty) 'last_outcome': lastOutcome,
    'run_count': runCount,
  };

  static UiTaskSkill? fromJson(Object? raw) {
    if (raw is! Map) return null;
    final id = raw['id']?.toString() ?? '';
    final goal = raw['goal']?.toString() ?? '';
    final created = raw['created_at_ms'];
    if (id.isEmpty || goal.isEmpty || created is! int) return null;
    final packages = (raw['allowed_packages'] as List? ?? const [])
        .map((value) => '$value'.trim())
        .where((value) => value.isNotEmpty)
        .toList(growable: false);
    final criteria = (raw['acceptance_criteria'] as List? ?? const [])
        .map((value) => '$value'.trim())
        .where((value) => value.isNotEmpty)
        .toList(growable: false);
    return UiTaskSkill(
      id: id,
      goal: goal,
      appQuery: raw['app_query']?.toString() ?? '',
      allowedPackages: List<String>.unmodifiable(packages),
      acceptanceCriteria: List<String>.unmodifiable(criteria),
      createdAtMs: created,
      lastRunAtMs: raw['last_run_at_ms'] is int
          ? raw['last_run_at_ms'] as int
          : null,
      lastOutcome: raw['last_outcome']?.toString() ?? '',
      runCount: raw['run_count'] is int ? raw['run_count'] as int : 0,
    );
  }
}
