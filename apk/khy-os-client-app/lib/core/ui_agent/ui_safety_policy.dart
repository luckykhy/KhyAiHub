import 'ui_graph_builder.dart';
import 'ui_models.dart';
import 'ui_risk_policy.dart';

/// External state that cannot be inferred safely from a UI tree.
class UiSafetyState {
  final bool keyguardLocked;
  final bool screenLocked;
  final bool cancelled;
  final bool unknownEffect;
  final bool reobservationRequired;
  final int stepsUsed;
  final int writesUsed;
  final DateTime? now;

  const UiSafetyState({
    this.keyguardLocked = false,
    this.screenLocked = false,
    this.cancelled = false,
    this.unknownEffect = false,
    this.reobservationRequired = false,
    this.stepsUsed = 0,
    this.writesUsed = 0,
    this.now,
  });
}

enum UiSafetyOutcome { allowed, requiresApproval, hardStop, reobserve }

class UiSafetyDecision {
  final UiSafetyOutcome outcome;
  final String reason;

  const UiSafetyDecision(this.outcome, this.reason);

  bool get allowed => outcome == UiSafetyOutcome.allowed;
  bool get requiresApproval => outcome == UiSafetyOutcome.requiresApproval;
  bool get hardStop => outcome == UiSafetyOutcome.hardStop;
  bool get reobserve => outcome == UiSafetyOutcome.reobserve;
}

/// The single policy authority for UI actions.
///
/// Recipes provide preferences and adapters provide observations/receipts. Neither
/// can weaken or bypass this evaluation.
UiSafetyDecision evaluate(
  UiTaskSpec task,
  UiAuthorizationEnvelope authorization,
  UiGraph graph,
  UiActionPlan plan, {
  UiSafetyState state = const UiSafetyState(),
}) {
  if (state.cancelled) {
    return const UiSafetyDecision(UiSafetyOutcome.hardStop, '任务已取消。');
  }
  if (state.unknownEffect) {
    return const UiSafetyDecision(UiSafetyOutcome.hardStop, '存在未确认的执行效果，必须停止。');
  }
  if (state.keyguardLocked) {
    return const UiSafetyDecision(UiSafetyOutcome.hardStop, '键盘锁已锁定，禁止 UI 操作。');
  }
  if (state.screenLocked) {
    return const UiSafetyDecision(UiSafetyOutcome.hardStop, '屏幕已锁定，禁止 UI 操作。');
  }
  if (state.reobservationRequired) {
    return const UiSafetyDecision(UiSafetyOutcome.reobserve, '外部状态要求重新观察界面。');
  }

  final now = state.now ?? DateTime.now();
  if (!authorization.expiresAt.isAfter(now)) {
    return const UiSafetyDecision(UiSafetyOutcome.hardStop, '授权已过期。');
  }
  if (authorization.id.trim().isEmpty) {
    return const UiSafetyDecision(UiSafetyOutcome.hardStop, '授权缺少任务或运行标识。');
  }
  if (authorization.policyVersion != task.policyVersion ||
      authorization.policyVersion != uiPolicyVersionV1) {
    return const UiSafetyDecision(UiSafetyOutcome.hardStop, '策略版本不匹配。');
  }
  if (authorization.goalDigest != uiGoalDigest(task.goal)) {
    return const UiSafetyDecision(UiSafetyOutcome.hardStop, '授权与任务目标摘要不匹配。');
  }
  if (task.maxSteps <= 0 ||
      task.maxWrites < 0 ||
      authorization.maxSteps <= 0 ||
      authorization.maxWrites < 0) {
    return const UiSafetyDecision(UiSafetyOutcome.hardStop, '任务或授权步数/写入上限非法。');
  }

  final maxSteps = task.maxSteps < authorization.maxSteps
      ? task.maxSteps
      : authorization.maxSteps;
  final maxWrites = task.maxWrites < authorization.maxWrites
      ? task.maxWrites
      : authorization.maxWrites;
  if (state.stepsUsed >= maxSteps) {
    return const UiSafetyDecision(UiSafetyOutcome.hardStop, '已达到授权步数上限。');
  }
  if (plan.kind == UiActionKind.setText && state.writesUsed >= maxWrites) {
    return const UiSafetyDecision(UiSafetyOutcome.hardStop, '已达到授权写入上限。');
  }
  if (authorization.allowedActionKinds.isEmpty ||
      !authorization.allowedActionKinds.contains(plan.kind)) {
    return const UiSafetyDecision(UiSafetyOutcome.hardStop, '授权不允许此动作类型。');
  }

  if (plan.observationId != graph.observation.id) {
    return const UiSafetyDecision(
      UiSafetyOutcome.reobserve,
      '动作绑定的是旧观察，必须重新观察。',
    );
  }
  if (!graph.observation.windowActive || !graph.observation.windowFocused) {
    return const UiSafetyDecision(UiSafetyOutcome.hardStop, '目标窗口不处于活动且聚焦状态。');
  }
  if (task.allowedDisplayIds.isEmpty ||
      authorization.allowedDisplayIds.isEmpty ||
      !task.allowedDisplayIds.contains(graph.observation.displayId) ||
      !authorization.allowedDisplayIds.contains(graph.observation.displayId)) {
    return const UiSafetyDecision(UiSafetyOutcome.hardStop, '当前显示屏不在授权范围内。');
  }

  if (plan.kind == UiActionKind.launchApp) {
    final query = plan.appQuery?.trim() ?? '';
    if (query.isEmpty) {
      return const UiSafetyDecision(UiSafetyOutcome.hardStop, '启动动作缺少应用查询。');
    }
    if (!_looksLikePackageName(query) ||
        !task.allowedPackages.contains(query) ||
        !authorization.allowedPackages.contains(query)) {
      return const UiSafetyDecision(
        UiSafetyOutcome.reobserve,
        '启动目标尚未解析为授权包名。',
      );
    }
  } else {
    if (task.allowedPackages.isEmpty ||
        authorization.allowedPackages.isEmpty ||
        !task.allowedPackages.contains(graph.observation.packageName) ||
        !authorization.allowedPackages.contains(
          graph.observation.packageName,
        )) {
      return const UiSafetyDecision(UiSafetyOutcome.hardStop, '当前应用包名不在授权范围内。');
    }
  }

  if (graph.risks.contains(UiRisk.systemWindow) ||
      UiRiskPolicy.current.hardStopPackages.contains(graph.observation.packageName)) {
    return const UiSafetyDecision(UiSafetyOutcome.hardStop, '当前观察包含系统窗口。');
  }

  final candidate = plan.target == null
      ? null
      : resolveTarget(graph, plan.target!);
  if (plan.target != null && candidate == null) {
    return const UiSafetyDecision(UiSafetyOutcome.reobserve, '动作目标已不在当前观察图中。');
  }
  if (candidate != null) {
    final semantics = <String>[
      candidate.role,
      candidate.label,
      if (candidate.state['text'] is String) candidate.state['text'] as String,
    ].join(' ');
    if (candidate.risk.contains(UiRisk.password) ||
        candidate.risk.contains(UiRisk.otp) ||
        UiRiskPolicy.current.containsHardStopKeyword(semantics)) {
      return const UiSafetyDecision(
        UiSafetyOutcome.hardStop,
        '禁止操作密码或验证码等敏感字段。',
      );
    }
    if (candidate.risk.contains(UiRisk.systemWindow)) {
      return const UiSafetyDecision(UiSafetyOutcome.hardStop, '禁止操作系统窗口。');
    }
  }

  if (graph.truncated) {
    return const UiSafetyDecision(
      UiSafetyOutcome.reobserve,
      '当前图被截断，必须重新观察以补全上下文。',
    );
  }

  if (candidate != null) {
    final requiredCapability = _requiredCapability(plan.kind);
    if (requiredCapability != null &&
        !candidate.capabilities.contains(requiredCapability)) {
      return const UiSafetyDecision(UiSafetyOutcome.reobserve, '目标能力与当前观察不一致。');
    }
  }

  if (_isHighRisk(task, candidate, plan)) {
    return const UiSafetyDecision(
      UiSafetyOutcome.requiresApproval,
      '动作涉及支付、登录或高影响操作，需要用户确认。',
    );
  }
  return const UiSafetyDecision(UiSafetyOutcome.allowed, '动作符合当前授权与安全策略。');
}

