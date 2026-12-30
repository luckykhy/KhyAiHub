// One-action execution gateway. There is deliberately no replay/retry API:
// uncertain calls may only be observed and reconciled by a later P2 phase.
library;

import 'dart:convert';

import 'package:crypto/crypto.dart';

import '../tasks/task_approval_bridge.dart';
import '../tasks/task_cancellation.dart';
import '../tasks/task_models.dart';
import '../tasks/task_runtime_controller.dart';
import '../tasks/task_state_machine.dart';
import '../tasks/task_store.dart';
import 'ui_adapter.dart';
import 'ui_models.dart';
import 'ui_safety_policy.dart';

const String uiActionToolName = 'ui.execute_action';

typedef UiIdFactory = String Function();

final class P2UiExecutionResult {
  const P2UiExecutionResult({
    required this.action,
    required this.callState,
    this.effectState,
    this.callId,
    this.effectId,
    this.dispatched = false,
    this.needsReobservation = false,
    this.reconciling = false,
    this.reason = '',
  });

  final UiActionResult action;
  final CallExecutionState callState;
  final EffectExecutionState? effectState;
  final CallId? callId;
  final EffectId? effectId;
  final bool dispatched;
  final bool needsReobservation;
  final bool reconciling;
  final String reason;

  bool get doneEligible =>
      action.doneEligible &&
      callState == CallExecutionState.verified &&
      effectState == EffectExecutionState.observed &&
      !reconciling;
}

final class P2UiExecutionGateway {
  P2UiExecutionGateway({
    required this.repository,
    required this.adapter,
    required this.approvals,
    TaskStateMachine machine = const TaskStateMachine(),
    P2UiClock clock = DateTime.now,
    UiIdFactory? idFactory,
  }) : _machine = machine,
       _clock = clock,
       _idFactory = idFactory ?? _newId;

  final TaskRepository repository;
  final UiAdapter adapter;
  final TaskApprovalBridge approvals;
  final TaskStateMachine _machine;
  final P2UiClock _clock;
  final UiIdFactory _idFactory;

  static int _idSequence = 0;
  static String _newId() =>
      'ui-${DateTime.now().microsecondsSinceEpoch}-${_idSequence++}';

