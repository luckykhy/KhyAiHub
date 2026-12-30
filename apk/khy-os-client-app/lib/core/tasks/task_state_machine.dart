// Pure transition checks. No clocks, IO or mutable singleton state.
library;

import 'task_models.dart';

enum TaskTransitionDenial {
  terminalState,
  illegalTransition,
  cancellationRequired,
  unresolvedEffects,
  missingVerdict,
  invalidSettlement,
  executionVerdictConflict,
}

final class TaskTransitionRefusal {
  const TaskTransitionRefusal(this.reason, this.message);
  final TaskTransitionDenial reason;
  final String message;
}

/// Execution progress and business outcome are checked together, but never
/// inferred from each other. In particular, exhaustion has no done edge.
final class TaskStateMachine {
  const TaskStateMachine();

  static const Set<TaskExecutionState> _active = <TaskExecutionState>{
    TaskExecutionState.queued,
    TaskExecutionState.preparing,
    TaskExecutionState.running,
    TaskExecutionState.waitingApproval,
    TaskExecutionState.waitingExternal,
    TaskExecutionState.paused,
    TaskExecutionState.cancelling,
    TaskExecutionState.reconciling,
  };

  static const Set<TaskExecutionState> _resumable = <TaskExecutionState>{
    TaskExecutionState.preparing,
    TaskExecutionState.running,
    TaskExecutionState.waitingApproval,
    TaskExecutionState.waitingExternal,
    TaskExecutionState.paused,
    TaskExecutionState.reconciling,
  };

  static const Set<TaskEndReason> _successReasons = <TaskEndReason>{
    TaskEndReason.accepted,
    TaskEndReason.recovered,
    TaskEndReason.manual,
  };

  bool isLegalTaskTransition(TaskExecutionState from, TaskExecutionState to) {
    if (from == to) return false;
    if (from == TaskExecutionState.unknown) {
      return to == TaskExecutionState.reconciling ||
          to == TaskExecutionState.settled;
    }
    if (from == TaskExecutionState.settled) return false;
    return switch (to) {
      TaskExecutionState.preparing =>
        from == TaskExecutionState.queued || from == TaskExecutionState.paused,
      TaskExecutionState.running => _resumable.contains(from),
      TaskExecutionState.waitingApproval ||
      TaskExecutionState.waitingExternal ||
      TaskExecutionState.paused =>
        _active.contains(from) &&
            from != TaskExecutionState.cancelling &&
            from != TaskExecutionState.reconciling,
      TaskExecutionState.cancelling => _active.contains(from),
      // Any nonterminal state may need reconciliation. Reconciliation may
      // finish settling but may not silently resume an uncertain external call.
      TaskExecutionState.reconciling => _active.contains(from),
      TaskExecutionState.settled => _active.contains(from),
      TaskExecutionState.queued || TaskExecutionState.unknown => false,
    };
  }

  TaskTransitionRefusal? checkTaskTransition({
    required TaskRecord task,
    required TaskExecutionState to,
    TaskVerdict? verdict,
    TaskEndReason? endReason,
    String? reason,
    String? nextAction,
    required bool hasUnresolvedEffects,
    required bool hasUnresolvedCalls,
  }) {
    final from = task.execution;
    if (to == TaskExecutionState.settled && verdict == null) {
      return const TaskTransitionRefusal(
        TaskTransitionDenial.missingVerdict,
        'settlement requires an explicit business verdict',
      );
    }
    final nextVerdict =
        verdict ?? (to.isTerminal ? TaskVerdict.unknown : task.verdict);
    final nextReason = endReason ?? task.endReason;
    final explanation = reason ?? task.reason;
    final action = nextAction ?? task.nextAction;

    if (from.isTerminal) {
      return const TaskTransitionRefusal(
        TaskTransitionDenial.terminalState,
        'settled tasks are immutable; resume creates a new run or a new task',
      );
    }
    if (!isLegalTaskTransition(from, to)) {
      return TaskTransitionRefusal(
        TaskTransitionDenial.illegalTransition,
        'illegal task transition ${from.wire} -> ${to.wire}',
      );
    }
    if (from == TaskExecutionState.unknown &&
        nextVerdict != TaskVerdict.unknown) {
      return const TaskTransitionRefusal(
        TaskTransitionDenial.invalidSettlement,
        'an unknown recovered state can settle only with an unknown verdict',
      );
    }
    final recoveringUnknown =
        from == TaskExecutionState.unknown &&
        to == TaskExecutionState.reconciling &&
        nextVerdict == TaskVerdict.unknown;
    if (to != TaskExecutionState.settled &&
        nextVerdict != TaskVerdict.none &&
        !recoveringUnknown) {
      return const TaskTransitionRefusal(
        TaskTransitionDenial.executionVerdictConflict,
        'a nonterminal task cannot carry a settled business verdict',
      );
    }
    if (to == TaskExecutionState.settled && nextVerdict == TaskVerdict.none) {
      return const TaskTransitionRefusal(
        TaskTransitionDenial.missingVerdict,
        'settlement requires an explicit business verdict',
      );
    }
    if ((nextVerdict == TaskVerdict.done ||
            nextVerdict == TaskVerdict.partial) &&
        (hasUnresolvedEffects || hasUnresolvedCalls)) {
      return const TaskTransitionRefusal(
        TaskTransitionDenial.unresolvedEffects,
        'done/partial cannot settle while calls or effects are unresolved',
      );
    }
    if (nextVerdict == TaskVerdict.done &&
        !_successReasons.contains(nextReason)) {
      return const TaskTransitionRefusal(
        TaskTransitionDenial.invalidSettlement,
        'done is forbidden for cancellation, exhaustion, disconnect or uncertainty',
      );
    }
    if ((nextReason == TaskEndReason.userCancelled ||
            nextReason == TaskEndReason.maxSteps ||
            nextReason == TaskEndReason.streamExhausted) &&
        nextVerdict == TaskVerdict.done) {
      return const TaskTransitionRefusal(
        TaskTransitionDenial.invalidSettlement,
        'exhaustion/cancellation must settle partial, failed or unknown',
      );
    }
    if (from == TaskExecutionState.reconciling &&
        to == TaskExecutionState.running &&
        hasUnresolvedEffects) {
      return const TaskTransitionRefusal(
        TaskTransitionDenial.unresolvedEffects,
        'unresolved external effects must be reconciled, not replayed',
      );
    }
    if (explanation.trim().isEmpty || action.trim().isEmpty) {
      return const TaskTransitionRefusal(
        TaskTransitionDenial.illegalTransition,
        'nonterminal/terminal transitions require reason and nextAction',
      );
    }
    return null;
  }

