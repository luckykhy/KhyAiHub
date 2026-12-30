// Composition entry for durable UI tasks. ConversationDB remains the message
// authority; this controller stores execution facts, digests and evidence only.
library;

import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';

import '../floating/task_state.dart';
import '../ui_agent/ui_models.dart';
import '../wechat/wechat_approval_bridge.dart'
    show ApprovalChannel, WechatApprovalDecision;
import 'task_approval_bridge.dart';
import 'task_cancellation.dart';
import 'task_models.dart';
import 'task_projection.dart';
import 'task_state_machine.dart';
import 'task_store.dart';

typedef TaskClock = DateTime Function();

/// Sanitized task scope retained in driverSnapshot. The original goal is not
/// copied into task storage; its digest binds the human-approved envelope.
Map<String, Object?> uiTaskScope(UiTaskSpec spec, {required String target}) =>
    <String, Object?>{
      'goal_digest': uiGoalDigest(spec.goal),
      'recipe_id': spec.recipeId,
      'acceptance_criteria': spec.acceptanceCriteria,
      'allowed_packages': spec.allowedPackages,
      'allowed_display_ids': spec.allowedDisplayIds,
      'max_steps': spec.maxSteps,
      'max_writes': spec.maxWrites,
      'policy_version': spec.policyVersion,
      'target': target,
    };

final class UiTaskAuthorizationResult {
  const UiTaskAuthorizationResult({
    required this.accepted,
    this.envelope,
    this.approval,
    this.reason = '',
  });

  final bool accepted;
  final UiAuthorizationEnvelope? envelope;
  final ActionApprovalRecord? approval;
  final String reason;
}

final class UiTaskSettlementResult {
  const UiTaskSettlementResult({
    required this.accepted,
    required this.task,
    this.reason = '',
  });

  final bool accepted;
  final TaskRecord task;
  final String reason;
}

final class TaskRuntimeController {
  TaskRuntimeController({
    required this.repository,
    TaskApprovalBridge? approvals,
    CancellationCoordinator? cancellation,
    TaskStateMachine machine = const TaskStateMachine(),
    TaskClock clock = DateTime.now,
    this.processRecoveryUnknown = false,
  }) : approvals =
           approvals ??
           TaskApprovalBridge(repository: repository, channel: _DenyApproval()),
       _cancellation =
           cancellation ??
           CancellationCoordinator(repository: repository, machine: machine),
       _machine = machine,
       _clock = clock;

  /// Opens the dedicated UI-task database under the application documents
  /// directory. No repository path is inferred from the process working
  /// directory; ConversationDB remains the message authority.
  static Future<TaskRuntimeController> openDefault({
    required ApprovalChannel approvalChannel,
    TaskClock clock = DateTime.now,
    TaskStateMachine machine = const TaskStateMachine(),
  }) async {
    final documents = await getApplicationDocumentsDirectory();
    final repository = await SqliteTaskRepository.open(
      p.join(documents.path, 'ui_agent_tasks.db'),
    );
    return TaskRuntimeController(
      repository: repository,
      approvals: TaskApprovalBridge(
        repository: repository,
        channel: approvalChannel,
      ),
      machine: machine,
      clock: clock,
    );
  }

  final TaskRepository repository;
  final TaskApprovalBridge approvals;
  final CancellationCoordinator _cancellation;
  final TaskStateMachine _machine;
  final TaskClock _clock;
  final bool processRecoveryUnknown;

  int _now() => _clock().millisecondsSinceEpoch;

