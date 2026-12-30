// Task recording models — the durable, replayable account of one UI task.
//
// WHY A SEPARATE MODEL FROM TaskSnapshot. TaskSnapshot answers "where is the
// task now"; it is a projection, overwritten in place, and carries no history.
// A recording answers "what did the agent see and do, step by step" and must
// survive settlement so the user can replay it. Mixing the two would force
// every status consumer to carry a step list it never reads.
//
// WHY SCREENSHOTS ARE OPTIONAL AND SENSITIVE SCREENS ARE SKIPPED. The recording
// is local-only, but a password/OTP/payment screen is exactly the one frame a
// user would least want written to disk. The recorder therefore drops the frame
// and records the reason; replay stays honest about the missing image.
//
// Pure model + pure helpers: no IO, no clocks, no Flutter imports. The store
// and recorder own those.

import 'dart:convert';

import '../ui_agent/ui_models.dart';
import '../ui_agent/ui_report_sink.dart' show sanitizeUiReportText;

/// Bump when the on-disk shape changes. Readers refuse newer versions instead
/// of guessing at fields they do not understand.
const int taskRecordingSchemaVersion = 1;

/// Hard caps. A task is bounded at 64 actions by the UI tool schema; frames
/// are the expensive part, so they get their own tighter budget.
const int taskRecordingMaxSteps = 128;
const int taskRecordingMaxFrames = 24;
const int taskRecordingMaxFrameBytes = 640 * 1024;
const int taskRecordingMaxTotalFrameBytes = 8 * 1024 * 1024;

/// One recorded phase of a task.
enum TaskRecordingKind { observe, action, verification, finish }

/// The outcome attached to a verification step.
class TaskRecordingVerification {
  const TaskRecordingVerification({
    required this.state,
    this.evidence = const <String>[],
    this.pendingEffect = false,
    this.acceptanceKnown = false,
    this.acceptanceSatisfied = false,
  });

  final String state;
  final List<String> evidence;
  final bool pendingEffect;
  final bool acceptanceKnown;
  final bool acceptanceSatisfied;

  Map<String, dynamic> toJson() => <String, dynamic>{
    'state': state,
    if (evidence.isNotEmpty) 'evidence': evidence,
    if (pendingEffect) 'pending_effect': true,
    if (acceptanceKnown) 'acceptance_known': true,
    if (acceptanceKnown) 'acceptance_satisfied': acceptanceSatisfied,
  };

  static TaskRecordingVerification? fromJson(Object? raw) {
    if (raw is! Map) return null;
    final state = raw['state']?.toString() ?? '';
    if (state.isEmpty) return null;
    final evidence = <String>[];
    final rawEvidence = raw['evidence'];
    if (rawEvidence is List) {
      for (final item in rawEvidence) {
        final text = sanitizeUiReportText(item?.toString() ?? '');
        if (text.isNotEmpty) evidence.add(text);
      }
    }
    return TaskRecordingVerification(
      state: state,
      evidence: List<String>.unmodifiable(evidence),
      pendingEffect: raw['pending_effect'] == true,
      acceptanceKnown: raw['acceptance_known'] == true,
      acceptanceSatisfied: raw['acceptance_satisfied'] == true,
    );
  }
}

/// One step in the recording. [seq] is 0-based and equals the position in
/// `TaskRecording.steps`; it is written into the frame filename so a screenshot
/// can always be matched back to its step even if the JSON is edited by hand.
class TaskRecordingStep {
  const TaskRecordingStep({
    required this.seq,
    required this.atMs,
    required this.kind,
    this.actionKind,
    this.target = '',
    this.intent = '',
    this.packageName = '',
    this.displayId = -1,
    this.observationId = '',
    this.observationDigest = '',
    this.siteHost = '',
    this.screenshotPath,
    this.screenshotOmittedReason,
    this.verification,
    this.durationMs = 0,
  });

  final int seq;
  final int atMs;
  final TaskRecordingKind kind;
  final String? actionKind;
  final String target;
  final String intent;
  final String packageName;
  final int displayId;
  final String observationId;
  final String observationDigest;

