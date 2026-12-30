enum AgentStopReason {
  repeatedFailure,
  consecutiveFailures,
  noProgress,
  contextPressure;

  String get message => switch (this) {
    AgentStopReason.repeatedFailure => '同一工具以相同参数连续失败两次，已停止重试；请调整参数或拆分任务。',
    AgentStopReason.consecutiveFailures => '连续三轮工具执行失败，任务未完成；请检查权限、网络或改用其他方案。',
    AgentStopReason.noProgress => '连续四轮没有可验证的进展，任务未完成；请补充上下文或拆分任务。',
    AgentStopReason.contextPressure => '上下文已接近上限，继续执行可能截断；请压缩历史或新建会话后继续。',
  };
}

/// Execution has no fixed step ceiling. It continues until the model finishes
/// or one of these runtime guards fires. Zero is the wire sentinel for a
/// dynamic total, so progress surfaces show only the current step.
class AgentRunHealth {
  static const int dynamicTotalSteps = 0;
  static const int defaultContextWindowTokens = 16384;

  final Map<String, int> _failureCounts = <String, int>{};
  int _consecutiveFailureRounds = 0;
  int _noProgressRounds = 0;

  void recordRound({
    required bool verifiedProgress,
    List<String> failedSignatures = const [],
  }) {
    if (verifiedProgress) {
      _consecutiveFailureRounds = 0;
      _noProgressRounds = 0;
      _failureCounts.clear();
      return;
    }
    _noProgressRounds += 1;
    if (failedSignatures.isNotEmpty) _consecutiveFailureRounds += 1;
    for (final signature in failedSignatures) {
      _failureCounts[signature] = (_failureCounts[signature] ?? 0) + 1;
    }
  }

  AgentStopReason? check({int promptTokens = 0, int? contextWindowTokens}) {
    final window = contextWindowTokens ?? defaultContextWindowTokens;
    if (promptTokens > 0 && promptTokens / window >= 0.90) {
      return AgentStopReason.contextPressure;
    }
    if (_failureCounts.values.any((count) => count >= 2)) {
      return AgentStopReason.repeatedFailure;
    }
    if (_consecutiveFailureRounds >= 3) {
      return AgentStopReason.consecutiveFailures;
    }
    if (_noProgressRounds >= 4) {
      return AgentStopReason.noProgress;
    }
    return null;
  }
}
