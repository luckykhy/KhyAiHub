import 'dart:async';

import 'package:dio/dio.dart';

import '../services/amoo_stream_client.dart';
import 'amoo_artifact_importer.dart';
import 'task_completion_guard.dart';
import 'tool_verdict.dart';

typedef AmooNativeTransport = Future<Map<String, dynamic>> Function({
  required String baseUrl,
  required String apiKey,
  required Map<String, dynamic> body,
  required CancelToken cancelToken,
  void Function(Map<String, dynamic> event)? onEvent,
});

class AmooNativeToolSummary {
  const AmooNativeToolSummary(
    this.name, {
    this.callId = '',
    this.nativeOnly = false,
    this.receiptSummary = '',
    this.evidence = const NativeToolEvidence(
      verdict: NativeToolVerdict.pending,
      detail: 'Amoo 声称已执行，未回执',
    ),
  });

  final String name;
  final String callId;
  final bool nativeOnly;
  final String receiptSummary;
  final NativeToolEvidence evidence;

  AmooNativeToolSummary copyWith({NativeToolEvidence? evidence}) {
    return AmooNativeToolSummary(
      name,
      callId: callId,
      nativeOnly: nativeOnly,
      receiptSummary: receiptSummary,
      evidence: evidence ?? this.evidence,
    );
  }

  Map<String, dynamic> toJson() => <String, dynamic>{
        'name': name,
        'call_id': callId,
        'native_only': nativeOnly,
        'receipt_summary': receiptSummary,
        'verdict': evidence.verdict.name,
        'detail': evidence.detail,
      };
}

class AmooNativeTurnResult {
  const AmooNativeTurnResult({
    required this.text,
    required this.tools,
    required this.artifacts,
    required this.decision,
    this.runId = '',
    this.completion = const {},
    this.transportUnknown = false,
    this.errorMessage,
    this.importFailures = 0,
  });

  final String text;
  final List<AmooNativeToolSummary> tools;
  final List<AmooImportedArtifact> artifacts;
  final TaskCompletionDecision decision;
  final String runId;
  final Map<String, dynamic> completion;
  final bool transportUnknown;
  final String? errorMessage;
  final int importFailures;
}

/// Orchestrates one Amoo-native agent turn.
///
/// Native mode deliberately does not expose Flutter tools to the model. Amoo's
/// own agent executes its native tools; this runner only verifies the returned
/// evidence and decides whether the business task is actually complete.
class AmooNativeTurnRunner {
  AmooNativeTurnRunner({required this._transport, required this._importer});

  final AmooNativeTransport _transport;
  final AmooArtifactImporter _importer;

  static const _systemPrompt = '''
你是 Amoo 原生执行代理。用户要求创建、修改、生成或操作设备时，必须直接调用你的原生工具完成，不要只描述计划。
本轮要么给出真实工具结果，要么直说做不到；禁止“我已经把需求发出去了”“生成好直接发你”“稍后给你”这类无回执的完成表述。
如果任务需要文件，必须真正生成文件，并在最终回复中说明交付物。
不要把“我来做”“我会做”当成完成；只有工具执行成功或有真实结果后才能说已完成。
如果确实无需工具，直接给出完整、可交付的最终答复。
''';