  Future<TaskAdmission> admitUiTask({
    required TaskId taskId,
    required RunId runId,
    required String sessionId,
    required UiTaskSpec spec,
    required String target,
    TaskOrigin origin = TaskOrigin.overlay,
    String ownerId = 'local-ui-agent',
    int ownerEpoch = 1,
    String? targetDeviceId,
    String summary = 'UI task admitted',
  }) {
    if (sessionId.trim().isEmpty) {
      throw ArgumentError('ConversationDB sessionId is required');
    }
    if (taskId.value.trim().isEmpty || runId.value.trim().isEmpty) {
      throw ArgumentError('taskId and runId are required');
    }
    final now = _now();
    final task = TaskRecord(
      id: taskId,
      sessionId: sessionId,
      origin: origin,
      route: TaskRoute.localAgent,
      ownerId: ownerId,
      ownerEpoch: ownerEpoch,
      createdAt: now,
      updatedAt: now,
      targetDeviceId: targetDeviceId ?? '',
      policyVersion: spec.policyVersion,
      acceptanceCriteria: spec.acceptanceCriteria,
      summary: summary,
      currentRunId: runId,
      reason: 'UI task admitted; task authorization required',
      nextAction: 'request ui.authorize_task approval',
    );
    final run = RunRecord(
      id: runId,
      taskId: taskId,
      runNo: 1,
      entryRoute: TaskRoute.localAgent,
      driverSnapshot: uiTaskScope(spec, target: target),
      modelSnapshot: const <String, Object?>{},
      startedAt: now,
      updatedAt: now,
      ownerId: ownerId,
      ownerEpoch: ownerEpoch,
    );
    return repository.admit(task: task, run: run);
  }