  Future<P2UiExecutionResult> execute({
    required TaskExecutionContext context,
    required UiTaskSpec taskSpec,
    required RunRecord run,
    required UiAuthorizationEnvelope authorization,
    required UiGraph graph,
    required UiActionPlan plan,
    UiSafetyState externalState = const UiSafetyState(),
  }) async {
    final now = _clock();
    try {
      context.checkBoundary();
    } on TaskCancellationException catch (error) {
      return _noDispatch(
        graph,
        CallExecutionState.rejected,
        reason: error.message,
        cancelling: true,
      );
    }
    final task = await repository.findTask(context.taskId);
    if (task == null || task.currentRunId?.value != run.id.value) {
      return _noDispatch(
        graph,
        CallExecutionState.rejected,
        reason: 'task/run identity is no longer current',
      );
    }
    if (task.isSettled || _cancellationBlocks(task.cancellation)) {
      return _noDispatch(
        graph,
        CallExecutionState.rejected,
        reason: 'task is settled or cancellation blocks dispatch',
        cancelling: task.cancellation != CancellationState.none,
      );
    }
    if (!authorizationForRunIsCurrent(run, authorization)) {
      return _noDispatch(
        graph,
        CallExecutionState.rejected,
        reason: 'authorization does not match the current run',
      );
    }
    final calls = await repository.listCalls(run.id);
    final effects = await repository.listEffects(task.id);
    final state = _safetyState(
      externalState,
      calls: calls,
      effects: effects,
      now: now,
    );
    final decision = evaluate(
      taskSpec,
      authorization,
      graph,
      plan,
      state: state,
    );
    if (decision.hardStop || decision.reobserve) {
      return _noDispatch(
        graph,
        CallExecutionState.rejected,
        needsReobservation: decision.reobserve,
        reason: decision.reason,
      );
    }

    final target = _resourceKey(graph);
    final callId = CallId(_idFactory());
    final effectId = EffectId(_idFactory());
    final binding = ActionBinding(
      taskId: task.id,
      runId: run.id,
      callId: callId,
      tool: uiActionToolName,
      args: _bindingArgs(plan, graph),
      target: target,
      policyVersion: taskSpec.policyVersion,
    );
    // Exact action duplication, including a previously uncertain action, is
    // refused before another lease/call/effect is created.
    if (calls.any(
      (call) =>
          call.argsDigest == binding.argsDigest &&
          (call.state == CallExecutionState.outcomeUncertain ||
              call.state == CallExecutionState.unknown ||
              call.state == CallExecutionState.reconciling ||
              call.state == CallExecutionState.resultKnown),
    )) {
      return _noDispatch(
        graph,
        CallExecutionState.rejected,
        reason:
            'an identical action is unresolved; reconcile before any replay',
        reconciling: true,
      );
    }

    final lease = LeaseRecord(
      id: LeaseId(_idFactory()),
      resourceKey: target,
      holderId: context.taskId.value,
      taskId: task.id,
      runId: run.id,
      ownerEpoch: task.ownerEpoch,
      grantedAt: now.millisecondsSinceEpoch,
      expiresAt: now.add(const Duration(minutes: 2)).millisecondsSinceEpoch,
    );
    final acquisition = await repository.acquireLease(lease);
    if (acquisition.status != LeaseAcquisitionStatus.acquired) {
      return _noDispatch(
        graph,
        CallExecutionState.rejected,
        reason: 'UI resource lease unavailable: ${acquisition.status.name}',
        needsReobservation:
            acquisition.status == LeaseAcquisitionStatus.reconciliationRequired,
        reconciling:
            acquisition.status == LeaseAcquisitionStatus.reconciliationRequired,
      );
    }

    String? approvalId;
    var initialCall = CallRecord(
      id: callId,
      taskId: task.id,
      runId: run.id,
      tool: uiActionToolName,
      argsDigest: binding.argsDigest,
      caller: 'p2_ui_execution_gateway',
      target: target,
      createdAt: now.millisecondsSinceEpoch,
      updatedAt: now.millisecondsSinceEpoch,
      state: CallExecutionState.authorized,
      ownerId: task.ownerId,
      ownerEpoch: task.ownerEpoch,
      receiptJson: <String, Object?>{'action_kind': plan.kind.wire},
    );
    final initialEffect = EffectRecord(
      id: effectId,
      callId: callId,
      taskId: task.id,
      runId: run.id,
      target: target,
      createdAt: now.millisecondsSinceEpoch,
      updatedAt: now.millisecondsSinceEpoch,
      state: EffectExecutionState.mayHaveOccurred,
      externallyVisible: true,
      startedBoundaryAt: now.millisecondsSinceEpoch,
      ownerId: task.ownerId,
      ownerEpoch: task.ownerEpoch,
    );
    if (decision.requiresApproval) {
      // TaskApprovalBridge durably binds approvals to an existing call.
      await repository.saveCall(initialCall);
      approvalId = _idFactory();
      final grant = await approvals.request(
        approvalId: approvalId,
        binding: binding,
        nowMs: now.millisecondsSinceEpoch,
        reasoning: 'Approve this exact high-risk UI action',
      );
      final redemption = await approvals.redeem(
        approvalId: approvalId,
        binding: binding,
        nowMs: _clock().millisecondsSinceEpoch,
      );
      if (!redemption.allowed) {
        await _writeCall(
          initialCall,
          CallExecutionState.rejected,
          authorizationId: approvalId,
          reason: 'exact action approval refused',
        );
        await repository.saveLease(lease.copyWith(state: LeaseState.released));
        return _noDispatch(
          graph,
          CallExecutionState.rejected,
          reason:
              'exact action approval ${grant.state.wire}/${redemption.status.name}',
        );
      }
    }

    // Fail closed if cancellation/identity changed during the approval wait.
    initialCall = initialCall.copyWith(authorizationId: approvalId);
    try {
      context.checkBoundary();
    } on TaskCancellationException catch (error) {
      await _abandonLease(lease);
      return _noDispatch(
        graph,
        CallExecutionState.rejected,
        reason: error.message,
        cancelling: true,
      );
    }
    final current = await repository.findTask(task.id);
    if (current == null ||
        current.isSettled ||
        current.cancellation != CancellationState.none ||
        current.currentRunId?.value != run.id.value) {
      await _abandonLease(lease);
      return _noDispatch(
        graph,
        CallExecutionState.rejected,
        reason: 'task boundary changed before dispatch',
        cancelling:
            current?.cancellation != null &&
            current?.cancellation != CancellationState.none,
      );
    }

    try {
      // Mandatory atomic write-ahead boundary. execute() is never called until
      // both records are durable, so process death remains reconcile-only.
      await repository.saveCallWithEffect(
        call: initialCall,
        effect: initialEffect,
      );
    } on Object {
      await _abandonLease(lease);
      rethrow;
    }
    // Entering the dispatch boundary is durable before the final observation
    // check. A crash from here onward is reconcile-only, even if the adapter
    // was never entered.
    initialCall = await _writeCall(initialCall, CallExecutionState.dispatched);

    UiObservation currentObservation;
    try {
      currentObservation = await adapter.observe();
      if (!_sameObservation(currentObservation, graph.observation)) {
        final nowMs = _clock().millisecondsSinceEpoch;
        await _writeCall(
          initialCall,
          CallExecutionState.rejected,
          reason: 'pre-dispatch observation changed; adapter was not invoked',
          updatedAt: nowMs,
        );
        await _writeEffect(
          initialEffect,
          EffectExecutionState.observed,
          verification: 'not_dispatched_precondition_changed',
          reason: 'observation changed before adapter dispatch',
          updatedAt: nowMs,
        );
        await repository.saveLease(lease.copyWith(state: LeaseState.released));
        return P2UiExecutionResult(
          action: _result(
            UiActionResultState.contradicted,
            graph,
            reason: 'pre-dispatch observation changed; re-observe and re-plan',
          ),
          callState: CallExecutionState.rejected,
          effectState: EffectExecutionState.observed,
          callId: callId,
          effectId: effectId,
          needsReobservation: true,
          reason: 'pre-dispatch observation changed; adapter was not invoked',
        );
      }
      context.checkBoundary();
      final atBoundary = await repository.findTask(task.id);
      if (atBoundary == null ||
          atBoundary.isSettled ||
          _cancellationBlocks(atBoundary.cancellation) ||
          atBoundary.currentRunId?.value != run.id.value) {
        throw StateError('task boundary changed at dispatch');
      }
    } on Object catch (error) {
      final nowMs = _clock().millisecondsSinceEpoch;
      await _writeCall(
        initialCall,
        CallExecutionState.rejected,
        reason: 'pre-dispatch boundary could not be confirmed; adapter was not invoked',
        updatedAt: nowMs,
      );
      await _writeEffect(
        initialEffect,
        EffectExecutionState.observed,
        verification: 'not_dispatched_precondition_failed',
        reason: 'pre-dispatch boundary failed before adapter invocation',
        updatedAt: nowMs,
      );
      await repository.saveLease(lease.copyWith(state: LeaseState.released));
      return P2UiExecutionResult(
        action: _result(
          UiActionResultState.contradicted,
          graph,
          reason: 'pre-dispatch boundary could not be confirmed',
        ),
        callState: CallExecutionState.rejected,
        effectState: EffectExecutionState.observed,
        callId: callId,
        effectId: effectId,
        needsReobservation: true,
        reason: error.toString(),
      );
    }

    // Dispatch is durable; the adapter call itself is the executing phase.
    // Recording it keeps `dispatched -> result_known` out of the state machine,
    // which deliberately requires an executing boundary in between.
    initialCall = await _writeCall(initialCall, CallExecutionState.executing);

    UiDispatchReceipt receipt;
    try {
      // Exactly one adapter invocation. No catch path below calls execute().
      receipt = await adapter.execute(plan, graph, graph.observation);
    } on Object catch (error) {
      return _finishUncertain(
        initialCall,
        initialEffect,
        lease,
        graph,
        'adapter execution failed',
        error.toString(),
      );
    }
    final uncertain = receipt.dispatchMayHaveOccurred;
    if (uncertain) {
      return _finishUncertain(
        initialCall,
        initialEffect,
        lease,
        graph,
        'adapter outcome uncertain',
        receipt.message,
      );
    }
    if (!receipt.accepted) {
      // No adapter dispatch occurred, but the committed boundary is retained
      // as evidence. An observed non-effect closes it without claiming success.
      await _writeCall(
        initialCall,
        CallExecutionState.rejected,
        reason: 'adapter rejected action',
      );
      await _writeEffect(
        initialEffect,
        EffectExecutionState.observed,
        verification: 'not_dispatched',
        reason: 'adapter rejected before dispatch',
      );
      await repository.saveLease(lease.copyWith(state: LeaseState.released));
      return P2UiExecutionResult(
        action: _result(
          UiActionResultState.contradicted,
          graph,
          receipt: receipt,
          reason: 'adapter rejected action',
        ),
        callState: CallExecutionState.rejected,
        effectState: EffectExecutionState.observed,
        callId: callId,
        effectId: effectId,
        needsReobservation: true,
        reason: 'adapter rejected action',
      );
    }
    if (!receipt.verified) {
      final changed = _observationChanged(receipt.postObservation, graph);
      final nowMs = _clock().millisecondsSinceEpoch;
      final resultKnown = await _writeCall(
        initialCall,
        CallExecutionState.resultKnown,
        reason: changed
            ? 'accepted; post-observation changed, business result unverified'
            : 'accepted but not verified',
        updatedAt: nowMs,
      );
      if (changed) {
        await _writeEffect(
          initialEffect,
          EffectExecutionState.observed,
          verification: 'post_observation_changed',
          reason: 'post-observation differs from the pre-dispatch observation',
          updatedAt: nowMs,
          receiptJson: <String, Object?>{
            'post_observation_digest': _observationDigest(
              receipt.postObservation!,
            ),
          },
        );
        final verified = await _writeCall(
          resultKnown,
          CallExecutionState.verified,
          updatedAt: nowMs,
        );
        await _saveCheckpoint(
          task: task,
          runId: run.id,
          call: verified,
          effect: initialEffect,
          argsDigest: binding.argsDigest,
          observationId: graph.observationId,
        );
        await repository.saveLease(
          lease.copyWith(state: LeaseState.released, releasedAt: nowMs),
        );
        return P2UiExecutionResult(
          action: _result(
            UiActionResultState.unverified,
            graph,
            receipt: receipt,
            reason: 'effect observed; business acceptance remains unverified',
          ),
          callState: CallExecutionState.verified,
          effectState: EffectExecutionState.observed,
          callId: callId,
          effectId: effectId,
          dispatched: true,
          needsReobservation: true,
          reason: 'effect observed; business acceptance remains unverified',
        );
      }
      await _writeEffect(
        initialEffect,
        EffectExecutionState.mayHaveOccurred,
        verification: 'unverified',
        reason: 'accepted but not verified',
        updatedAt: nowMs,
      );
      await repository.saveLease(
        lease.copyWith(state: LeaseState.released, releasedAt: nowMs),
      );
      return P2UiExecutionResult(
        action: _result(
          UiActionResultState.unverified,
          graph,
          receipt: receipt,
          reason: 'accepted but not verified',
        ),
        callState: CallExecutionState.resultKnown,
        effectState: EffectExecutionState.mayHaveOccurred,
        callId: callId,
        effectId: effectId,
        needsReobservation: true,
        reason: 'effect remains undecided; observe/reconcile only',
      );
    }

    final verifiedAt = _clock().millisecondsSinceEpoch;
    final resultKnown = await _writeCall(
      initialCall,
      CallExecutionState.resultKnown,
      updatedAt: verifiedAt,
    );
    await _writeEffect(
      initialEffect,
      EffectExecutionState.observed,
      verification: 'verified',
      updatedAt: verifiedAt,
    );
    await _saveCheckpoint(
      task: task,
      runId: run.id,
      call: await _writeCall(
        resultKnown,
        CallExecutionState.verified,
        updatedAt: verifiedAt,
      ),
      effect: initialEffect,
      argsDigest: binding.argsDigest,
      observationId: graph.observationId,
    );
    await repository.saveLease(
      lease.copyWith(state: LeaseState.released, releasedAt: verifiedAt),
    );
    return P2UiExecutionResult(
      action: _result(
        UiActionResultState.verified,
        graph,
        receipt: receipt,
        reason: 'action verified',
      ),
      callState: CallExecutionState.verified,
      effectState: EffectExecutionState.observed,
      callId: callId,
      effectId: effectId,
      dispatched: true,
      reason: 'action verified',
    );
  }

