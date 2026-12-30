import 'package:dio/dio.dart';

import '../ui_agent/ui_agent_runner.dart';
import '../ui_agent/ui_models.dart';
import '../ui_agent/ui_report_sink.dart';
import 'tool_engine.dart';

/// Registers the generic UI-agent entry point. The runner owns the durable
/// task-scoped approval; the outer chat loop must not ask a redundant question.
ToolDef createUiAgentTool({
  required UiAgentRunner Function() runnerFactory,
  String Function()? sessionIdFactory,
  CancelToken? Function()? cancelTokenFactory,
}) => ToolDef(
  name: 'ui_agent',
  description:
      '执行跨 App、多步骤的通用 UI 任务。适用于需要观察界面、逐步操作并验收结果的任务；单个 App 的旧 a11y_* 组合应迁移到此工具。',
  permission: PermissionLevel.auto,
  tags: const <String>['ui', 'agent', 'device'],
  inputSchema: <String, dynamic>{
    'type': 'object',
    'additionalProperties': false,
    'properties': <String, dynamic>{
      'goal': <String, dynamic>{
        'type': 'string',
        'minLength': 1,
        'description': '要完成的用户目标',
      },
      'appQuery': <String, dynamic>{
        'type': 'string',
        'description': '目标应用名称或包名；省略时使用当前应用',
      },
      'allowedPackages': <String, dynamic>{
        'type': 'array',
        'items': <String, dynamic>{'type': 'string'},
        'description': '允许操作的 Android 包名',
      },
      'allowedDisplayIds': <String, dynamic>{
        'type': 'array',
        'items': <String, dynamic>{'type': 'integer', 'minimum': 0},
        'description': '允许操作的显示器 ID',
      },
      'acceptanceCriteria': <String, dynamic>{
        'type': 'array',
        'items': <String, dynamic>{'type': 'string'},
        'description': '可验证的验收条件，例如 text_contains:完成',
      },
      'maxSteps': <String, dynamic>{
        'type': 'integer',
        'minimum': 1,
        'maximum': 64,
        'default': 24,
      },
      'maxWrites': <String, dynamic>{
        'type': 'integer',
        'minimum': 0,
        'maximum': 32,
        'default': 8,
      },
      'recipeId': <String, dynamic>{
        'type': 'string',
        'description': '可选 UI recipe 标识',
      },
    },
    'required': <String>['goal'],
  },
  execute: (args) async {
    final verdict = UiAgentVerdict.unknown;
    try {
      final goal = _requiredString(args, 'goal');
      final maxSteps = _optionalInt(args, 'maxSteps', 24, min: 1, max: 64);
      final maxWrites = _optionalInt(args, 'maxWrites', 8, min: 0, max: 32);
      final spec = UiTaskSpec(
        goal: goal,
        recipeId: _optionalString(args, 'recipeId'),
        maxSteps: maxSteps,
        maxWrites: maxWrites,
      );
      final result = await runnerFactory().run(
        spec,
        sessionId: sessionIdFactory?.call() ?? _sessionId(args),
        appQuery: _optionalString(args, 'appQuery'),
        allowedPackages: _optionalStrings(args, 'allowedPackages'),
        allowedDisplayIds: _optionalInts(args, 'allowedDisplayIds'),
        acceptanceCriteria: _optionalStrings(args, 'acceptanceCriteria'),
        cancelToken: cancelTokenFactory?.call(),
      );
      final success = result.verdict == UiAgentVerdict.done;
      return ToolResult(
        success: success,
        output: result.report.summary,
        metadata: <String, dynamic>{
          'verdict': result.verdict.name,
          'steps': result.report.steps.length,
          'artifacts': result.report.artifacts,
          'needsUser': result.needsUser,
          'taskId': result.snapshot.taskId,
          'runId': result.snapshot.runId,
          'report': result.report.toJson(),
        },
      );
    } on Object catch (error) {
      return ToolResult(
        success: false,
        output: 'UI Agent 执行失败：${sanitizeUiReportText(error.toString())}',
        metadata: <String, dynamic>{
          'verdict': verdict.name,
          'steps': 0,
          'artifacts': const <Map<String, Object?>>[],
          'needsUser': false,
        },
      );
    }
  },
);

String _sessionId(Map<String, dynamic> args) {
  final value = args['sessionId'];
  return value is String && value.trim().isNotEmpty ? value.trim() : 'default';
}

String _requiredString(Map<String, dynamic> args, String key) {
  final value = args[key];
  if (value is! String || value.trim().isEmpty) {
    throw ArgumentError('$key is required');
  }
  return value.trim();
}

String? _optionalString(Map<String, dynamic> args, String key) {
  final value = args[key];
  if (value == null) return null;
  if (value is! String) throw ArgumentError('$key must be a string');
  final trimmed = value.trim();
  return trimmed.isEmpty ? null : trimmed;
}

int _optionalInt(
  Map<String, dynamic> args,
  String key,
  int fallback, {
  required int min,
  required int max,
}) {
  final value = args[key];
  if (value == null) return fallback;
  if (value is! int || value < min || value > max) {
    throw ArgumentError('$key must be an integer in $min..$max');
  }
  return value;
}

List<String>? _optionalStrings(Map<String, dynamic> args, String key) {
  final value = args[key];
  if (value == null) return null;
  if (value is! List || value.any((item) => item is! String)) {
    throw ArgumentError('$key must be a string array');
  }
  return value.cast<String>();
}

List<int>? _optionalInts(Map<String, dynamic> args, String key) {
  final value = args[key];
  if (value == null) return null;
  if (value is! List || value.any((item) => item is! int || item < 0)) {
    throw ArgumentError('$key must be a non-negative integer array');
  }
  return value.cast<int>();
}