  /// One task-level human grant covers multiple exact actions inside its scope.
  /// The dedicated planning call is never dispatched and is consumed once.
  Future<UiTaskAuthorizationResult> authorizeUiTask({
    required TaskId taskId,
    required RunId runId,
    required String approvalId,
    required Set<UiActionKind> allowedActionKinds,
    Duration? ttl,
  }) async {
    final task = await repository.findTask(taskId);
    final run = await repository.findRun(runId);
    if (task == null || run == null || run.taskId.value != taskId.value) {
      return const UiTaskAuthorizationResult(
        accepted: false,
        reason: 'task or run does not exist',
      );
    }
    if (task.isSettled || _cancellationBlocks(task.cancellation)) {
      return const UiTaskAuthorizationResult(
        accepted: false,
        reason: 'task cannot receive new authorization',
      );
    }
    final existing = authorizationForRun(run);
    if (existing != null) {
      final sameActions =
          existing.allowedActionKinds.length == allowedActionKinds.length &&
          existing.allowedActionKinds.containsAll(allowedActionKinds);
      return UiTaskAuthorizationResult(
        accepted: sameActions,
        envelope: sameActions ? existing : null,
        reason: sameActions
            ? 'task authorization already exists'
            : 'approval binding changed: action scope differs',
      );
    }
    final scope = run.driverSnapshot;
    final target = scope['target'] as String? ?? '';
    final packages = (scope['allowed_packages'] as List? ?? const [])
        .map((value) => '$value')
        .toList(growable: false);
    final displays = (scope['allowed_display_ids'] as List? ?? const [])
        .whereType<int>()
        .toList(growable: false);
    final args = <String, Object?>{
      'goal_digest': scope['goal_digest'],
      'target': target,
      'allowed_packages': packages,
      'allowed_display_ids': displays,
      'allowed_action_kinds':
          allowedActionKinds.map((kind) => kind.wire).toList()..sort(),
      'max_steps': scope['max_steps'],
      'max_writes': scope['max_writes'],
      'acceptance_criteria': scope['acceptance_criteria'],
      'policy_version': scope['policy_version'],
    };
    final authorizationCallId = CallId('$approvalId-authorization');
    final binding = ActionBinding(
      taskId: taskId,
      runId: runId,
      callId: authorizationCallId,
      tool: 'ui.authorize_task',
      args: args,
      target: target,
      policyVersion: task.policyVersion,
    );
    var grant = await repository.findApproval(approvalId);
    if (grant == null) {
      final now = _now();
      final planningCall = CallRecord(
        id: authorizationCallId,
        taskId: taskId,
        runId: runId,
        tool: binding.tool,
        argsDigest: binding.argsDigest,
        caller: 'task_runtime_controller',
        target: target,
        createdAt: now,
        updatedAt: now,
        ownerId: task.ownerId,
        ownerEpoch: task.ownerEpoch,
      );
      await repository.saveCall(planningCall);
      await _transitionTask(
        task,
        TaskExecutionState.waitingApproval,
        reason: 'task authorization requested',
        nextAction: 'wait for ui.authorize_task decision',
      );
      grant = await approvals.request(
        approvalId: approvalId,
        binding: binding,
        nowMs: now,
        reasoning: 'Approve a bounded multi-action UI task',
      );
    } else if (!binding.matches(grant)) {
      return UiTaskAuthorizationResult(
        accepted: false,
        approval: grant,
        reason: 'approval binding changed',
      );
    }
    if (grant.state != ActionApprovalState.approved) {
      await _transitionTask(
        task,
        TaskExecutionState.paused,
        reason: 'task authorization ${grant.state.wire}',
        nextAction: 'request a new task authorization',
      );
      return UiTaskAuthorizationResult(
        accepted: false,
        approval: grant,
        reason: 'task authorization ${grant.state.wire}',
      );
    }
    final now = _now();
    final redeemed = await approvals.redeem(
      approvalId: approvalId,
      binding: binding,
      nowMs: now,
    );
    if (!redeemed.allowed) {
      return UiTaskAuthorizationResult(
        accepted: false,
        approval: grant,
        reason:
            'task authorization redemption refused: ${redeemed.status.name}',
      );
    }
    final envelope = UiAuthorizationEnvelope(
      taskId: taskId.value,
      runId: runId.value,
      id: approvalId,
      goalDigest: '${scope['goal_digest']}',
      allowedPackages: packages,
      allowedDisplayIds: displays,
      allowedActionKinds: Set<UiActionKind>.unmodifiable(allowedActionKinds),
      maxSteps: scope['max_steps'] as int,
      maxWrites: scope['max_writes'] as int,
      expiresAt: DateTime.fromMillisecondsSinceEpoch(
        redeemed.grant!.expiresAt,
        isUtc: true,
      ),
      policyVersion: task.policyVersion,
    );
    final snapshot = <String, Object?>{
      ...run.modelSnapshot,
      'ui_authorization': envelopeJson(envelope),
      'ui_authorization_binding': <String, Object?>{
        'approval_id': approvalId,
        'approval_args_digest': binding.argsDigest,
        'authorization_call_id': authorizationCallId.value,
      },
    };
    await repository.saveRun(
      run.copyWith(updatedAt: now, modelSnapshot: snapshot),
    );
    final consumedCall = (await repository.findCall(authorizationCallId))!;
    await repository.saveCall(
      consumedCall.copyWith(
        state: CallExecutionState.rejected,
        reason: 'authorization planning record; not dispatched',
        authorizationId: approvalId,
        updatedAt: now,
      ),
    );
    // A newly admitted task is `queued`; the state machine deliberately has no
    // queued -> running edge. Authorization is the preparation step, so walk
    // queued -> preparing -> running instead of skipping the queue drain.
    var current = task;
    if (current.execution == TaskExecutionState.queued) {
      await _transitionTask(
        current,
        TaskExecutionState.preparing,
        reason: 'task authorization approved; preparing',
        nextAction: 'observe and execute one approved action at a time',
      );
      current = (await repository.findTask(taskId))!;
    }
    await _transitionTask(
      current,
      TaskExecutionState.running,
      reason: 'task authorization approved',
      nextAction: 'observe and execute one approved action at a time',
    );
    return UiTaskAuthorizationResult(
      accepted: true,
      envelope: envelope,
      approval: redeemed.grant,
    );
  }

  /// Reads and revalidates the durable envelope. Missing/changed approval or
  /// scope binding returns null instead of trusting modelSnapshot alone.
  UiAuthorizationEnvelope? authorizationForRun(RunRecord run) {
    final raw = run.modelSnapshot['ui_authorization'];
    final binding = run.modelSnapshot['ui_authorization_binding'] as Map?;
    if (raw is! Map || binding is! Map) return null;
    try {
      final envelope = authorizationFromJson(Map<String, Object?>.from(raw));
      final args = <String, Object?>{
        'goal_digest': run.driverSnapshot['goal_digest'],
        'target': run.driverSnapshot['target'],
        'allowed_packages': run.driverSnapshot['allowed_packages'],
        'allowed_display_ids': run.driverSnapshot['allowed_display_ids'],
        'allowed_action_kinds':
            envelope.allowedActionKinds.map((kind) => kind.wire).toList()
              ..sort(),
        'max_steps': run.driverSnapshot['max_steps'],
        'max_writes': run.driverSnapshot['max_writes'],
        'acceptance_criteria': run.driverSnapshot['acceptance_criteria'],
        'policy_version': run.driverSnapshot['policy_version'],
      };
      if (envelope.taskId != run.taskId.value ||
          envelope.runId != run.id.value ||
          envelope.id != binding['approval_id'] ||
          binding['approval_args_digest'] != ActionBinding.digestArgs(args)) {
        return null;
      }
      return envelope;
    } on Object {
      return null;
    }
  }