  /// Host visible on screen (browser address bar / page text), when any.
  /// Empty means no URL was observable; knowledge must not invent one.
  final String siteHost;
  final String? screenshotPath;

  /// Why a frame the step expected is absent: `sensitive`, `capture_failed`,
  /// `too_large`, `budget`, `unavailable`. Null means either a frame exists or
  /// no frame was requested for this step.
  final String? screenshotOmittedReason;
  final TaskRecordingVerification? verification;
  final int durationMs;

  TaskRecordingStep copyWith({
    TaskRecordingVerification? verification,
    int? durationMs,
    String? screenshotPath,
    String? screenshotOmittedReason,
  }) => TaskRecordingStep(
    seq: seq,
    atMs: atMs,
    kind: kind,
    actionKind: actionKind,
    target: target,
    intent: intent,
    packageName: packageName,
    displayId: displayId,
    observationId: observationId,
    observationDigest: observationDigest,
    siteHost: siteHost,
    screenshotPath: screenshotPath ?? this.screenshotPath,
    screenshotOmittedReason:
        screenshotOmittedReason ?? this.screenshotOmittedReason,
    verification: verification ?? this.verification,
    durationMs: durationMs ?? this.durationMs,
  );

  Map<String, dynamic> toJson() => <String, dynamic>{
    'seq': seq,
    'at_ms': atMs,
    'kind': kind.name,
    if (actionKind != null) 'action_kind': actionKind,
    if (target.isNotEmpty) 'target': target,
    if (intent.isNotEmpty) 'intent': intent,
    if (packageName.isNotEmpty) 'package': packageName,
    if (displayId >= 0) 'display_id': displayId,
    if (observationId.isNotEmpty) 'observation_id': observationId,
    if (observationDigest.isNotEmpty) 'observation_digest': observationDigest,
    if (siteHost.isNotEmpty) 'site_host': siteHost,
    if (screenshotPath != null) 'screenshot': screenshotPath,
    if (screenshotOmittedReason != null)
      'screenshot_omitted': screenshotOmittedReason,
    if (verification != null) 'verification': verification!.toJson(),
    if (durationMs > 0) 'duration_ms': durationMs,
  };

  static TaskRecordingStep? fromJson(Object? raw) {
    if (raw is! Map) return null;
    final seq = raw['seq'];
    final atMs = raw['at_ms'];
    if (seq is! int || atMs is! int) return null;
    final kind = TaskRecordingKind.values.firstWhere(
      (value) => value.name == raw['kind'],
      orElse: () => TaskRecordingKind.observe,
    );
    return TaskRecordingStep(
      seq: seq,
      atMs: atMs,
      kind: kind,
      actionKind: raw['action_kind']?.toString(),
      target: raw['target']?.toString() ?? '',
      intent: raw['intent']?.toString() ?? '',
      packageName: raw['package']?.toString() ?? '',
      displayId: raw['display_id'] is int ? raw['display_id'] as int : -1,
      observationId: raw['observation_id']?.toString() ?? '',
      observationDigest: raw['observation_digest']?.toString() ?? '',
      siteHost: raw['site_host']?.toString() ?? '',
      screenshotPath: raw['screenshot']?.toString(),
      screenshotOmittedReason: raw['screenshot_omitted']?.toString(),
      verification: TaskRecordingVerification.fromJson(raw['verification']),
      durationMs: raw['duration_ms'] is int ? raw['duration_ms'] as int : 0,
    );
  }
}

/// Counters the runner accumulates while the task runs. Kept separate from the
/// steps so a report can be built without walking every step.
class TaskRecordingUsage {
  const TaskRecordingUsage({
    this.modelCalls = 0,
    this.promptTokens = 0,
    this.completionTokens = 0,
    this.totalTokens = 0,
  });

  final int modelCalls;
  final int promptTokens;
  final int completionTokens;
  final int totalTokens;

  TaskRecordingUsage plus({
    int modelCalls = 0,
    int promptTokens = 0,
    int completionTokens = 0,
    int totalTokens = 0,
  }) => TaskRecordingUsage(
    modelCalls: this.modelCalls + modelCalls,
    promptTokens: this.promptTokens + promptTokens,
    completionTokens: this.completionTokens + completionTokens,
    totalTokens: this.totalTokens + totalTokens,
  );

