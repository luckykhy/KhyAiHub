import 'dart:convert';

import '../agent/execution_log.dart';
import '../floating/chat_overlay_status.dart';
import '../floating/task_state.dart';
import 'ui_models.dart';

enum UiAgentVerdict { done, needsUser, unknown, cancelled, partial }

final class UiReportStep {
  const UiReportStep({
    required this.index,
    required this.action,
    required this.target,
    required this.verification,
    required this.evidence,
  });

  final int index;
  final String action;
  final String target;
  final String verification;
  final List<String> evidence;
}

/// Digest-only terminal report. Raw action text, credentials and model evidence
/// objects are deliberately not part of this type.
final class UiReport {
  const UiReport({
    required this.verdict,
    required this.summary,
    required this.steps,
    required this.evidence,
    required this.unfinished,
    required this.snapshot,
    this.userAction,
    this.artifacts = const <Map<String, Object?>>[],
  });

  final UiAgentVerdict verdict;
  final String summary;
  final List<UiReportStep> steps;
  final List<String> evidence;
  final List<String> unfinished;
  final TaskSnapshot snapshot;
  final String? userAction;
  final List<Map<String, Object?>> artifacts;

  bool get needsUser => verdict == UiAgentVerdict.needsUser;

  Map<String, dynamic> toJson() => <String, dynamic>{
    'verdict': verdict.name,
    'summary': summary,
    'steps': steps
        .map(
          (step) => <String, Object?>{
            'index': step.index,
            'action': step.action,
            'target': step.target,
            'verification': step.verification,
            'evidence': step.evidence,
          },
        )
        .toList(growable: false),
    'evidence': evidence,
    'unfinished': unfinished,
    'user_action': ?userAction,
    'artifacts': artifacts,
    'task_id': snapshot.taskId,
    'run_id': snapshot.runId,
    'phase': snapshot.phase.wire,
  };
}

final class UiReportSink {
  UiReportSink({
    ExecutionLog? executionLog,
    ChatOverlayStatus? overlay,
    void Function(UiReport report)? onTerminal,
    void Function(String message)? onProgress,
  }) : _executionLog = executionLog,
       _overlay = overlay,
       _onTerminal = onTerminal,
       _onProgress = onProgress;

  final ExecutionLog? _executionLog;
  final ChatOverlayStatus? _overlay;
  final void Function(UiReport report)? _onTerminal;
  final void Function(String message)? _onProgress;

  final List<UiReportStep> _steps = <UiReportStep>[];
  final List<String> _evidence = <String>[];

  int get stepCount => _steps.length;

  void progress(String message) {
    final safe = sanitizeUiReportText(message);
    if (safe.isEmpty) return;
    _onProgress?.call(safe);
    _overlay?.toolProgress(safe);
  }

  void action(UiActionPlan plan, UiGraph graph) {
    final target = plan.target ?? '';
    final args = <String, dynamic>{
      'kind': plan.kind.wire,
      if (target.isNotEmpty) 'target': target,
      'package': graph.packageName,
      'display_id': graph.displayId,
      'observation_id': graph.observationId,
    };
    final index = _executionLog?.addStep('ui.action', args) ?? _steps.length;
    _executionLog?.steps[index].start();
    _overlay?.toolStarted(
      stepNo: _steps.length + 1,
      toolName: 'ui_agent',
      args: args,
    );
  }

  void verification(UiActionResult result) {
    final reason = sanitizeUiReportText('${result.evidence['reason'] ?? ''}');
    if (reason.isNotEmpty) _evidence.add(reason);
    final state = result.state.name;
    final output = reason.isEmpty ? state : '$state：$reason';
    _overlay?.toolFinished(
      stepNo: _steps.length + 1,
      toolName: 'ui_agent',
      success: result.state == UiActionResultState.verified,
      output: output,
    );
  }