  Future<UiTaskAuthorizationResult> checkAuthorization({
    required TaskId taskId,
    required RunId runId,
  }) async {
    final task = await repository.findTask(taskId);
    final run = await repository.findRun(runId);
    final envelope = run == null ? null : authorizationForRun(run);
    if (task == null || run == null || envelope == null) {
      return const UiTaskAuthorizationResult(
        accepted: false,
        reason: 'valid durable task authorization is absent',
      );
    }
    final approval = await repository.findApproval(envelope.id);
    if (approval == null ||
        approval.state != ActionApprovalState.consumed ||
        approval.argsDigest !=
            (run.modelSnapshot['ui_authorization_binding']
                as Map?)?['approval_args_digest']) {
      return const UiTaskAuthorizationResult(
        accepted: false,
        reason: 'task authorization approval is not a consumed exact grant',
      );
    }
    final accepted = envelope.expiresAt.isAfter(_clock());
    return UiTaskAuthorizationResult(
      accepted: accepted,
      envelope: envelope,
      approval: approval,
      reason: accepted ? '' : 'task authorization expired',
    );
  }

  Future<CancellationToken> cancel({
    required TaskId taskId,
    required RunId runId,
    String reason = 'user requested cancellation',
  }) async {
    final task = await repository.findTask(taskId);
    if (task == null) throw StateError('task does not exist');
    return _cancellation.request(
      CancellationToken(
        taskId: taskId,
        runId: runId,
        ownerEpoch: task.ownerEpoch,
      ),
      nowMs: _now(),
      reason: reason,
    );
  }

  TaskExecutionContext executionContext(CancellationToken token) =>
      TaskExecutionContext(
        taskId: token.taskId,
        runId: token.runId,
        ownerId: 'local-ui-agent',
        ownerEpoch: token.ownerEpoch,
        route: TaskRoute.localAgent,
        cancellation: token,
      );

  Future<CancellationToken> confirmCancellation({
    required CancellationToken token,
    required CallId callId,
    required String tool,
  }) => _cancellation.confirm(token, tool: tool, callId: callId, nowMs: _now());

  Future<UiTaskSettlementResult> settle({
    required TaskId taskId,
    required RunId runId,
    required TaskVerdict verdict,
    required TaskEndReason endReason,
    required String summary,
    bool doneExplicitlyAccepted = false,
  }) async {
    final task = await repository.findTask(taskId);
    final run = await repository.findRun(runId);
    if (task == null || run == null || run.taskId.value != taskId.value) {
      throw StateError('settlement task/run does not exist');
    }
    final calls = await repository.listCalls(runId);
    final effects = await repository.listEffects(taskId);
    bool pendingCall(CallRecord call) =>
        !call.state.isTerminal || call.state == CallExecutionState.unknown;
    bool pendingEffect(EffectRecord effect) =>
        !effect.state.isTerminal ||
        effect.state == EffectExecutionState.unknown;
    if (verdict == TaskVerdict.done &&
        (!doneExplicitlyAccepted ||
            summary.trim().isEmpty ||
            processRecoveryUnknown ||
            task.cancellation != CancellationState.none)) {
      return UiTaskSettlementResult(
        accepted: false,
        task: task,
        reason: 'done requires explicit acceptance, non-empty output, known recovery and no cancellation',
      );
    }
    final refusal = _machine.checkTaskTransition(
      task: task,
      to: TaskExecutionState.settled,
      verdict: verdict,
      endReason: endReason,
      reason: summary,
      nextAction: 'no further dispatch; task settled',
      hasUnresolvedEffects: effects.any(pendingEffect),
      hasUnresolvedCalls: calls.any(pendingCall),
    );
    if (refusal != null) {
      return UiTaskSettlementResult(
        accepted: false,
        task: task,
        reason: refusal.message,
      );
    }
    final settled = task.copyWith(
      execution: TaskExecutionState.settled,
      verdict: verdict,
      endReason: endReason,
      reason: summary,
      nextAction: 'no further dispatch; task settled',
      summary: summary,
      updatedAt: _now(),
    );
    await repository.saveTask(settled);
    await repository.saveRun(
      run.copyWith(state: TaskExecutionState.settled, endReason: endReason),
    );
    return UiTaskSettlementResult(accepted: true, task: settled);
  }