  bool isLegalCallTransition(CallExecutionState from, CallExecutionState to) {
    if (from == to) return false;
    return switch (to) {
      CallExecutionState.planned => false,
      CallExecutionState.authorized => from == CallExecutionState.planned,
      CallExecutionState.dispatched => from == CallExecutionState.authorized,
      CallExecutionState.executing =>
        from == CallExecutionState.dispatched ||
            from == CallExecutionState.executing,
      CallExecutionState.resultKnown =>
        from == CallExecutionState.executing ||
            from == CallExecutionState.reconciling,
      CallExecutionState.rejected =>
        from == CallExecutionState.planned ||
            from == CallExecutionState.authorized ||
            from == CallExecutionState.dispatched ||
            // The adapter was entered but reported an explicit refusal with no
            // dispatch (dispatchMayHaveOccurred == false): a known non-effect.
            from == CallExecutionState.executing,
      CallExecutionState.outcomeUncertain =>
        from == CallExecutionState.dispatched ||
            from == CallExecutionState.executing ||
            from == CallExecutionState.resultKnown,
      CallExecutionState.reconciling =>
        from == CallExecutionState.outcomeUncertain ||
            from == CallExecutionState.reconciling,
      CallExecutionState.verified =>
        from == CallExecutionState.resultKnown ||
            from == CallExecutionState.reconciling,
      CallExecutionState.unknown =>
        from == CallExecutionState.planned ||
            from == CallExecutionState.outcomeUncertain ||
            from == CallExecutionState.reconciling,
    };
  }

  bool isLegalEffectTransition(
    EffectExecutionState from,
    EffectExecutionState to,
  ) {
    if (from == to) return false;
    return switch (to) {
      EffectExecutionState.declared => false,
      EffectExecutionState.approved => from == EffectExecutionState.declared,
      EffectExecutionState.mayHaveOccurred =>
        from == EffectExecutionState.approved ||
            from == EffectExecutionState.mayHaveOccurred,
      // Observation requires evidence, not a timer or an executor exit.
      EffectExecutionState.observed =>
        from == EffectExecutionState.mayHaveOccurred,
      EffectExecutionState.compensated =>
        from == EffectExecutionState.mayHaveOccurred ||
            from == EffectExecutionState.observed ||
            from == EffectExecutionState.approved,
      EffectExecutionState.unknown =>
        from == EffectExecutionState.mayHaveOccurred ||
            from == EffectExecutionState.approved,
    };
  }

  bool isLegalCancellationTransition(
    CancellationState from,
    CancellationState to,
  ) {
    if (from == to) return false;
    return switch (to) {
      CancellationState.none => false,
      CancellationState.requested =>
        from == CancellationState.none || from == CancellationState.requested,
      CancellationState.confirmed =>
        from == CancellationState.requested ||
            from == CancellationState.unknown,
      CancellationState.unknown => from != CancellationState.confirmed,
    };
  }

  bool isLegalLeaseTransition(LeaseState from, LeaseState to) {
    if (from == to) return false;
    return switch (to) {
      LeaseState.active => from == LeaseState.reconciling,
      LeaseState.reconciling =>
        from == LeaseState.active ||
            from == LeaseState.expired ||
            from == LeaseState.reconciling,
      LeaseState.released || LeaseState.revoked =>
        from == LeaseState.active ||
            from == LeaseState.reconciling ||
            from == LeaseState.expired,
      LeaseState.expired => from == LeaseState.active,
      LeaseState.unknown => from == LeaseState.reconciling,
    };
  }
}