  /// Evidence-only reconciliation. This never invokes [UiAdapter.execute] and
  /// never replays an action. The runner supplies an explicit post-observation
  /// and non-empty verification evidence; only their digests are retained.
  Future<EffectRecord> reconcileEffect({
    required TaskId taskId,
    required RunId runId,
    required EffectId effectId,
    required UiObservation postObservation,
    required String verification,
  }) async {
    if (postObservation.id.trim().isEmpty || verification.trim().isEmpty) {
      throw ArgumentError(
        'reconciliation requires observation and verification evidence',
      );
    }
    final task = await repository.findTask(taskId);
    final run = await repository.findRun(runId);
    final effect = await repository.findEffect(effectId);
    if (task == null || run == null || effect == null) {
      throw StateError('reconciliation task/run/effect does not exist');
    }
    if (run.taskId.value != taskId.value ||
        effect.taskId.value != taskId.value ||
        effect.runId.value != runId.value) {
      throw StateError('reconciliation identity mismatch');
    }
    if (effect.state == EffectExecutionState.observed) return effect;
    if (effect.state != EffectExecutionState.mayHaveOccurred &&
        effect.state != EffectExecutionState.unknown) {
      throw StateError('effect ${effect.state.wire} is not reconcilable');
    }
    final call = await repository.findCall(effect.callId);
    if (call == null || call.runId.value != runId.value) {
      throw StateError('reconciliation call does not exist');
    }
    final nowMs = _clock().millisecondsSinceEpoch;
    var currentCall = call;
    if (currentCall.state == CallExecutionState.outcomeUncertain ||
        currentCall.state == CallExecutionState.unknown) {
      currentCall = await _writeCall(
        currentCall,
        CallExecutionState.reconciling,
        reason: 'explicit reconciliation evidence supplied',
        updatedAt: nowMs,
      );
    }
    if (currentCall.state == CallExecutionState.resultKnown ||
        currentCall.state == CallExecutionState.reconciling) {
      currentCall = await _writeCall(
        currentCall,
        CallExecutionState.verified,
        reason: 'effect reconciled from explicit evidence; no replay',
        updatedAt: nowMs,
      );
    } else if (currentCall.state != CallExecutionState.verified) {
      throw StateError('call ${currentCall.state.wire} cannot be reconciled');
    }
    final evidence = <String, Object?>{
      'post_observation_digest': _observationDigest(postObservation),
      'verification_digest': _textDigest(verification),
    };
    final EffectRecord observed;
    if (effect.state == EffectExecutionState.unknown) {
      // TaskStateMachine v1 has no unknown -> observed edge. This explicit,
      // evidence-bearing reconciliation is the sole authority for that edge;
      // timers, process exit and adapter silence can never reach it.
      observed = effect.copyWith(
        state: EffectExecutionState.observed,
        verification: 'reconciled',
        reason: 'explicit post-observation evidence; no replay',
        updatedAt: nowMs,
        receiptJson: evidence,
      );
      await repository.saveEffect(observed);
    } else {
      observed = await _writeEffect(
        effect,
        EffectExecutionState.observed,
        verification: 'reconciled',
        reason: 'explicit post-observation evidence; no replay',
        updatedAt: nowMs,
        receiptJson: evidence,
      );
    }
    await _saveCheckpoint(
      task: task,
      runId: runId,
      call: currentCall,
      effect: observed,
      argsDigest: call.argsDigest,
      observationId: postObservation.id,
    );
    for (final lease in await repository.listLeases(effect.target)) {
      if (lease.taskId.value == taskId.value &&
          lease.runId.value == runId.value &&
          (lease.state == LeaseState.reconciling ||
              lease.state == LeaseState.active)) {
        await repository.saveLease(
          lease.copyWith(state: LeaseState.released, releasedAt: nowMs),
        );
      }
    }
    return observed;
  }