  Map<String, dynamic> toJson() => <String, dynamic>{
    if (modelCalls > 0) 'model_calls': modelCalls,
    if (promptTokens > 0) 'prompt_tokens': promptTokens,
    if (completionTokens > 0) 'completion_tokens': completionTokens,
    if (totalTokens > 0) 'total_tokens': totalTokens,
  };

  static TaskRecordingUsage fromJson(Object? raw) {
    if (raw is! Map) return const TaskRecordingUsage();
    int read(String key) => raw[key] is int ? raw[key] as int : 0;
    return TaskRecordingUsage(
      modelCalls: read('model_calls'),
      promptTokens: read('prompt_tokens'),
      completionTokens: read('completion_tokens'),
      totalTokens: read('total_tokens'),
    );
  }
}

/// The whole recording for one task run.
class TaskRecording {
  const TaskRecording({
    required this.schemaVersion,
    required this.taskId,
    required this.runId,
    required this.sessionId,
    required this.goal,
    required this.startedAtMs,
    this.endedAtMs,
    this.verdict = '',
    this.summary = '',
    this.usage = const TaskRecordingUsage(),
    this.firstFeedbackAtMs,
    this.steps = const <TaskRecordingStep>[],
    this.artifacts = const <Map<String, Object?>>[],
    this.unfinished = const <String>[],
    this.userAction = '',
  });

  final int schemaVersion;
  final String taskId;
  final String runId;
  final String sessionId;
  final String goal;
  final int startedAtMs;
  final int? endedAtMs;
  final String verdict;
  final String summary;
  final TaskRecordingUsage usage;
  final int? firstFeedbackAtMs;
  final List<TaskRecordingStep> steps;
  final List<Map<String, Object?>> artifacts;

  /// What the run explicitly left undone, and what the user was asked to do.
  /// Both are already sanitized by the recorder; empty means "none recorded",
  /// not "provably nothing remained".
  final List<String> unfinished;
  final String userAction;

  bool get isFinished => endedAtMs != null && verdict.isNotEmpty;

  int get durationMs =>
      endedAtMs == null ? 0 : (endedAtMs! - startedAtMs).clamp(0, 1 << 31);

  int get firstFeedbackMs => firstFeedbackAtMs == null
      ? 0
      : (firstFeedbackAtMs! - startedAtMs).clamp(0, 1 << 31);

  int get actionCount =>
      steps.where((step) => step.kind == TaskRecordingKind.action).length;

  TaskRecording copyWith({
    int? endedAtMs,
    String? verdict,
    String? summary,
    TaskRecordingUsage? usage,
    int? firstFeedbackAtMs,
    List<TaskRecordingStep>? steps,
    List<Map<String, Object?>>? artifacts,
    List<String>? unfinished,
    String? userAction,
  }) => TaskRecording(
    schemaVersion: schemaVersion,
    taskId: taskId,
    runId: runId,
    sessionId: sessionId,
    goal: goal,
    startedAtMs: startedAtMs,
    endedAtMs: endedAtMs ?? this.endedAtMs,
    verdict: verdict ?? this.verdict,
    summary: summary ?? this.summary,
    usage: usage ?? this.usage,
    firstFeedbackAtMs: firstFeedbackAtMs ?? this.firstFeedbackAtMs,
    steps: steps ?? this.steps,
    artifacts: artifacts ?? this.artifacts,
    unfinished: unfinished ?? this.unfinished,
    userAction: userAction ?? this.userAction,
  );

  Map<String, dynamic> toJson() => <String, dynamic>{
    'schema_version': schemaVersion,
    'task_id': taskId,
    'run_id': runId,
    'session_id': sessionId,
    'goal': goal,
    'started_at_ms': startedAtMs,
    if (endedAtMs != null) 'ended_at_ms': endedAtMs,
    if (verdict.isNotEmpty) 'verdict': verdict,
    if (summary.isNotEmpty) 'summary': summary,
    'usage': usage.toJson(),
    if (firstFeedbackAtMs != null) 'first_feedback_at_ms': firstFeedbackAtMs,
    'steps': steps.map((step) => step.toJson()).toList(growable: false),
    if (artifacts.isNotEmpty) 'artifacts': artifacts,
    if (unfinished.isNotEmpty) 'unfinished': unfinished,
    if (userAction.isNotEmpty) 'user_action': userAction,
  };