  void recordStep({
    required String action,
    required String target,
    required UiActionResult result,
  }) {
    final evidence = <String>[
      sanitizeUiReportText('${result.evidence['reason'] ?? ''}'),
      if (result.evidence['acceptance_known'] == true)
        '验收条件${result.evidence['acceptance_satisfied'] == true ? '已满足' : '未满足'}',
      if (result.evidence['pending_effect'] == true) '存在未决执行效果',
    ].where((value) => value.isNotEmpty).toList(growable: false);
    _steps.add(
      UiReportStep(
        index: _steps.length + 1,
        action: sanitizeUiReportText(action),
        target: sanitizeUiReportText(target),
        verification: result.state.name,
        evidence: evidence,
      ),
    );
    final log = _executionLog;
    final logStep = log == null || log.steps.isEmpty ? null : log.steps.last;
    if (logStep != null) {
      if (result.state == UiActionResultState.contradicted) {
        logStep.fail(evidence.join('；'));
      } else {
        logStep.complete(evidence.join('；'));
      }
    }
  }

  UiReport terminal({
    required UiAgentVerdict verdict,
    required TaskSnapshot snapshot,
    String? reason,
    String? userAction,
    List<String>? unfinished,
  }) {
    final safeReason = sanitizeUiReportText(reason ?? '');
    final safeUserAction = sanitizeUiReportText(userAction ?? '');
    final safeUnfinished = (unfinished ?? const <String>[])
        .map(sanitizeUiReportText)
        .where((value) => value.isNotEmpty)
        .toList(growable: false);
    final summary = buildUiSummary(
      verdict: verdict,
      steps: _steps,
      evidence: _evidence,
      unfinished: safeUnfinished,
      reason: safeReason,
      userAction: safeUserAction,
    );
    final report = UiReport(
      verdict: verdict,
      summary: summary,
      steps: List<UiReportStep>.unmodifiable(_steps),
      evidence: List<String>.unmodifiable(_evidence),
      unfinished: safeUnfinished,
      snapshot: snapshot,
      userAction: safeUserAction.isEmpty ? null : safeUserAction,
    );
    _onTerminal?.call(report);
    return report;
  }
}

String buildUiSummary({
  required UiAgentVerdict verdict,
  required List<UiReportStep> steps,
  required List<String> evidence,
  required List<String> unfinished,
  String reason = '',
  String userAction = '',
}) {
  final title = switch (verdict) {
    UiAgentVerdict.done => 'UI 任务已完成',
    UiAgentVerdict.needsUser => 'UI 任务需要你处理',
    UiAgentVerdict.cancelled => 'UI 任务已取消',
    UiAgentVerdict.partial => 'UI 任务部分完成',
    UiAgentVerdict.unknown => 'UI 任务结果未知',
  };
  final buffer = StringBuffer(title);
  if (steps.isNotEmpty) {
    buffer.writeln();
    buffer.write('已完成 ${steps.length} 个动作：');
    buffer.write(
      steps
          .take(8)
          .map(
            (step) =>
                '${step.index}. ${step.action}${step.target.isEmpty ? '' : '（${step.target}）'}',
          )
          .join('；'),
    );
    if (steps.length > 8) buffer.write('；另 ${steps.length - 8} 步');
    buffer.write('。');
  } else {
    buffer.writeln();
    buffer.write('未执行界面动作。');
  }
  if (evidence.isNotEmpty) {
    buffer.writeln();
    buffer.write('验证证据：${evidence.take(4).join('；')}。');
  }
  if (unfinished.isNotEmpty) {
    buffer.writeln();
    buffer.write('未完成：${unfinished.join('；')}。');
  }
  if (reason.isNotEmpty) {
    buffer.writeln();
    buffer.write('原因：$reason');
  }
  if (userAction.isNotEmpty) {
    buffer.writeln();
    buffer.write('需要你：$userAction');
  }
  return buffer.toString();
}

/// Best-effort redaction for human-visible diagnostics. Structured secrets never
/// enter reports in the first place; this is a second line of defense for model
/// prose that repeats a password, OTP or token.
String sanitizeUiReportText(String input) {
  var value = input.replaceAll(RegExp(r'\s+'), ' ').trim();
  value = value.replaceAllMapped(
    RegExp(
      r'''(password|passwd|pwd|otp|token|secret|api[_-]?key)(\s*[:=]\s*)([^\s,;，；]+)''',
      caseSensitive: false,
    ),
    (match) => '${match[1]}${match[2]}[已隐藏]',
  );
  value = value.replaceAllMapped(RegExp(r'(?<!\d)\d{6}(?!\d)'), (_) => '[已隐藏]');
  return value;
}

String uiReportJson(UiReport report) => jsonEncode(report.toJson());