  Future<void> _saveCheckpoint({
    required TaskRecord task,
    required RunId runId,
    required CallRecord call,
    required EffectRecord effect,
    required String argsDigest,
    required String observationId,
  }) async {
    final nowMs = _clock().millisecondsSinceEpoch;
    final events = await repository.listEvents(task.id);
    final checkpoint = CheckpointRecord(
      id: CheckpointId(_idFactory()),
      taskId: task.id,
      runId: runId,
      eventSequence: events.length,
      createdAt: nowMs,
      contentDigest: sha256
          .convert(
            utf8.encode(
              canonicalTaskJson(<String, Object?>{
                'call_id': call.id.value,
                'effect_id': effect.id.value,
                'args_digest': argsDigest,
                'observation_id': observationId,
              }),
            ),
          )
          .toString(),
      ownerId: task.ownerId,
      ownerEpoch: task.ownerEpoch,
    );
    await repository.saveCheckpoint(checkpoint);
    await repository.saveRun(
      (await repository.findRun(runId))!
          .copyWith(checkpointId: checkpoint.id, updatedAt: nowMs),
    );
  }

  UiSafetyState _safetyState(
    UiSafetyState external, {
    required List<CallRecord> calls,
    required List<EffectRecord> effects,
    required DateTime now,
  }) => UiSafetyState(
    keyguardLocked: external.keyguardLocked,
    screenLocked: external.screenLocked,
    cancelled: external.cancelled,
    unknownEffect:
        external.unknownEffect ||
        effects.any((effect) => effect.state == EffectExecutionState.unknown),
    reobservationRequired: external.reobservationRequired,
    stepsUsed: calls.where((call) => call.tool == uiActionToolName).length,
    writesUsed: calls
        .where(
          (call) =>
              call.tool == uiActionToolName &&
              call.receiptJson?['action_kind'] == UiActionKind.setText.wire,
        )
        .length,
    now: now,
  );

