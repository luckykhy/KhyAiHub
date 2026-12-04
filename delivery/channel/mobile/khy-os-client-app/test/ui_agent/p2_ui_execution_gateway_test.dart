import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/tasks/task_approval_bridge.dart';
import 'package:khy_os_client/core/tasks/task_cancellation.dart';
import 'package:khy_os_client/core/tasks/task_models.dart';
import 'package:khy_os_client/core/tasks/task_runtime_controller.dart';
import 'package:khy_os_client/core/ui_agent/p2_ui_execution_gateway.dart';
import 'package:khy_os_client/core/ui_agent/ui_adapter.dart';
import 'package:khy_os_client/core/ui_agent/ui_models.dart';
import 'package:khy_os_client/core/ui_agent/ui_safety_policy.dart';
import 'package:khy_os_client/core/wechat/wechat_approval_bridge.dart';

import '../tasks/fake_task_repository.dart';
import 'p2_test_support.dart';

final class FakeUiAdapter implements UiAdapter {
  FakeUiAdapter();

  final List<UiActionPlan> executed = <UiActionPlan>[];
  final List<UiObservation> observations = <UiObservation>[];
  final List<UiDispatchReceipt> outcomes = <UiDispatchReceipt>[];
  final List<Object> errors = <Object>[];
  Future<void> Function()? beforeExecute;

  @override
  Future<UiObservation> observe() async {
    final value = observations.isNotEmpty
        ? observations.removeAt(0)
        : observation();
    return value;
  }

  @override
  Future<UiDispatchReceipt> execute(
    UiActionPlan plan,
    UiGraph graph,
    UiObservation observation,
  ) async {
    executed.add(plan);
    if (beforeExecute != null) await beforeExecute!();
    if (errors.isNotEmpty) throw errors.removeAt(0);
    if (outcomes.isNotEmpty) return outcomes.removeAt(0);
    return const UiDispatchReceipt(
      accepted: true,
      verified: true,
      dispatchMayHaveOccurred: false,
    );
  }
}

UiDispatchReceipt verifiedReceipt() => const UiDispatchReceipt(
  accepted: true,
  verified: true,
  dispatchMayHaveOccurred: false,
);