  Future<TaskSnapshot> project(TaskId taskId) async {
    final task = await repository.findTask(taskId);
    if (task == null) throw StateError('task does not exist');
    return TaskSnapshotProjector().project(
      TaskProjectionInput(
        task: task,
        runs: await repository.listRuns(taskId),
        calls: task.currentRunId == null
            ? const []
            : await repository.listCalls(task.currentRunId!),
        effects: await repository.listEffects(taskId),
      ),
    );
  }

  Future<void> _transitionTask(
    TaskRecord task,
    TaskExecutionState to, {
    required String reason,
    required String nextAction,
  }) async {
    if (task.execution == to) return;
    final refusal = _machine.checkTaskTransition(
      task: task,
      to: to,
      reason: reason,
      nextAction: nextAction,
      hasUnresolvedEffects: false,
      hasUnresolvedCalls: false,
    );
    if (refusal != null) throw StateError(refusal.message);
    await repository.saveTask(
      task.copyWith(
        execution: to,
        reason: reason,
        nextAction: nextAction,
        updatedAt: _now(),
      ),
    );
  }
}

bool _cancellationBlocks(CancellationState state) =>
    state == CancellationState.requested ||
    state == CancellationState.confirmed ||
    state == CancellationState.unknown;

class _DenyApproval implements ApprovalChannel {
  @override
  Future<WechatApprovalDecision> request({
    required String toolName,
    required Map<String, dynamic> params,
    String? reasoning,
  }) async => WechatApprovalDecision.deny;
}

// Authorization serialization is deliberately allow-listed; no goal text,
// action arguments or raw observation data enters modelSnapshot.
Map<String, Object?> envelopeJson(UiAuthorizationEnvelope envelope) =>
    <String, Object?>{
      'id': envelope.id,
      'task_id': envelope.taskId,
      'run_id': envelope.runId,
      'goal_digest': envelope.goalDigest,
      'allowed_packages': envelope.allowedPackages,
      'allowed_display_ids': envelope.allowedDisplayIds,
      'allowed_action_kinds':
          envelope.allowedActionKinds.map((kind) => kind.wire).toList()..sort(),
      'max_steps': envelope.maxSteps,
      'max_writes': envelope.maxWrites,
      'expires_at': envelope.expiresAt.millisecondsSinceEpoch,
      'policy_version': envelope.policyVersion,
    };

UiAuthorizationEnvelope authorizationFromJson(Map<String, Object?> json) {
  final kinds = (json['allowed_action_kinds'] as List)
      .map((value) => UiActionKind.parse(value))
      .whereType<UiActionKind>()
      .toSet();
  return UiAuthorizationEnvelope(
    id: json['id'] as String,
    taskId: json['task_id'] as String?,
    runId: json['run_id'] as String?,
    goalDigest: json['goal_digest'] as String,
    allowedPackages: (json['allowed_packages'] as List).cast<String>(),
    allowedDisplayIds: (json['allowed_display_ids'] as List).cast<int>(),
    allowedActionKinds: kinds,
    maxSteps: json['max_steps'] as int,
    maxWrites: json['max_writes'] as int,
    expiresAt: DateTime.fromMillisecondsSinceEpoch(
      json['expires_at'] as int,
      isUtc: true,
    ),
    policyVersion: json['policy_version'] as String,
  );
}
