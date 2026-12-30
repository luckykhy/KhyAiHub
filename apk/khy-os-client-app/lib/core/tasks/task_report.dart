// Human-readable task report derived from a recording.
//
// The report is deliberately pure: it reads a TaskRecording and produces
// labels, counters and share text. It performs no IO, so the same object backs
// both the report sheet and the one-click share action.
//
// SHARE TEXT CARRIES NO SCREENSHOTS AND NO RAW MODEL OUTPUT. Screenshots stay
// local unless the user explicitly exports them; the report says so instead of
// silently attaching them. Free text is sanitized again here because a report
// may be built from a file edited outside the app.

import 'dart:convert';

import 'task_recording.dart';
import '../ui_agent/ui_report_sink.dart' show sanitizeUiReportText;

class TaskReport {
  const TaskReport(this.recording);

  final TaskRecording recording;

  String get verdictLabel => switch (recording.verdict) {
    'done' => '已完成',
    'partial' => '部分完成',
    'failed' => '失败',
    'unknown' => '结果未知',
    'cancelled' => '已取消',
    'needsUser' || 'needs_user' => '等待你处理',
    _ => '未结算',
  };

  String get goal => sanitizeUiReportText(recording.goal);

  int get actionCount => recording.actionCount;

  int get observeCount =>
      recording.steps.where((step) => step.kind == TaskRecordingKind.observe).length;

  int get verifiedCount => recording.steps
      .where((step) => step.verification?.state == 'verified')
      .length;

  int get contradictedCount => recording.steps
      .where((step) => step.verification?.state == 'contradicted')
      .length;

  int get screenshotCount => recording.steps
      .where((step) => step.screenshotPath != null)
      .length;

  int get modelCalls => recording.usage.modelCalls;

  int get totalTokens => recording.usage.totalTokens;

  String get durationLabel => _duration(recording.durationMs);

  String get firstFeedbackLabel =>
      recording.firstFeedbackAtMs == null ? '未记录' : _duration(recording.firstFeedbackMs);

  /// Every distinct verification evidence line, in step order, de-duplicated.
  List<String> get evidenceLines {
    final seen = <String>{};
    final out = <String>[];
    for (final step in recording.steps) {
      final verification = step.verification;
      if (verification == null) continue;
      for (final line in verification.evidence) {
        // Re-sanitize: a recording may have been edited outside the app (or
        // built in memory by a test), and share text must never leak a secret
        // that the recorder did not see.
        final safe = sanitizeUiReportText(line);
        if (safe.isNotEmpty && seen.add(safe)) out.add(safe);
      }
    }
    return List<String>.unmodifiable(out);
  }

  List<String> get unfinished => recording.unfinished;

  String get userAction => recording.userAction;

  /// One-click share text. Bounded to keep a system share sheet readable; the
  /// full step list remains in the replay screen.
  String shareText({int maxSteps = 8, bool includeScreenshots = false}) {
    final buffer = StringBuffer('【Khy 任务报告】\n');
    buffer.writeln('目标：${goal.isEmpty ? '（未记录）' : goal}');
    buffer.writeln('结果：$verdictLabel${recording.verdict.isEmpty ? '' : '（${recording.verdict}）'}');
    buffer.writeln(
      '耗时：$durationLabel · 动作 $actionCount 步 · 模型 $modelCalls 次 · 首响 $firstFeedbackLabel',
    );
    if (totalTokens > 0) {
      buffer.writeln(
        'Token：输入 ${recording.usage.promptTokens} / 输出 ${recording.usage.completionTokens}（合计 $totalTokens）',
      );
    }
    buffer.writeln('验证：$verifiedCount 步已核实 · $contradictedCount 步矛盾');
    final evidence = evidenceLines.take(4).toList(growable: false);
    if (evidence.isNotEmpty) {
      buffer.writeln('证据：${evidence.join('；')}');
    }
    if (recording.summary.trim().isNotEmpty) {
      buffer.writeln('摘要：${sanitizeUiReportText(recording.summary)}');
    }

    final actions = recording.steps
        .where((step) => step.kind == TaskRecordingKind.action)
        .toList(growable: false);
    if (actions.isNotEmpty) {
      buffer.writeln('过程：');
      final shown = actions.take(maxSteps).toList(growable: false);
      for (var i = 0; i < shown.length; i++) {
        final step = shown[i];
        final target = step.target.isEmpty ? '' : '「${step.target}」';
        final state = step.verification?.state;
        final suffix = state == null ? '' : ' → ${_stateLabel(state)}';
        buffer.writeln(
          '  ${i + 1}. ${step.actionKind ?? 'action'}$target$suffix',
        );
      }
      if (actions.length > maxSteps) {
        buffer.writeln('  …另 ${actions.length - maxSteps} 步');
      }
    } else {
      buffer.writeln('过程：未执行界面动作。');
    }

    if (unfinished.isNotEmpty) {
      buffer.writeln('未完成：${unfinished.map(sanitizeUiReportText).join('；')}');
    }
    if (userAction.isNotEmpty) {
      buffer.writeln('需要你：${sanitizeUiReportText(userAction)}');
    }
    buffer.writeln(
      includeScreenshots
          ? '（报告由本机生成；回放截图共 $screenshotCount 张，随报告一起分享。）'
          : '（报告由本机生成；回放截图共 $screenshotCount 张，默认不随报告分享。）',
    );
    return buffer.toString();
  }

  Map<String, dynamic> toJson() => <String, dynamic>{
    'task_id': recording.taskId,
    'run_id': recording.runId,
    'goal': goal,
    'verdict': recording.verdict,
    'summary': sanitizeUiReportText(recording.summary),
    'duration_ms': recording.durationMs,
    'first_feedback_ms': recording.firstFeedbackAtMs == null
        ? null
        : recording.firstFeedbackMs,
    'actions': actionCount,
    'observations': observeCount,
    'model_calls': modelCalls,
    'prompt_tokens': recording.usage.promptTokens,
    'completion_tokens': recording.usage.completionTokens,
    'total_tokens': totalTokens,
    'verified': verifiedCount,
    'contradicted': contradictedCount,
    'screenshots': screenshotCount,
    'evidence': evidenceLines,
    'unfinished': unfinished,
    'user_action': userAction,
    'artifacts': recording.artifacts,
    'steps': recording.steps.map((step) => step.toJson()).toList(growable: false),
  };

  String get json => jsonEncode(toJson());
}

String _stateLabel(String state) => switch (state) {
  'verified' => '已核实',
  'unverified' => '未核实',
  'contradicted' => '矛盾',
  'unknown' => '未知',
  _ => state,
};

String _duration(int ms) {
  if (ms <= 0) return '未记录';
  final seconds = (ms / 1000).round();
  if (seconds < 60) return '$seconds 秒';
  final minutes = seconds ~/ 60;
  final rest = seconds % 60;
  return '$minutes 分 ${rest.toString().padLeft(2, '0')} 秒';
}