  Future<CallRecord> _writeCall(
    CallRecord call,
    CallExecutionState next, {
    String? reason,
    String? authorizationId,
    int? updatedAt,
  }) async {
    if (!_machine.isLegalCallTransition(call.state, next)) {
      throw StateError(
        'illegal UI call transition ${call.state.wire} -> ${next.wire}',
      );
    }
    final changed = call.copyWith(
      state: next,
      reason: reason,
      authorizationId: authorizationId,
      updatedAt: updatedAt,
    );
    await repository.saveCall(changed);
    return changed;
  }

  Future<EffectRecord> _writeEffect(
    EffectRecord effect,
    EffectExecutionState next, {
    String? reason,
    String? verification,
    int? updatedAt,
    Map<String, Object?>? receiptJson,
  }) async {
    if (effect.state != next &&
        !_machine.isLegalEffectTransition(effect.state, next)) {
      throw StateError(
        'illegal UI effect transition ${effect.state.wire} -> ${next.wire}',
      );
    }
    final changed = effect.copyWith(
      state: next,
      reason: reason,
      verification: verification,
      updatedAt: updatedAt,
      receiptJson: receiptJson,
    );
    await repository.saveEffect(changed);
    return changed;
  }

  Future<void> _markUncertain({
    required CallRecord call,
    required EffectRecord effect,
    required String reason,
  }) async {
    final now = _clock().millisecondsSinceEpoch;
    await _writeCall(
      call,
      CallExecutionState.outcomeUncertain,
      reason: reason,
      updatedAt: now,
    );
    await _writeEffect(
      effect,
      EffectExecutionState.unknown,
      reason: reason,
      updatedAt: now,
    );
  }