  String toJsonString() => jsonEncode(toJson());

  /// Reads a recording, returning null for anything malformed or from a newer
  /// schema. A corrupt file must read as "no recording", never as a half task.
  static TaskRecording? fromJson(Object? raw) {
    if (raw is! Map) return null;
    final version = raw['schema_version'];
    if (version is! int || version != taskRecordingSchemaVersion) return null;
    final taskId = raw['task_id']?.toString() ?? '';
    final runId = raw['run_id']?.toString() ?? '';
    final startedAtMs = raw['started_at_ms'];
    if (taskId.isEmpty || startedAtMs is! int) return null;
    final steps = <TaskRecordingStep>[];
    final rawSteps = raw['steps'];
    if (rawSteps is List) {
      for (final item in rawSteps) {
        final step = TaskRecordingStep.fromJson(item);
        if (step != null) steps.add(step);
      }
    }
    steps.sort((a, b) => a.seq.compareTo(b.seq));
    final artifacts = <Map<String, Object?>>[];
    final rawArtifacts = raw['artifacts'];
    if (rawArtifacts is List) {
      for (final item in rawArtifacts) {
        if (item is Map) {
          artifacts.add(Map<String, Object?>.from(item));
        }
      }
    }
    return TaskRecording(
      schemaVersion: version,
      taskId: taskId,
      runId: runId,
      sessionId: raw['session_id']?.toString() ?? '',
      goal: raw['goal']?.toString() ?? '',
      startedAtMs: startedAtMs,
      endedAtMs: raw['ended_at_ms'] is int
          ? raw['ended_at_ms'] as int
          : null,
      verdict: raw['verdict']?.toString() ?? '',
      summary: sanitizeUiReportText(raw['summary']?.toString() ?? ''),
      usage: TaskRecordingUsage.fromJson(raw['usage']),
      firstFeedbackAtMs: raw['first_feedback_at_ms'] is int
          ? raw['first_feedback_at_ms'] as int
          : null,
      steps: List<TaskRecordingStep>.unmodifiable(steps),
      artifacts: List<Map<String, Object?>>.unmodifiable(artifacts),
      unfinished: List<String>.unmodifiable(
        (raw['unfinished'] is List ? raw['unfinished'] as List : const [])
            .map((item) => sanitizeUiReportText(item?.toString() ?? ''))
            .where((item) => item.isNotEmpty),
      ),
      userAction: sanitizeUiReportText(raw['user_action']?.toString() ?? ''),
    );
  }
}

/// Whether a graph's frame may be persisted. Only credential/payment screens
/// are refused; a login page without a password field is still recorded (the
/// safety layer, not the recorder, decides whether an action is allowed).
bool taskRecordingFrameAllowed(UiGraph graph) {
  if (graph.risks.contains(UiRisk.password) ||
      graph.risks.contains(UiRisk.otp) ||
      graph.risks.contains(UiRisk.payment)) {
    return false;
  }
  for (final candidate in graph.candidates) {
    if (candidate.risk.contains(UiRisk.password) ||
        candidate.risk.contains(UiRisk.otp)) {
      return false;
    }
  }
  return true;
}

/// Sanitized one-line evidence for a verification result.
List<String> taskRecordingEvidence(UiActionResult result) {
  final out = <String>[];
  final reason = sanitizeUiReportText('${result.evidence['reason'] ?? ''}');
  if (reason.isNotEmpty) out.add(reason);
  if (result.evidence['acceptance_known'] == true) {
    out.add(
      '验收条件${result.evidence['acceptance_satisfied'] == true ? '已满足' : '未满足'}',
    );
  }
  if (result.evidence['pending_effect'] == true) out.add('存在未决执行效果');
  return List<String>.unmodifiable(out);
}
