// Cooperative cancellation. Cancellation is a request until the executor
// confirms stop; a process exit, stream close or lease expiry is not proof.
library;

import 'dart:async';

import 'task_models.dart';
import 'task_state_machine.dart';
import 'task_store.dart';

final class TaskCancellationException implements Exception {
  TaskCancellationException(this.state, this.message);
  final CancellationState state;
  final String message;

  @override
  String toString() => message;
}

/// Immutable cancellation fact set. The owner/epoch binding prevents a late
/// confirmation from an old run from cancelling a newer attempt.
final class CancellationToken {
  const CancellationToken({
    required this.taskId,
    required this.runId,
    required this.ownerEpoch,
    this.state = CancellationState.none,
    this.requestedAt,
    this.confirmedAt,
    this.reason = '',
    this.callId,
  });

  final TaskId taskId;
  final RunId runId;
  final int ownerEpoch;
  final CancellationState state;
  final int? requestedAt;
  final int? confirmedAt;
  final String reason;
  final CallId? callId;

  bool get blocksDispatch =>
      state == CancellationState.requested ||
      state == CancellationState.confirmed ||
      state == CancellationState.unknown;

  CancellationToken copyWith({
    CancellationState? state,
    int? requestedAt,
    int? confirmedAt,
    String? reason,
    CallId? callId,
  }) => CancellationToken(
    taskId: taskId,
    runId: runId,
    ownerEpoch: ownerEpoch,
    state: state ?? this.state,
    requestedAt: requestedAt ?? this.requestedAt,
    confirmedAt: confirmedAt ?? this.confirmedAt,
    reason: reason ?? this.reason,
    callId: callId ?? this.callId,
  );
}

/// Execution context that may only drive the local AgentLoop route in P2.
final class TaskExecutionContext {
  const TaskExecutionContext({
    required this.taskId,
    required this.runId,
    required this.ownerId,
    required this.ownerEpoch,
    required this.route,
    required this.cancellation,
  });

  final TaskId taskId;
  final RunId runId;
  final String ownerId;
  final int ownerEpoch;
  final TaskRoute route;
  final CancellationToken cancellation;

  bool get canExecuteLocally => route == TaskRoute.localAgent;

  void checkBoundary({CallId? callId}) {
    if (!canExecuteLocally) {
      throw StateError('P2 executor supports only the local_agent route');
    }
    final token = callId == null
        ? cancellation
        : cancellation.copyWith(callId: callId);
    switch (token.state) {
      case CancellationState.none:
        return;
      case CancellationState.requested:
        throw TaskCancellationException(
          token.state,
          'cancellation requested for ${token.taskId}; do not dispatch new calls',
        );
      case CancellationState.confirmed:
        throw TaskCancellationException(
          token.state,
          'run ${token.runId} is confirmed stopped; no further calls are allowed',
        );
      case CancellationState.unknown:
        throw TaskCancellationException(
          token.state,
          'cancellation outcome is unknown; reconcile before dispatch',
        );
    }
  }
}

/// The adapter capability required of a controlled worker/bridge/driver. It
/// must identify the call/run it checked; absence of this capability means
/// unknown, not confirmed.
abstract class TaskCancellationExecutor {
  bool supports(String tool);

  Future<CancellationConfirmation> confirmStop(CancellationToken request);
}

final class CancellationConfirmation {
  const CancellationConfirmation({
    required this.state,
    required this.callId,
    required this.checkedAt,
    this.evidence = '',
  });

  final CancellationState state;
  final CallId callId;
  final int checkedAt;
  final String evidence;
}

final class CancellationCoordinator {
  CancellationCoordinator({
    required this.repository,
    this.executors = const <TaskCancellationExecutor>[],
    this.machine = const TaskStateMachine(),
  });

  final TaskRepository repository;
  final List<TaskCancellationExecutor> executors;
  final TaskStateMachine machine;