  Future<P2UiExecutionResult> _finishUncertain(
    CallRecord call,
    EffectRecord effect,
    LeaseRecord lease,
    UiGraph graph,
    String reason,
    String detail,
  ) async {
    await _markUncertain(call: call, effect: effect, reason: reason);
    await repository.saveLease(lease.copyWith(state: LeaseState.reconciling));
    return P2UiExecutionResult(
      action: _result(
        UiActionResultState.unknown,
        graph,
        dispatchMayHaveOccurred: true,
        reason: reason,
      ),
      callState: CallExecutionState.outcomeUncertain,
      effectState: EffectExecutionState.unknown,
      callId: call.id,
      effectId: effect.id,
      dispatched: true,
      needsReobservation: true,
      reconciling: true,
      reason: reason,
    );
  }

  Future<void> _abandonLease(LeaseRecord lease) async {
    final current = await repository.findLease(lease.id);
    if (current != null && current.state == LeaseState.active) {
      await repository.saveLease(current.copyWith(state: LeaseState.released));
    }
  }

  P2UiExecutionResult _noDispatch(
    UiGraph graph,
    CallExecutionState state, {
    required String reason,
    bool needsReobservation = false,
    bool reconciling = false,
    bool cancelling = false,
  }) => P2UiExecutionResult(
    action: _result(
      state == CallExecutionState.outcomeUncertain
          ? UiActionResultState.unknown
          : UiActionResultState.contradicted,
      graph,
      dispatchMayHaveOccurred: state == CallExecutionState.outcomeUncertain,
      reason: reason,
    ),
    callState: state,
    needsReobservation: needsReobservation,
    reconciling: reconciling,
    reason: reason,
  );

