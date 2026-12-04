// Records one UI task as it runs: observations, actions, verifications and the
// final verdict. The runner calls this at four points; nothing else writes.
//
// WHY THE RECORDER IS SEPARATE FROM UiReportSink. The sink formats what the
// user sees live (and what the model receives). This recorder builds the
// durable history that survives settlement. One is presentation, the other is
// evidence; merging them would tempt the live path to keep playback state.
//
// EVERY METHOD IS FAIL-SOFT. A task that cannot write its replay must still
// finish its real work. Each persistence call is guarded and the recorder
// never throws into the runner.
//
// SCREENSHOT POLICY. A frame is captured at the first observation and before
// each non-wait action. Credential/payment screens get no frame and carry an
// explicit `sensitive` omission reason, so replay never silently implies a
// frame existed.

import 'dart:async';

import '../ui_agent/ui_models.dart';
import '../ui_agent/ui_report_sink.dart' show sanitizeUiReportText;
import 'task_recording.dart';
import 'task_recording_store.dart';
import 'ui_task_knowledge.dart' show extractSiteHost;

/// Captures one display and returns base64 JPEG, or null when unavailable.
typedef TaskRecordingCapture = Future<String?> Function(int displayId);

class TaskRecorder {
  TaskRecorder({
    required this.store,
    required this.taskId,
    required this.runId,
    required this.sessionId,
    required this.goal,
    TaskRecordingCapture? capture,
    DateTime Function()? clock,
    this.maxSteps = taskRecordingMaxSteps,
    this.onFinished,
  }) : _capture = capture,
       _clock = clock ?? DateTime.now,
       startedAtMs = (clock ?? DateTime.now)().millisecondsSinceEpoch;

  final TaskRecordingStore store;
  final String taskId;
  final String runId;
  final String sessionId;
  final String goal;
  final int startedAtMs;
  final int maxSteps;

  /// Called once with the sealed recording (after it is persisted). Used to
  /// feed the local knowledge/skill stores; must never throw into the task.
  final Future<void> Function(TaskRecording recording)? onFinished;

  final TaskRecordingCapture? _capture;
  final DateTime Function() _clock;
  final List<TaskRecordingStep> _steps = <TaskRecordingStep>[];
  TaskRecordingUsage _usage = const TaskRecordingUsage();
  int? _firstFeedbackAtMs;
  bool _finished = false;

  int get stepCount => _steps.length;
  bool get finished => _finished;
  bool get truncated => _steps.length >= maxSteps;

  List<TaskRecordingStep> get steps =>
      List<TaskRecordingStep>.unmodifiable(_steps);

  int _now() => _clock().millisecondsSinceEpoch;

  /// The first point the user could see progress. Zero when no progress was
  /// ever reported, never "now minus start" by default.
  void markFirstFeedback() {
    _firstFeedbackAtMs ??= _now();
  }

  void addUsage(TaskRecordingUsage usage) {
    _usage = _usage.plus(
      modelCalls: usage.modelCalls,
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      totalTokens: usage.totalTokens,
    );
  }

  /// Records a screen. [captureFrame] is true for the initial screen; action
  /// steps capture their own frame through [action].
  Future<void> observe(UiGraph graph, {bool captureFrame = false}) async {
    if (_finished || _steps.length >= maxSteps) return;
    final seq = _steps.length;
    final step = TaskRecordingStep(
      seq: seq,
      atMs: _now(),
      kind: TaskRecordingKind.observe,
      packageName: graph.packageName,
      displayId: graph.displayId,
      observationId: graph.observationId,
      observationDigest: graph.observation.screenshotDigest ?? '',
      siteHost: extractSiteHost(graph.observation.rawNodes),
    );
    _steps.add(step);
    if (captureFrame) {
      await _attachFrame(seq, graph);
    }
    await _persist();
  }

  /// Records one dispatched action and its pre-action screen. Called before
  /// delivery; the matching verification replaces the step's verification
  /// field via [verification].
  Future<void> action(UiActionPlan plan, UiGraph graph) async {
    if (_finished || _steps.length >= maxSteps) return;
    final seq = _steps.length;
    _steps.add(
      TaskRecordingStep(
        seq: seq,
        atMs: _now(),
        kind: TaskRecordingKind.action,
        actionKind: plan.kind.wire,
        target: sanitizeUiReportText(plan.target ?? ''),
        intent: sanitizeUiReportText(plan.intent),
        packageName: graph.packageName,
        displayId: graph.displayId,
        observationId: graph.observationId,
        observationDigest: graph.observation.screenshotDigest ?? '',
        siteHost: extractSiteHost(graph.observation.rawNodes),
      ),
    );
    if (plan.kind != UiActionKind.wait) {
      await _attachFrame(seq, graph);
    }
    await _persist();
  }