  Future<AmooNativeTurnResult> run({
    required String baseUrl,
    required String apiKey,
    required String model,
    required String userText,
    required List<Map<String, dynamic>> history,
    required CancelToken cancelToken,
    void Function(String delta)? onTextDelta,
    void Function()? onTextReset,
    void Function(List<AmooNativeToolSummary> tools)? onNativeTools,
  }) async {
    var messages = <Map<String, dynamic>>[
      {'role': 'system', 'content': _systemPrompt},
      ...history,
      {'role': 'user', 'content': userText},
    ];
    var kickoffUsed = false;
    while (true) {
      final response = await _transport(
        baseUrl: baseUrl,
        apiKey: apiKey,
        body: {
          'model': model,
          'messages': messages,
          'stream': true,
          'amoo_execution_mode': 'native_agent',
        },
        cancelToken: cancelToken,
        onEvent: (event) {
          final choices = event['choices'];
          if (choices is! List || choices.isEmpty) return;
          final choice = choices.first;
          if (choice is! Map) return;
          final delta = choice['delta'] ?? choice['message'];
          if (delta is Map && delta['content'] is String) {
            final text = delta['content'] as String;
            if (text.isNotEmpty) onTextDelta?.call(text);
          }
        },
      );
      final parsed = _parseResponse(response);
      final importedBatch = await _importer.importAll(parsed.artifacts);
      final imported = importedBatch.items;
      final tools = _verifyPendingTools(parsed.tools, imported);
      if (tools.isNotEmpty) onNativeTools?.call(tools);
      final verifiedTools = tools.where((tool) => tool.evidence.verdict == NativeToolVerdict.verified).length;
      final pendingTools = tools.where((tool) => tool.evidence.verdict == NativeToolVerdict.pending).length;
      final failedTools = tools.where((tool) => tool.evidence.verdict == NativeToolVerdict.failed).length;
      final unresolved = parsed.unresolvedToolCalls > pendingTools
          ? parsed.unresolvedToolCalls
          : pendingTools;
      final evidence = TaskCompletionEvidence(
        resolvedToolCalls: parsed.resolvedToolCalls,
        successfulToolCalls: parsed.successfulToolCalls > verifiedTools
            ? parsed.successfulToolCalls
            : verifiedTools,
        verifiedArtifacts: importedBatch.verifiedCount,
        unresolvedToolCalls: unresolved,
        ambiguousEffect: unresolved > 0 || !importedBatch.ok,
        explicitFailure:
            failedTools > 0 && verifiedTools == 0 && importedBatch.verifiedCount == 0,
        kickoffUsed: kickoffUsed,
      );
      final decision = decideTaskCompletion(
        userText: userText,
        reply: parsed.text,
        evidence: evidence,
      );
      if (!decision.shouldKickoff) {
        return AmooNativeTurnResult(
          text: parsed.text,
          tools: tools,
          artifacts: imported,
          decision: decision,
          runId: parsed.runId,
          completion: parsed.completion,
          importFailures: importedBatch.failures.length,
        );
      }

      kickoffUsed = true;
      onTextReset?.call();
      messages = <Map<String, dynamic>>[
        ...messages,
        {'role': 'assistant', 'content': parsed.text},
        {
          'role': 'user',
          'content':
              '[SYSTEM 自驱启动] 上一轮只有计划或前言，没有真实执行证据。'
              '请立即调用原生工具完成用户任务；若确实无需工具，直接给出最终结果。'
              '不要重复描述你将要做什么。\n用户原始请求：$userText',
        },
      ];
    }
  }

  List<AmooNativeToolSummary> _verifyPendingTools(
    List<AmooNativeToolSummary> tools,
    List<AmooImportedArtifact> artifacts,
  ) {
    final verified = artifacts.where((item) => item.verified).toList();
    if (verified.isEmpty) return tools;
    final pendingCount = tools.where((tool) => tool.evidence.verdict == NativeToolVerdict.pending).length;
    return tools.map((tool) {
      if (tool.evidence.verdict != NativeToolVerdict.pending) return tool;
      final name = tool.name.toLowerCase();
      final imageTool = name.contains('image') || name.contains('img') || name.contains('photo') || name.contains('pic') || name.contains('text_to_image');
      final hasImage = verified.any((item) => item.mime.startsWith('image/'));
      final genericMatch = pendingCount == 1 || name.contains('task') || name.contains('create') || name.contains('write') || name.contains('edit');
      if (!(imageTool ? hasImage : genericMatch)) return tool;
      final artifact = imageTool
          ? verified.firstWhere((item) => item.mime.startsWith('image/'))
          : verified.first;
      return tool.copyWith(
        evidence: NativeToolEvidence(
          verdict: NativeToolVerdict.verified,
          detail: '本轮产物已落盘：${artifact.relativePath}',
        ),
      );
    }).toList();
  }