void main() {
  late FakeTaskRepository repository;
  late FakeUiAdapter adapter;
  late FakeApprovalChannel channel;
  late FakeClock clock;
  late TaskRuntimeController runtime;
  late P2UiExecutionGateway gateway;
  late UiAuthorizationEnvelope authorization;

  setUp(() async {
    repository = FakeTaskRepository();
    adapter = FakeUiAdapter();
    channel = FakeApprovalChannel(WechatApprovalDecision.allow);
    clock = FakeClock(DateTime.utc(2026, 12, 3, 12));
    channel.onRequest = () =>
        clock.now = clock.now.add(const Duration(seconds: 1));
    runtime = TaskRuntimeController(
      repository: repository,
      approvals: TaskApprovalBridge(repository: repository, channel: channel),
      clock: clock.call,
    );
    await runtime.admitUiTask(
      taskId: const TaskId('task-1'),
      runId: const RunId('run-1'),
      sessionId: 'conversation-1',
      spec: taskSpec(),
      target: 'ui:display=0:window=window-1:package=com.example.app',
    );
    final result = await runtime.authorizeUiTask(
      taskId: const TaskId('task-1'),
      runId: const RunId('run-1'),
      approvalId: 'task-approval',
      allowedActionKinds: const <UiActionKind>{
        UiActionKind.click,
        UiActionKind.setText,
      },
    );
    authorization = result.envelope!;
    gateway = P2UiExecutionGateway(
      repository: repository,
      adapter: adapter,
      approvals: TaskApprovalBridge(repository: repository, channel: channel),
      clock: clock.call,
      idFactory: _sequence('id'),
    );
  });

  Future<P2UiExecutionResult> execute({
    UiGraph? currentGraph,
    UiActionPlan? currentPlan,
    UiSafetyState state = const UiSafetyState(),
  }) async {
    final task = (await repository.findTask(const TaskId('task-1')))!;
    return gateway.execute(
      context: runtime.executionContext(
        CancellationToken(
          taskId: task.id,
          runId: const RunId('run-1'),
          ownerEpoch: task.ownerEpoch,
          state: task.cancellation,
        ),
      ),
      taskSpec: taskSpec(),
      run: (await repository.findRun(const RunId('run-1')))!,
      authorization: authorization,
      graph: currentGraph ?? graph(),
      plan: currentPlan ?? plan(),
      externalState: state,
    );
  }

  test(
    'one task approval covers multiple actions without more prompts',
    () async {
      final first = await execute();
      final second = await execute();
      expect(first.callState, CallExecutionState.verified);
      expect(second.callState, CallExecutionState.verified);
      expect(adapter.executed.length, 2);
      expect(channel.requests, 1);
      expect(channel.tools.single, 'ui.authorize_task');
      expect(
        (await runtime.project(const TaskId('task-1'))).stepIndex,
        3,
        reason: 'two action calls plus the non-dispatched authorization call',
      );
    },
  );

  test('high-risk action asks exact approval and stores no raw text', () async {
    final result = await execute(
      currentGraph: graph(risk: const <UiRisk>{UiRisk.payment}),
      currentPlan: plan(kind: UiActionKind.setText, text: 'secret-value'),
    );
    expect(result.callState, CallExecutionState.verified);
    expect(channel.requests, 2);
    expect(channel.tools.last, uiActionToolName);
    expect(channel.params.last['kind'], 'set_text');
    expect(channel.params.last['text_digest'], isNotEmpty);
    expect(channel.params.last.toString(), isNot(contains('secret-value')));
    final call = (await repository.findCall(result.callId!))!;
    final approval = (await repository.findApproval(call.authorizationId!))!;
    expect(approval.state, ActionApprovalState.consumed);
    expect(call.receiptJson.toString(), isNot(contains('secret-value')));
    expect(call.toJson().toString(), isNot(contains('secret-value')));
  });

  test('pre-dispatch call and may-have-occurred effect are durable', () async {
    adapter.beforeExecute = () async {
      final calls = await repository.listCalls(const RunId('run-1'));
      final effects = await repository.listEffects(const TaskId('task-1'));
      final action = calls.singleWhere((call) => call.tool == uiActionToolName);
      expect(action.state, CallExecutionState.executing);
      expect(effects.single.state, EffectExecutionState.mayHaveOccurred);
      expect(effects.single.startedBoundaryAt, isNotNull);
    };
    final result = await execute();
    expect(result.callState, CallExecutionState.verified);
    expect(adapter.beforeExecute, isNotNull);
  });

  test('action approval is one-time and changed binding is refused', () async {
    final result = await execute(
      currentGraph: graph(risk: const <UiRisk>{UiRisk.payment}),
    );
    final call = (await repository.findCall(result.callId!))!;
    final approval = (await repository.findApproval(call.authorizationId!))!;
    expect(approval.state, ActionApprovalState.consumed);
    final binding = ActionBinding(
      taskId: call.taskId,
      runId: call.runId,
      callId: call.id,
      tool: call.tool,
      args: const <String, Object?>{'changed': true},
      target: call.target,
      policyVersion: approval.policyVersion,
    );
    final bridge = TaskApprovalBridge(repository: repository, channel: channel);
    final replay = await bridge.redeem(
      approvalId: approval.id,
      binding: binding,
      nowMs: clock.ms,
    );
    expect(replay.status, ApprovalRedemptionStatus.bindingMismatch);
  });

  test(
    'unknown dispatch is never replayed and forces reconciliation',
    () async {
      adapter.outcomes.add(
        const UiDispatchReceipt(
          accepted: true,
          verified: false,
          dispatchMayHaveOccurred: true,
        ),
      );
      final first = await execute();
      expect(first.callState, CallExecutionState.outcomeUncertain);
      expect(first.effectState, EffectExecutionState.unknown);
      expect(first.reconciling, isTrue);
      final second = await execute();
      expect(second.callState, CallExecutionState.rejected);
      expect(adapter.executed.length, 1);
      expect(
        (await repository.listCalls(const RunId('run-1')))
            .where((call) => call.tool == uiActionToolName)
            .single
            .state,
        CallExecutionState.outcomeUncertain,
      );
    },
  );

  test('adapter exception remains unknown and is not retried', () async {
    adapter.errors.add(StateError('transport broke'));
    final first = await execute();
    expect(first.action.state, UiActionResultState.unknown);
    expect(first.effectState, EffectExecutionState.unknown);
    await execute();
    expect(adapter.executed.length, 1);
  });

  test(
    'cancellation requested after admission produces zero new dispatch',
    () async {
      final token = await runtime.cancel(
        taskId: const TaskId('task-1'),
        runId: const RunId('run-1'),
      );
      expect(token.state, CancellationState.requested);
      final result = await execute();
      expect(result.callState, CallExecutionState.rejected);
      expect(result.dispatched, isFalse);
      expect(adapter.executed, isEmpty);
      expect(
        (await repository.listCalls(const RunId('run-1')))
            .where((call) => call.tool == uiActionToolName),
        isEmpty,
      );
    },
  );

  test('unconfirmed cancellation cannot be settled as done', () async {
    await runtime.cancel(
      taskId: const TaskId('task-1'),
      runId: const RunId('run-1'),
    );
    final result = await runtime.settle(
      taskId: const TaskId('task-1'),
      runId: const RunId('run-1'),
      verdict: TaskVerdict.done,
      endReason: TaskEndReason.accepted,
      summary: 'should not complete',
      doneExplicitlyAccepted: true,
    );
    expect(result.accepted, isFalse);
    expect(result.reason, contains('done requires'));
    expect(result.reason, contains('no cancellation'));
  });

  test('resource lease excludes another executor on same window', () async {
    final lease = LeaseRecord(
      id: const LeaseId('other-lease'),
      resourceKey: 'ui:display=0:window=window-1:package=com.example.app',
      holderId: 'other-task',
      taskId: const TaskId('task-1'),
      runId: const RunId('run-1'),
      ownerEpoch: 1,
      grantedAt: clock.ms,
      expiresAt: clock.ms + 10000,
    );
    expect(
      (await repository.acquireLease(lease)).status,
      LeaseAcquisitionStatus.acquired,
    );
    final result = await execute();
    expect(result.callState, CallExecutionState.rejected);
    expect(result.reason, contains('lease unavailable'));
    expect(adapter.executed, isEmpty);
  });

  test('verified action persists checkpoint and updates run pointer', () async {
    final result = await execute();
    expect(result.effectState, EffectExecutionState.observed);
    final checkpoints = await repository.listCheckpoints(
      const TaskId('task-1'),
    );
    expect(checkpoints, hasLength(1));
    expect(checkpoints.single.pendingCallIds, isEmpty);
    expect(checkpoints.single.pendingEffectIds, isEmpty);
    final run = (await repository.findRun(const RunId('run-1')))!;
    expect(run.checkpointId, checkpoints.single.id);
  });

  test('explicit done with verified evidence projects done', () async {
    await execute();
    final settlement = await runtime.settle(
      taskId: const TaskId('task-1'),
      runId: const RunId('run-1'),
      verdict: TaskVerdict.done,
      endReason: TaskEndReason.accepted,
      summary: 'requested page visible',
      doneExplicitlyAccepted: true,
    );
    expect(settlement.accepted, isTrue);
    expect((await runtime.project(const TaskId('task-1'))).phase.name, 'done');
  });

  test('accepted click with changed postObservation can continue', () async {
    adapter.outcomes.add(
      UiDispatchReceipt(
        accepted: true,
        verified: false,
        dispatchMayHaveOccurred: false,
        postObservation: observation(id: 'obs-2', generation: 2),
      ),
    );
    final first = await execute();
    expect(first.action.state, UiActionResultState.unverified);
    expect(first.callState, CallExecutionState.verified);
    expect(first.effectState, EffectExecutionState.observed);
    expect(first.reconciling, isFalse);
    expect(first.needsReobservation, isTrue);
    final second = await execute();
    expect(second.callState, CallExecutionState.verified);
    expect(adapter.executed.length, 2);
    expect(channel.requests, 1);
  });

  test(
    'unchanged effect blocks identical replay but allows a different action',
    () async {
      adapter.outcomes.add(
        const UiDispatchReceipt(
          accepted: true,
          verified: false,
          dispatchMayHaveOccurred: false,
        ),
      );
      final first = await execute();
      expect(first.effectState, EffectExecutionState.mayHaveOccurred);
      expect(first.reconciling, isFalse);
      final replay = await execute();
      expect(replay.callState, CallExecutionState.rejected);
      expect(replay.reason, contains('identical action'));
      final different = await execute(
        currentPlan: plan(kind: UiActionKind.setText, text: 'hello'),
      );
      expect(different.callState, CallExecutionState.verified);
      expect(adapter.executed.length, 2);
      final blockedDone = await runtime.settle(
        taskId: const TaskId('task-1'),
        runId: const RunId('run-1'),
        verdict: TaskVerdict.done,
        endReason: TaskEndReason.accepted,
        summary: 'page visible',
        doneExplicitlyAccepted: true,
      );
      expect(blockedDone.accepted, isFalse);
    },
  );

  test(
    'explicit reconciliation closes mayHaveOccurred and permits done',
    () async {
      adapter.outcomes.add(
        const UiDispatchReceipt(
          accepted: true,
          verified: false,
          dispatchMayHaveOccurred: false,
        ),
      );
      final first = await execute();
      final observed = await gateway.reconcileEffect(
        taskId: const TaskId('task-1'),
        runId: const RunId('run-1'),
        effectId: first.effectId!,
        postObservation: observation(id: 'obs-reconciled', generation: 2),
        verification: 'next page is visible',
      );
      expect(observed.state, EffectExecutionState.observed);
      expect(observed.verification, 'reconciled');
      expect(observed.receiptJson!['post_observation_digest'], isNotEmpty);
      expect(observed.receiptJson!['verification_digest'], isNotEmpty);
      expect(
        observed.receiptJson.toString(),
        isNot(contains('next page is visible')),
      );
      expect(
        adapter.executed.length,
        1,
        reason: 'reconciliation never replays',
      );
      final settlement = await runtime.settle(
        taskId: const TaskId('task-1'),
        runId: const RunId('run-1'),
        verdict: TaskVerdict.done,
        endReason: TaskEndReason.accepted,
        summary: 'page visible',
        doneExplicitlyAccepted: true,
      );
      expect(settlement.accepted, isTrue);
    },
  );

  test(
    'unknown effect requires explicit evidence and reconciles without replay',
    () async {
      adapter.outcomes.add(
        const UiDispatchReceipt(
          accepted: true,
          verified: false,
          dispatchMayHaveOccurred: true,
        ),
      );
      final first = await execute();
      await expectLater(
        gateway.reconcileEffect(
          taskId: const TaskId('task-1'),
          runId: const RunId('run-1'),
          effectId: first.effectId!,
          postObservation: observation(id: 'obs-reconciled'),
          verification: '',
        ),
        throwsArgumentError,
      );
      expect(
        (await repository.findEffect(first.effectId!))!.state,
        EffectExecutionState.unknown,
      );
      final observed = await gateway.reconcileEffect(
        taskId: const TaskId('task-1'),
        runId: const RunId('run-1'),
        effectId: first.effectId!,
        postObservation: observation(id: 'obs-reconciled', generation: 2),
        verification: 'effect confirmed by explicit observation',
      );
      expect(observed.state, EffectExecutionState.observed);
      expect(
        (await repository.findCall(first.callId!))!.state,
        CallExecutionState.verified,
      );
      expect(adapter.executed.length, 1);
    },
  );

  test(
    'done is blocked by an undecided effect after accepted action',
    () async {
      adapter.outcomes.add(
        const UiDispatchReceipt(
          accepted: true,
          verified: false,
          dispatchMayHaveOccurred: false,
        ),
      );
      final result = await execute();
      expect(result.callState, CallExecutionState.resultKnown);
      expect(result.effectState, EffectExecutionState.mayHaveOccurred);
      final settlement = await runtime.settle(
        taskId: const TaskId('task-1'),
        runId: const RunId('run-1'),
        verdict: TaskVerdict.done,
        endReason: TaskEndReason.accepted,
        summary: 'page visible',
        doneExplicitlyAccepted: true,
      );
      expect(settlement.accepted, isFalse);
      expect(settlement.reason, contains('unresolved'));
    },
  );

  test(
    'pre-dispatch observation change is rejected without adapter execute',
    () async {
      adapter.observations.add(observation(id: 'obs-new', generation: 2));
      final result = await execute();
      expect(result.callState, CallExecutionState.rejected);
      expect(result.effectState, EffectExecutionState.observed);
      expect(result.reconciling, isFalse);
      expect(result.needsReobservation, isTrue);
      expect(adapter.executed, isEmpty);
    },
  );

  test('max steps and write budget hard-stop without dispatch', () async {
    await execute();
    final limited = P2UiExecutionGateway(
      repository: repository,
      adapter: adapter,
      approvals: TaskApprovalBridge(repository: repository, channel: channel),
      clock: clock.call,
      idFactory: _sequence('limited'),
    );
    final task = (await repository.findTask(const TaskId('task-1')))!;
    final second = await limited.execute(
      context: runtime.executionContext(
        CancellationToken(
          taskId: task.id,
          runId: const RunId('run-1'),
          ownerEpoch: task.ownerEpoch,
        ),
      ),
      taskSpec: taskSpec(maxSteps: 1),
      run: (await repository.findRun(const RunId('run-1')))!,
      authorization: authorization,
      graph: graph(),
      plan: plan(),
    );
    expect(second.callState, CallExecutionState.rejected);
    expect(adapter.executed.length, 1);

    final write = await execute(
      currentPlan: plan(kind: UiActionKind.setText, text: 'hello'),
    );
    expect(write.callState, CallExecutionState.verified);
    final overBudget = await execute(
      currentPlan: plan(kind: UiActionKind.setText, text: 'again'),
    );
    expect(overBudget.callState, CallExecutionState.rejected);
    expect(adapter.executed.length, 2);
  });

  test(
    'hard-stop and stale observation never dispatch or create calls',
    () async {
      final hardStop = await execute(
        state: const UiSafetyState(unknownEffect: true),
      );
      expect(hardStop.callState, CallExecutionState.rejected);
      final stale = await execute(
        currentPlan: plan(observationId: 'old-observation'),
      );
      expect(stale.callState, CallExecutionState.rejected);
      expect(stale.needsReobservation, isTrue);
      expect(adapter.executed, isEmpty);
      expect(
        (await repository.listCalls(const RunId('run-1')))
            .where((call) => call.tool == uiActionToolName),
        isEmpty,
      );
    },
  );

  for (final mismatch in <String>[
    'generation',
    'window',
    'package',
    'display',
  ]) {
    test(
      'pre-dispatch $mismatch mismatch fails closed without execute',
      () async {
        adapter.observations.add(
          observation(
            id: 'obs-1',
            generation: mismatch == 'generation' ? 2 : 1,
            windowId: mismatch == 'window' ? 'other-window' : 'window-1',
            packageName: mismatch == 'package'
                ? 'com.example.other'
                : 'com.example.app',
            displayId: mismatch == 'display' ? 1 : 0,
          ),
        );
        final result = await execute();
        expect(result.callState, CallExecutionState.rejected);
        expect(result.effectState, EffectExecutionState.observed);
        expect(result.reconciling, isFalse);
        expect(result.needsReobservation, isTrue);
        expect(adapter.executed, isEmpty);
      },
    );
  }

  test(
    'adapter refusal records rejected call and observed non-effect',
    () async {
      adapter.outcomes.add(
        const UiDispatchReceipt(
          accepted: false,
          verified: false,
          dispatchMayHaveOccurred: false,
          message: 'target refused',
        ),
      );
      final result = await execute();
      expect(result.callState, CallExecutionState.rejected);
      expect(result.effectState, EffectExecutionState.observed);
      final effect = (await repository.findEffect(result.effectId!))!;
      expect(effect.verification, 'not_dispatched');
    },
  );
}

String Function() _sequence(String prefix) {
  var index = 0;
  return () => '$prefix-${index++}';
}
