// Chat-to-overlay status bridge. The AI tab keeps its own execution loop; this
// adapter only projects that loop into the existing floating status controller.

import '../../core/agent/agent_loop.dart';
import 'floating_status_controller.dart';
import 'overlay_task_sink.dart';
import 'task_state.dart';

String _oneLine(String text, [int maxLen = 120]) {
  final value = text.replaceAll(RegExp(r'\s+'), ' ').trim();
  return value.length <= maxLen ? value : '${value.substring(0, maxLen)}…';
}

class ChatOverlayStatus {
  ChatOverlayStatus({
    required this.controller,
    String? taskId,
    this.origin = TaskEntrypoint.chat,
    this.conversationId,
    this.messageId,
    this.totalSteps = AgentLoop.maxSteps,
    this.terminalHold,
  }) : _taskId = taskId ?? 'chat-${DateTime.now().microsecondsSinceEpoch}';

  final FloatingStatusController controller;
  final String _taskId;
  final TaskEntrypoint origin;
  String? conversationId;
  final String? messageId;
  final int totalSteps;
  final Duration? terminalHold;

  bool _started = false;
  bool _finished = false;
  int _lastStepNo = 1;
  TaskRunIdentity? _identity;

  TaskRunIdentity? get identity => _identity;

  void remapConversation(String id) {
    if (_started && !_finished && id.isNotEmpty) conversationId = id;
  }

  void _safe(void Function() action) {
    try {
      action();
    } catch (_) {
      // Status projection must never interrupt the chat task.
    }
  }

  void start(String taskText) {
    if (_started || _finished) return;
    _started = true;
    _safe(() {
      _identity = controller.taskStarted(
        taskId: _taskId,
        source: TaskSource.local,
        origin: origin,
        conversationId: conversationId,
        messageId: messageId,
        totalSteps: totalSteps,
        lastAction: '开始执行（最多 $totalSteps 步）：${_oneLine(taskText, 60)}',
      );
    });
  }

  void modelRequest({required int stepNo, String? hint}) {
    _lastStepNo = stepNo;
    final identity = _identity;
    if (!_started || _finished || identity == null) return;
    _safe(
      () => controller.thinking(
        identity,
        hint: hint == null || hint.isEmpty
            ? '第 $stepNo/$totalSteps 步 · 分析下一步'
            : '第 $stepNo/$totalSteps 步 · ${_oneLine(hint)}',
      ),
    );
  }

  void approvalWaiting({required String toolName, required String target}) {
    final identity = _identity;
    if (!_started || _finished || identity == null) return;
    _safe(
      () => controller.approvalWaiting(
        identity: identity,
        tool: toolName,
        target: target,
      ),
    );
  }

  void approvalResolved() {
    final identity = _identity;
    if (!_started || _finished || identity == null) return;
    _safe(() => controller.approvalResolved(identity));
  }

  void toolStarted({
    required int stepNo,
    required String toolName,
    Map<String, dynamic> args = const {},
  }) {
    _lastStepNo = stepNo;
    final identity = _identity;
    if (!_started || _finished || identity == null) return;
    final target = toolName == 'wechat_send_file_transfer'
        ? '文件传输助手'
        : approvalTarget(args);
    _safe(
      () => controller.acting(
        identity: identity,
        stepNo: stepNo,
        lastAction:
            '第 $stepNo/$totalSteps 步 · 调用 $toolName'
            '${target.isEmpty ? '' : '（$target）'}',
      ),
    );
  }

  void toolProgress(String hint) {
    final identity = _identity;
    if (!_started || _finished || identity == null) return;
    _safe(
      () => controller.acting(
        identity: identity,
        stepNo: _lastStepNo,
        lastAction: '第 $_lastStepNo/$totalSteps 步 · ${_oneLine(hint)}',
      ),
    );
  }

  void toolFinished({
    required int stepNo,
    required String toolName,
    required bool success,
    String output = '',
  }) {
    final identity = _identity;
    if (!_started || _finished || identity == null) return;
    final label = success ? '已完成' : '失败';
    _safe(
      () => controller.reflecting(
        identity: identity,
        stepNo: stepNo,
        lastAction: '第 $stepNo/$totalSteps 步 · $toolName $label',
        stepText: '$toolName $label：${_oneLine(output)}',
      ),
    );
  }

  void finish({
    String? resultExcerpt,
    String? errorMessage,
    TaskPhase? outcome,
  }) {
    final identity = _identity;
    if (!_started || _finished || identity == null) return;
    _finished = true;
    _safe(
      () => controller.finish(
        identity,
        resultExcerpt: resultExcerpt,
        errorMessage: errorMessage,
        terminalPhase: outcome,
        conversationId: conversationId,
        terminalHold: terminalHold,
      ),
    );
  }
}