  UiActionResult _result(
    UiActionResultState state,
    UiGraph graph, {
    UiDispatchReceipt? receipt,
    bool dispatchMayHaveOccurred = false,
    required String reason,
  }) => UiActionResult(
    state: state,
    receipt:
        receipt ??
        UiDispatchReceipt(
          accepted: false,
          verified: false,
          dispatchMayHaveOccurred: dispatchMayHaveOccurred,
          code: 'p2_gateway',
          message: reason,
        ),
    evidence: <String, Object?>{
      'observation_id': graph.observationId,
      'reason': reason,
      'pending_effect': state == UiActionResultState.unknown,
    },
  );
}

typedef P2UiClock = DateTime Function();

bool authorizationForRunIsCurrent(
  RunRecord run,
  UiAuthorizationEnvelope authorization,
) {
  final raw = run.modelSnapshot['ui_authorization'];
  return raw is Map &&
      canonicalTaskJson(raw) == canonicalTaskJson(envelopeJson(authorization));
}

bool _cancellationBlocks(CancellationState state) =>
    state == CancellationState.requested ||
    state == CancellationState.confirmed ||
    state == CancellationState.unknown;

bool _observationChanged(UiObservation? post, UiGraph pre) {
  if (post == null) return false;
  final before = pre.observation;
  return post.generation != before.generation ||
      post.packageName != before.packageName ||
      post.windowId != before.windowId ||
      post.displayId != before.displayId;
}

String _observationDigest(UiObservation observation) => _textDigest(
  canonicalTaskJson(<String, Object?>{
    'id': observation.id,
    'generation': observation.generation,
    'package_name': observation.packageName,
    'window_id': observation.windowId,
    'display_id': observation.displayId,
    'window_active': observation.windowActive,
    'window_focused': observation.windowFocused,
  }),
);

bool _sameObservation(UiObservation current, UiObservation planned) =>
    current.generation == planned.generation &&
    current.windowId == planned.windowId &&
    current.packageName == planned.packageName &&
    current.displayId == planned.displayId;

String _resourceKey(UiGraph graph) =>
    'ui:display=${graph.displayId}:window=${graph.windowId}'
    ':package=${graph.packageName}';

Map<String, Object?> _bindingArgs(UiActionPlan plan, UiGraph graph) =>
    <String, Object?>{
      'observation_id': graph.observationId,
      'generation': graph.generation,
      'display_id': graph.displayId,
      'window_id': graph.windowId,
      'package_name': graph.packageName,
      'kind': plan.kind.wire,
      'target': plan.target,
      // Raw setText values are deliberately excluded from persisted digests'
      // source material. The digest still commits to their exact canonical
      // value without exposing it in records or logs.
      'text_digest': plan.text == null ? null : _textDigest(plan.text!),
      'direction': plan.direction,
      'app_query': plan.appQuery,
    };

String _textDigest(String text) => sha256.convert(utf8.encode(text)).toString();