  Future<CancellationToken> request(
    CancellationToken token, {
    required int nowMs,
    String? reason,
  }) async {
    if (token.state != CancellationState.none &&
        token.state != CancellationState.requested) {
      throw StateError('cannot request cancellation from ${token.state.name}');
    }
    if (!machine.isLegalCancellationTransition(
      token.state,
      CancellationState.requested,
    )) {
      throw StateError('illegal cancellation request');
    }
    final requested = token.copyWith(
      state: CancellationState.requested,
      requestedAt: token.requestedAt ?? nowMs,
      reason: reason ?? token.reason,
    );
    final task = await repository.findTask(token.taskId);
    if (task == null) {
      throw StateError('cancellation target task does not exist');
    }
    if (task.ownerEpoch != token.ownerEpoch) {
      throw StateError('stale cancellation owner epoch');
    }
    if (task.execution != TaskExecutionState.settled &&
        machine.isLegalTaskTransition(
          task.execution,
          TaskExecutionState.cancelling,
        )) {
      await repository.saveTask(
        task.copyWith(
          execution: TaskExecutionState.cancelling,
          cancellation: CancellationState.requested,
          reason: requested.reason,
          nextAction: 'wait for executor stop confirmation or reconcile',
          updatedAt: nowMs,
        ),
      );
    }
    return requested;
  }

  /// Returns unknown when no executor can attest. A tool name without a
  /// capable executor is never promoted to confirmed by a timeout.
  Future<CancellationToken> confirm(
    CancellationToken token, {
    required String tool,
    required CallId callId,
    required int nowMs,
  }) async {
    if (token.state != CancellationState.requested &&
        token.state != CancellationState.unknown) {
      throw StateError('cancellation confirmation is not pending');
    }
    CancellationConfirmation? confirmation;
    for (final executor in executors) {
      if (!executor.supports(tool)) continue;
      try {
        final result = await executor.confirmStop(
          token.copyWith(callId: callId),
        );
        if (result.callId.value != callId.value) {
          confirmation = CancellationConfirmation(
            state: CancellationState.unknown,
            callId: callId,
            checkedAt: nowMs,
            evidence: 'executor confirmed a different callId',
          );
          break;
        }
        if (result.state == CancellationState.confirmed &&
            result.evidence.trim().isEmpty) {
          confirmation = CancellationConfirmation(
            state: CancellationState.unknown,
            callId: callId,
            checkedAt: nowMs,
            evidence: 'confirmation has no stop evidence',
          );
          break;
        }
        confirmation = result;
        break;
      } catch (_) {
        confirmation = CancellationConfirmation(
          state: CancellationState.unknown,
          callId: callId,
          checkedAt: nowMs,
          evidence: 'executor confirmation failed',
        );
        break;
      }
    }
    var resolvedState = confirmation?.state ?? CancellationState.unknown;
    if (!machine.isLegalCancellationTransition(token.state, resolvedState)) {
      resolvedState = CancellationState.unknown;
    }
    final updated = token.copyWith(
      state: resolvedState,
      callId: callId,
      confirmedAt: resolvedState == CancellationState.confirmed ? nowMs : null,
    );
    final task = await repository.findTask(token.taskId);
    if (task == null) {
      throw StateError('cancellation target task does not exist');
    }
    if (task.ownerEpoch != token.ownerEpoch) {
      throw StateError('stale cancellation confirmation owner epoch');
    }
    if (task.execution != TaskExecutionState.settled) {
      final nextExecution =
          resolvedState == CancellationState.confirmed &&
              task.execution == TaskExecutionState.cancelling
          ? TaskExecutionState.cancelling
          : TaskExecutionState.reconciling;
      if (task.execution == nextExecution ||
          machine.isLegalTaskTransition(task.execution, nextExecution)) {
        await repository.saveTask(
          task.copyWith(
            execution: nextExecution,
            cancellation: resolvedState,
            reason:
                confirmation?.evidence ?? 'cancellation stop is unconfirmed',
            nextAction: resolvedState == CancellationState.confirmed
                ? 'settle with explicit verdict; do not dispatch'
                : 'reconcile old action before settlement or release',
            updatedAt: nowMs,
          ),
        );
      }
    }
    return updated;
  }
}
