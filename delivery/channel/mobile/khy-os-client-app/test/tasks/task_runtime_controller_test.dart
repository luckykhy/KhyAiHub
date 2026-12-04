import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/tasks/task_approval_bridge.dart';
import 'package:khy_os_client/core/tasks/task_models.dart';
import 'package:khy_os_client/core/tasks/task_runtime_controller.dart';
import 'package:khy_os_client/core/ui_agent/ui_models.dart';
import 'package:khy_os_client/core/ui_agent/ui_safety_policy.dart';
import 'package:khy_os_client/core/wechat/wechat_approval_bridge.dart';

import '../ui_agent/p2_test_support.dart';
import 'fake_task_repository.dart';

void main() {
  late FakeTaskRepository repository;
  late FakeApprovalChannel channel;
  late FakeClock clock;

  setUp(() {
    repository = FakeTaskRepository();
    channel = FakeApprovalChannel(WechatApprovalDecision.allow);
    clock = FakeClock(DateTime.utc(2026, 12, 3, 12));
    channel.onRequest = () =>
        clock.now = clock.now.add(const Duration(seconds: 1));
  });

  TaskRuntimeController controller({bool recoveryUnknown = false}) =>
      TaskRuntimeController(
        repository: repository,
        approvals: TaskApprovalBridge(repository: repository, channel: channel),
        clock: clock.call,
        processRecoveryUnknown: recoveryUnknown,
      );

  Future<TaskRuntimeController> admitted() async {
    final runtime = controller();
    final result = await runtime.admitUiTask(
      taskId: const TaskId('task-1'),
      runId: const RunId('run-1'),
      sessionId: 'conversation-1',
      spec: taskSpec(),
      target: 'ui:display=0:window=window-1:package=com.example.app',
    );
    expect(result.conflict, isFalse);
    return runtime;
  }

  test(
    'admission binds ConversationDB session and stores sanitized scope',
    () async {
      await admitted();
      final task = (await repository.findTask(const TaskId('task-1')))!;
      final run = (await repository.findRun(const RunId('run-1')))!;
      expect(task.sessionId, 'conversation-1');
      expect(task.route, TaskRoute.localAgent);
      expect(run.modelSnapshot.containsKey('ui_authorization'), isFalse);
      expect(run.driverSnapshot['goal_digest'], uiGoalDigest(taskSpec().goal));
      expect(run.driverSnapshot.toString(), isNot(contains(taskSpec().goal)));
    },
  );

  test(
    'one task approval generates an envelope and is consumed once',
    () async {
      final runtime = await admitted();
      final first = await runtime.authorizeUiTask(
        taskId: const TaskId('task-1'),
        runId: const RunId('run-1'),
        approvalId: 'approval-task',
        allowedActionKinds: const <UiActionKind>{
          UiActionKind.click,
          UiActionKind.setText,
        },
      );
      expect(first.accepted, isTrue);
      expect(first.envelope!.goalDigest, uiGoalDigest(taskSpec().goal));
      expect(channel.requests, 1);
      expect(channel.tools.single, 'ui.authorize_task');
      expect(channel.params.single['allowed_action_kinds'], [
        'click',
        'set_text',
      ]);
      expect(channel.params.single['max_writes'], 1);
      expect(channel.params.single['acceptance_criteria'], isNotEmpty);
      expect(
        (await repository.findApproval('approval-task'))!.state,
        ActionApprovalState.consumed,
      );

      final second = await runtime.authorizeUiTask(
        taskId: const TaskId('task-1'),
        runId: const RunId('run-1'),
        approvalId: 'approval-task',
        allowedActionKinds: const <UiActionKind>{
          UiActionKind.click,
          UiActionKind.setText,
        },
      );
      expect(second.accepted, isTrue);
      expect(
        channel.requests,
        1,
        reason: 'duplicate authorization creates no grant',
      );
      final run = (await repository.findRun(const RunId('run-1')))!;
      expect(run.modelSnapshot['ui_authorization'], isNotNull);
    },
  );

  test('changed approval parameters are refused', () async {
    final runtime = await admitted();
    await runtime.authorizeUiTask(
      taskId: const TaskId('task-1'),
      runId: const RunId('run-1'),
      approvalId: 'approval-task',
      allowedActionKinds: const <UiActionKind>{UiActionKind.click},
    );
    final changed = await runtime.authorizeUiTask(
      taskId: const TaskId('task-1'),
      runId: const RunId('run-1'),
      approvalId: 'approval-task',
      allowedActionKinds: const <UiActionKind>{UiActionKind.setText},
    );
    expect(changed.accepted, isFalse);
    expect(changed.reason, contains('binding changed'));
  });

  test(
    'expired and changed-goal authorizations are refused by policy',
    () async {
      final runtime = await admitted();
      final authorized = await runtime.authorizeUiTask(
        taskId: const TaskId('task-1'),
        runId: const RunId('run-1'),
        approvalId: 'approval-task',
        allowedActionKinds: const <UiActionKind>{UiActionKind.click},
      );
      clock.now = clock.now.add(const Duration(minutes: 3));
      final run = (await repository.findRun(const RunId('run-1')))!;
      expect(
        evaluate(
          taskSpec(),
          authorized.envelope!,
          graph(),
          plan(),
          state: UiSafetyState(now: clock.now),
        ).outcome,
        UiSafetyOutcome.hardStop,
      );
      final stored = runtime.authorizationForRun(run);
      expect(
        stored,
        isNotNull,
        reason: 'stored grant remains auditable after expiry',
      );
      final changedGoal = evaluate(
        taskSpec(goal: 'a different goal'),
        stored!,
        graph(),
        plan(),
        state: UiSafetyState(now: clock.call()),
      );
      expect(changedGoal.outcome, UiSafetyOutcome.hardStop);
    },
  );

  test('done requires explicit acceptance and non-empty output', () async {
    final runtime = await admitted();
    for (final explicit in <bool>[false, true]) {
      final result = await runtime.settle(
        taskId: const TaskId('task-1'),
        runId: const RunId('run-1'),
        verdict: TaskVerdict.done,
        endReason: TaskEndReason.accepted,
        summary: explicit ? '' : 'verified result',
        doneExplicitlyAccepted: explicit,
      );
      expect(result.accepted, isFalse);
    }
  });

  test('process recovery unknown cannot settle done', () async {
    final runtime = controller(recoveryUnknown: true);
    await runtime.admitUiTask(
      taskId: const TaskId('task-1'),
      runId: const RunId('run-1'),
      sessionId: 'conversation-1',
      spec: taskSpec(),
      target: 'target',
    );
    final result = await runtime.settle(
      taskId: const TaskId('task-1'),
      runId: const RunId('run-1'),
      verdict: TaskVerdict.done,
      endReason: TaskEndReason.recovered,
      summary: 'result exists',
      doneExplicitlyAccepted: true,
    );
    expect(result.accepted, isFalse);
    expect(result.reason, contains('known recovery'));
  });
}