  /// Attaches the verification to the most recent action. A verification with
  /// no action (a completion request) becomes its own step so the evidence is
  /// never lost.
  Future<void> verification(UiActionResult result) async {
    if (_finished) return;
    final record = TaskRecordingVerification(
      state: result.state.name,
      evidence: taskRecordingEvidence(result),
      pendingEffect: result.evidence['pending_effect'] == true,
      acceptanceKnown: result.evidence['acceptance_known'] == true,
      acceptanceSatisfied: result.evidence['acceptance_satisfied'] == true,
    );
    final lastAction = _lastActionIndex();
    if (lastAction >= 0) {
      _steps[lastAction] = _steps[lastAction].copyWith(
        verification: record,
        durationMs: _now() - _steps[lastAction].atMs,
      );
    } else if (_steps.length < maxSteps) {
      _steps.add(
        TaskRecordingStep(
          seq: _steps.length,
          atMs: _now(),
          kind: TaskRecordingKind.verification,
          verification: record,
        ),
      );
    }
    await _persist();
  }

  /// Seals the recording. Idempotent: a second call is ignored so a settle
  /// retry cannot append a second terminal state.
  Future<void> finish({
    required String verdict,
    String summary = '',
    List<Map<String, Object?>> artifacts = const <Map<String, Object?>>[],
    List<String> unfinished = const <String>[],
    String userAction = '',
  }) async {
    if (_finished) return;
    _finished = true;
    try {
      final recording = TaskRecording(
        schemaVersion: taskRecordingSchemaVersion,
        taskId: taskId,
        runId: runId,
        sessionId: sessionId,
        goal: sanitizeUiReportText(goal),
        startedAtMs: startedAtMs,
        endedAtMs: _now(),
        verdict: verdict,
        summary: sanitizeUiReportText(summary),
        usage: _usage,
        firstFeedbackAtMs: _firstFeedbackAtMs,
        steps: List<TaskRecordingStep>.unmodifiable(_steps),
        artifacts: List<Map<String, Object?>>.unmodifiable(artifacts),
        unfinished: List<String>.unmodifiable(
          unfinished
              .map(sanitizeUiReportText)
              .where((value) => value.isNotEmpty),
        ),
        userAction: sanitizeUiReportText(userAction),
      );
      await store.save(recording);
      try {
        await onFinished?.call(recording);
      } on Object {
        // A knowledge write must never fail the task.
      }
    } catch (_) {
      // Recording is evidence, not the task. Never fail the task for it.
    }
  }

  int _lastActionIndex() {
    for (var i = _steps.length - 1; i >= 0; i--) {
      if (_steps[i].kind == TaskRecordingKind.action) return i;
    }
    return -1;
  }

  Future<void> _attachFrame(int seq, UiGraph graph) async {
    final capture = _capture;
    if (capture == null) return;
    if (!taskRecordingFrameAllowed(graph)) {
      _steps[seq] = _steps[seq].copyWith(
        screenshotOmittedReason: 'sensitive',
      );
      return;
    }
    try {
      final base64 = await capture(graph.displayId);
      if (base64 == null || base64.isEmpty) {
        _steps[seq] = _steps[seq].copyWith(
          screenshotOmittedReason: 'capture_failed',
        );
        return;
      }
      final relative = await store.saveFrame(
        taskId: taskId,
        seq: seq,
        base64Image: base64,
      );
      if (relative != null) {
        _steps[seq] = _steps[seq].copyWith(screenshotPath: relative);
      } else {
        _steps[seq] = _steps[seq].copyWith(
          screenshotOmittedReason: store.lastFrameError ?? 'unavailable',
        );
      }
    } catch (_) {
      _steps[seq] = _steps[seq].copyWith(
        screenshotOmittedReason: 'capture_failed',
      );
    }
  }

  /// Writes the current state. Fail-soft: a mid-task write failure only means
  /// the in-memory steps are not yet durable; [finish] writes once more.
  Future<void> _persist() async {
    try {
      await store.save(
        TaskRecording(
          schemaVersion: taskRecordingSchemaVersion,
          taskId: taskId,
          runId: runId,
          sessionId: sessionId,
          goal: sanitizeUiReportText(goal),
          startedAtMs: startedAtMs,
          usage: _usage,
          firstFeedbackAtMs: _firstFeedbackAtMs,
          steps: List<TaskRecordingStep>.unmodifiable(_steps),
        ),
      );
    } catch (_) {
      // See finish(): evidence never blocks the task.
    }
  }
}