/// Descriptive alias for callers that prefer a namespaced function name.
UiSafetyDecision evaluateUiSafety(
  UiTaskSpec task,
  UiAuthorizationEnvelope authorization,
  UiGraph graph,
  UiActionPlan plan, {
  UiSafetyState state = const UiSafetyState(),
}) => evaluate(task, authorization, graph, plan, state: state);

UiCapability? _requiredCapability(UiActionKind kind) => switch (kind) {
  UiActionKind.click => UiCapability.click,
  UiActionKind.longClick => UiCapability.longClick,
  UiActionKind.setText => UiCapability.setText,
  UiActionKind.scroll => UiCapability.scroll,
  UiActionKind.visionTap => UiCapability.visionTap,
  UiActionKind.launchApp || UiActionKind.wait => null,
};

bool _isHighRisk(UiTaskSpec task, UiCandidate? candidate, UiActionPlan plan) {
  if (candidate != null &&
      (candidate.risk.contains(UiRisk.payment) ||
          candidate.risk.contains(UiRisk.login))) {
    return true;
  }
  final semanticText = <String>[
    task.goal,
    plan.intent,
    if (candidate != null) candidate.role,
    if (candidate != null) candidate.label,
    if (candidate != null && candidate.state['text'] is String)
      candidate.state['text'] as String,
  ].join(' ');
  return UiRiskPolicy.current.containsApprovalKeyword(semanticText);
}

bool _looksLikePackageName(String value) =>
    RegExp(r'^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$')
        .hasMatch(value);

