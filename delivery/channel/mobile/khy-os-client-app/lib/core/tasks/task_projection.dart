// Pure projections only. No file, TrajectoryStore or AuditLog writes happen
// here; those stores are evidence sinks, never task-state authorities.
library;

import '../floating/task_state.dart';
import 'task_models.dart';

final class TaskProjectionInput {
  const TaskProjectionInput({
    required this.task,
    this.runs = const <RunRecord>[],
    this.calls = const <CallRecord>[],
    this.effects = const <EffectRecord>[],
    this.steps = const <TaskStepRecord>[],
    this.pendingApproval,
    this.floatingEnabled = true,
  });

  final TaskRecord task;
  final List<RunRecord> runs;
  final List<CallRecord> calls;
  final List<EffectRecord> effects;
  final List<TaskStepRecord> steps;
  final PendingApprovalInfo? pendingApproval;
  final bool floatingEnabled;
}

final class TaskSnapshotProjector {
  const TaskSnapshotProjector();

  bool _unresolved(TaskProjectionInput input) {
    bool pendingCall(CallRecord call) =>
        !call.state.isTerminal || call.state == CallExecutionState.unknown;
    bool pendingEffect(EffectRecord effect) =>
        !effect.state.isTerminal ||
        effect.state == EffectExecutionState.unknown;
    return input.calls.any(pendingCall) || input.effects.any(pendingEffect);
  }

  /// `done` is emitted only for an explicitly settled done verdict with no
  /// unresolved call/effect. Max steps, stream exhaustion and an empty result
  /// never reach this branch by themselves.
  TaskSnapshot project(TaskProjectionInput input) {
    final task = input.task;
    final unresolved = _unresolved(input);
    final successful =
        task.execution == TaskExecutionState.settled &&
        task.verdict == TaskVerdict.done &&
        !unresolved &&
        (task.endReason == TaskEndReason.accepted ||
            task.endReason == TaskEndReason.recovered ||
            task.endReason == TaskEndReason.manual);
    final phase = switch (task.execution) {
      TaskExecutionState.settled =>
        task.endReason == TaskEndReason.userCancelled
            ? TaskPhase.cancelled
            : task.verdict == TaskVerdict.unknown ||
                  (task.verdict == TaskVerdict.done && unresolved)
            ? TaskPhase.unknown
            : successful
            ? TaskPhase.done
            : TaskPhase.error,
      TaskExecutionState.unknown => TaskPhase.unknown,
      TaskExecutionState.waitingApproval => TaskPhase.awaitingApproval,
      TaskExecutionState.waitingExternal ||
      TaskExecutionState.paused ||
      TaskExecutionState.cancelling ||
      TaskExecutionState.reconciling => TaskPhase.reflecting,
      TaskExecutionState.queued ||
      TaskExecutionState.preparing => TaskPhase.thinking,
      TaskExecutionState.running =>
        input.calls.any(
              (call) =>
                  call.state == CallExecutionState.executing ||
                  call.state == CallExecutionState.dispatched,
            )
            ? TaskPhase.acting
            : TaskPhase.thinking,
    };
    final latestRun = input.runs.isEmpty ? null : input.runs.last;
    final action = task.reason.isNotEmpty ? task.reason : task.summary;
    final displayVerdict = task.verdict == TaskVerdict.done && !successful
        ? TaskVerdict.unknown
        : task.verdict;
    return TaskSnapshot(
      phase: phase,
      taskId: task.id.value,
      runId: latestRun?.id.value ?? task.currentRunId?.value ?? '',
      origin: switch (task.origin) {
        TaskOrigin.chat => TaskEntrypoint.chat,
        TaskOrigin.overlay => TaskEntrypoint.overlay,
        TaskOrigin.remote => TaskEntrypoint.remote,
        TaskOrigin.wechat => TaskEntrypoint.wechat,
        _ => TaskEntrypoint.unknown,
      },
      conversationId: task.sessionId,
      terminalEventId:
          phase == TaskPhase.done ||
              phase == TaskPhase.error ||
              phase == TaskPhase.cancelled ||
              phase == TaskPhase.unknown
          ? 'task-${task.id.value}-${task.updatedAt}'
          : '',
      terminalAtMs:
          phase == TaskPhase.done ||
              phase == TaskPhase.error ||
              phase == TaskPhase.cancelled ||
              phase == TaskPhase.unknown
          ? task.updatedAt
          : 0,
      source: task.origin == TaskOrigin.wechat
          ? TaskSource.wechat
          : TaskSource.local,
      stepIndex: input.calls.length,
      totalSteps: input.calls.length,
      lastAction: action,
      thinkingHint: task.nextAction,
      startedAtMs: latestRun?.startedAt ?? task.createdAt,
      updatedAtMs: task.updatedAt,
      steps: List<TaskStepRecord>.unmodifiable(input.steps.take(8)),
      pendingApproval: input.pendingApproval,
      lastResultExcerpt: task.execution == TaskExecutionState.settled
          ? '${displayVerdict.wire}: ${task.summary}'
          : '',
      errorMessage:
          phase == TaskPhase.error ||
              phase == TaskPhase.cancelled ||
              phase == TaskPhase.unknown
          ? '${displayVerdict.wire}: ${task.reason}'
          : '',
      floatingEnabled: input.floatingEnabled,
    );
  }
}