  _ParsedNativeResponse _parseResponse(Map<String, dynamic> response) {
    final choices = response['choices'];
    final choice = choices is List && choices.isNotEmpty ? choices.first : null;
    final message = choice is Map ? choice['message'] : null;
    final toolCalls = message is Map ? message['tool_calls'] : null;
    if (toolCalls is List && toolCalls.isNotEmpty) {
      throw const AmooStreamException('Amoo native 模式违规返回了 tool_calls');
    }
    final text = message is Map && message['content'] is String
        ? message['content'] as String
        : '';
    final rawArtifacts = response['amoo_artifacts'];
    final artifacts = rawArtifacts is List
        ? rawArtifacts.whereType<Map>().map(Map<String, dynamic>.from).toList()
        : <Map<String, dynamic>>[];
    final rawReceipts = response['amoo_tool_receipts'];
    final hasReceipts = rawReceipts is List && rawReceipts.isNotEmpty;
    final List<AmooNativeToolSummary> tools;
    if (hasReceipts) {
      tools = rawReceipts.whereType<Map>().map((raw) {
        final receipt = Map<String, dynamic>.from(raw);
        return AmooNativeToolSummary(
          '${receipt['name'] ?? ''}',
          callId: '${receipt['id'] ?? ''}',
          nativeOnly: receipt['native_only'] == true,
          receiptSummary: '${receipt['summary'] ?? ''}',
          evidence: NativeToolEvidence.fromReceipt(receipt),
        );
      }).where((tool) => tool.name.isNotEmpty).toList();
    } else {
      final rawTools = response['amoo_tools'] ?? response['amoo_tool_names'];
      tools = rawTools is List
          ? rawTools
              .whereType<String>()
              .where((name) => name.isNotEmpty)
              .map(AmooNativeToolSummary.new)
              .toList()
          : <AmooNativeToolSummary>[];
    }
    final rawCompletion = response['amoo_completion'];
    final completion = rawCompletion is Map
        ? Map<String, dynamic>.from(rawCompletion)
        : <String, dynamic>{};
    final unresolved = _int(completion['unresolved_tool_calls']);
    final failures = hasReceipts
        ? tools.where((tool) => tool.evidence.verdict == NativeToolVerdict.failed).length
        : _int(completion['tool_failures']);
    final unverified = _int(completion['unverified_tool_calls']);
    final total = _int(response['amoo_tool_call_count']);
    final resolved = total > unresolved ? total - unresolved : tools.length;
    final successful = resolved - failures - unverified;
    return _ParsedNativeResponse(
      text: text,
      tools: tools,
      artifacts: artifacts,
      runId: '${response['amoo_run_id'] ?? ''}',
      completion: completion,
      resolvedToolCalls: resolved < 0 ? 0 : resolved,
      successfulToolCalls: successful < 0 ? 0 : successful,
      unresolvedToolCalls: unresolved,
      toolFailures: failures,
    );
  }

  int _int(Object? value) => value is num ? value.toInt() : 0;
}

class _ParsedNativeResponse {
  const _ParsedNativeResponse({
    required this.text,
    required this.tools,
    required this.artifacts,
    required this.runId,
    required this.completion,
    required this.resolvedToolCalls,
    required this.successfulToolCalls,
    required this.unresolvedToolCalls,
    required this.toolFailures,
  });

  final String text;
  final List<AmooNativeToolSummary> tools;
  final List<Map<String, dynamic>> artifacts;
  final String runId;
  final Map<String, dynamic> completion;
  final int resolvedToolCalls;
  final int successfulToolCalls;
  final int unresolvedToolCalls;
  final int toolFailures;
}