/// Input DTO shaped for TrajectoryStore.appendExecutionLog. Digest-only: raw
/// arguments and conversation messages remain in their respective authorities.
final class TaskTrajectoryInput {
  const TaskTrajectoryInput({
    required this.conversationId,
    required this.sequence,
    required this.atMs,
    required this.tool,
    required this.state,
    required this.durationMs,
    required this.paramsHash,
    required this.taskId,
    required this.runId,
    required this.callId,
    required this.executionState,
    required this.verdict,
    this.summary = '',
  });

  final String conversationId;
  final int sequence;
  final int atMs;
  final String tool;
  final String state;
  final int durationMs;
  final String paramsHash;
  final String taskId;
  final String runId;
  final String callId;
  final String executionState;
  final String verdict;
  final String summary;

  Map<String, dynamic> toJson() => <String, dynamic>{
    'conversation_id': conversationId,
    'seq': sequence,
    'at': atMs,
    'tool': tool,
    'state': state,
    'duration_ms': durationMs,
    'params_hash': paramsHash,
    'task_id': taskId,
    'run_id': runId,
    'call_id': callId,
    'execution_state': executionState,
    'verdict': verdict,
    'summary': summary,
  };
}

/// Input DTO compatible with AuditLog.record's source/operation/path/detail
/// vocabulary. It intentionally does not write an audit entry itself.
final class TaskAuditInput {
  const TaskAuditInput({
    required this.atMs,
    required this.operation,
    required this.path,
    required this.detail,
    required this.ok,
    required this.taskId,
    required this.runId,
    required this.callId,
    required this.effectId,
    required this.executionState,
    required this.verdict,
    this.crossTier = '',
  });

  final int atMs;
  final String operation;
  final String path;
  final String detail;
  final bool ok;
  final String taskId;
  final String runId;
  final String callId;
  final String effectId;
  final String executionState;
  final String verdict;
  final String crossTier;

  Map<String, dynamic> toJson() => <String, dynamic>{
    'time': atMs,
    'source': 'ai',
    'operation': operation,
    'path': path,
    'detail': detail,
    'ok': ok,
    'cross_tier': crossTier,
    'task_id': taskId,
    'run_id': runId,
    'call_id': callId,
    'effect_id': effectId,
    'execution_state': executionState,
    'verdict': verdict,
  };
}

final class TaskProjector {
  const TaskProjector();

  List<TaskTrajectoryInput> trajectory(
    TaskRecord task,
    List<CallRecord> calls,
  ) {
    final ordered = <CallRecord>[...calls]
      ..sort((a, b) {
        final byTime = a.createdAt.compareTo(b.createdAt);
        return byTime != 0 ? byTime : a.id.value.compareTo(b.id.value);
      });
    return <TaskTrajectoryInput>[
      for (var i = 0; i < ordered.length; i++)
        TaskTrajectoryInput(
          conversationId: task.sessionId,
          sequence: i,
          atMs: ordered[i].updatedAt,
          tool: ordered[i].tool,
          state: ordered[i].state.wire,
          durationMs: (ordered[i].updatedAt - ordered[i].createdAt).clamp(
            0,
            1 << 62,
          ),
          paramsHash: ordered[i].argsDigest,
          taskId: task.id.value,
          runId: ordered[i].runId.value,
          callId: ordered[i].id.value,
          executionState: task.execution.wire,
          verdict: task.verdict.wire,
          summary: ordered[i].reason,
        ),
    ];
  }

  List<TaskAuditInput> audit(
    TaskRecord task,
    List<CallRecord> calls,
    List<EffectRecord> effects,
  ) {
    final callAudit = <TaskAuditInput>[
      for (final call in calls)
        TaskAuditInput(
          atMs: call.updatedAt,
          operation: 'task_call_${call.state.wire}',
          path: call.target,
          detail: '${call.tool} ${call.id.value}: ${call.reason}',
          ok:
              call.state == CallExecutionState.verified ||
              call.state == CallExecutionState.resultKnown,
          taskId: task.id.value,
          runId: call.runId.value,
          callId: call.id.value,
          effectId: '',
          executionState: task.execution.wire,
          verdict: task.verdict.wire,
        ),
    ];
    final effectAudit = <TaskAuditInput>[
      for (final effect in effects)
        TaskAuditInput(
          atMs: effect.updatedAt,
          operation: 'task_effect_${effect.state.wire}',
          path: effect.target,
          detail: '${effect.id.value}: ${effect.reason}',
          ok:
              effect.state == EffectExecutionState.observed ||
              effect.state == EffectExecutionState.compensated,
          taskId: task.id.value,
          runId: effect.runId.value,
          callId: effect.callId.value,
          effectId: effect.id.value,
          executionState: task.execution.wire,
          verdict: task.verdict.wire,
        ),
    ];
    return <TaskAuditInput>[...callAudit, ...effectAudit];
  }
}
