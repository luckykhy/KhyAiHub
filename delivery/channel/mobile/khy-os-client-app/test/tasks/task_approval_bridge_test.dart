import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/tasks/task_approval_bridge.dart';
import 'package:khy_os_client/core/tasks/task_models.dart';
import 'package:khy_os_client/core/wechat/wechat_approval_bridge.dart';

import 'fake_task_repository.dart';
import 'task_fixture.dart';

final class FakeApprovalChannel implements ApprovalChannel {
  FakeApprovalChannel(this.decision);
  final WechatApprovalDecision decision;
  int requests = 0;

  @override
  Future<WechatApprovalDecision> request({
    required String toolName,
    required Map<String, dynamic> params,
    String? reasoning,
  }) async {
    requests++;
    return decision;
  }
}

ActionBinding binding({
  Map<String, Object?> args = const <String, Object?>{'command': 'echo ok'},
  String target = 'device-1',
  String policy = 'policy-1',
}) => ActionBinding(
  taskId: const TaskId('task-1'),
  runId: const RunId('run-1'),
  callId: const CallId('call-1'),
  tool: 'exec',
  args: args,
  target: target,
  policyVersion: policy,
);

void main() {
  late FakeTaskRepository repository;
  late TaskApprovalBridge bridge;
  setUp(() async {
    repository = (await makeFixture()).repository;
    bridge = TaskApprovalBridge(
      repository: repository,
      channel: FakeApprovalChannel(WechatApprovalDecision.allow),
    );
  });

  test(
    'grant binds task/run/call/tool/args/target/policy and redeems once',
    () async {
      final grant = await bridge.request(
        approvalId: 'approval-1',
        binding: binding(),
        nowMs: 100,
      );
      expect(grant.argsDigest, binding().argsDigest);
      expect(grant.taskId.value, 'task-1');
      expect(grant.runId.value, 'run-1');
      expect(grant.callId.value, 'call-1');
      expect(grant.target, 'device-1');
      expect(grant.policyVersion, 'policy-1');

      final allowed = await bridge.redeem(
        approvalId: 'approval-1',
        binding: binding(),
        nowMs: 200,
      );
      expect(allowed.status, ApprovalRedemptionStatus.allowed);
      expect(allowed.grant!.state, ActionApprovalState.consumed);
      final replay = await bridge.redeem(
        approvalId: 'approval-1',
        binding: binding(),
        nowMs: 201,
      );
      expect(replay.status, ApprovalRedemptionStatus.consumed);
    },
  );

  test(
    'changed args, target or policy fail closed without consuming',
    () async {
      await bridge.request(
        approvalId: 'approval-1',
        binding: binding(),
        nowMs: 100,
      );
      for (final changed in <ActionBinding>[
        binding(args: <String, Object?>{'command': 'rm important'}),
        binding(target: 'device-2'),
        binding(policy: 'policy-2'),
      ]) {
        final result = await bridge.redeem(
          approvalId: 'approval-1',
          binding: changed,
          nowMs: 200,
        );
        expect(result.status, ApprovalRedemptionStatus.bindingMismatch);
      }
      expect(
        (await repository.findApproval('approval-1'))!.state,
        ActionApprovalState.approved,
      );
    },
  );

  test(
    'expired grant and approvalId reuse with changed args fail closed',
    () async {
      await bridge.request(
        approvalId: 'approval-1',
        binding: binding(),
        nowMs: 100,
      );
      final expired = await bridge.redeem(
        approvalId: 'approval-1',
        binding: binding(),
        nowMs: 100 + 120000,
      );
      expect(expired.status, ApprovalRedemptionStatus.expired);
      await expectLater(
        bridge.request(
          approvalId: 'approval-1',
          binding: binding(args: <String, Object?>{'command': 'different'}),
          nowMs: 200,
        ),
        throwsStateError,
      );
    },
  );

  test('pending, denied and missing grants do not allow execution', () async {
    expect(
      (await bridge.redeem(
        approvalId: 'missing',
        binding: binding(),
        nowMs: 200,
      )).status,
      ApprovalRedemptionStatus.missing,
    );
    final pending = ActionApprovalRecord(
      id: 'pending',
      taskId: const TaskId('task-1'),
      runId: const RunId('run-1'),
      callId: const CallId('call-1'),
      tool: 'exec',
      argsDigest: binding().argsDigest,
      target: 'device-1',
      policyVersion: 'policy-1',
      createdAt: 100,
      expiresAt: 1000,
    );
    await repository.saveApproval(pending);
    expect(
      (await bridge.redeem(
        approvalId: 'pending',
        binding: binding(),
        nowMs: 200,
      )).status,
      ApprovalRedemptionStatus.pending,
    );
    await bridge.decide(
      approvalId: 'pending',
      allow: false,
      decidedBy: 'user',
      nowMs: 201,
    );
    expect(
      (await bridge.redeem(
        approvalId: 'pending',
        binding: binding(),
        nowMs: 202,
      )).status,
      ApprovalRedemptionStatus.denied,
    );
  });

  test(
    'channel failure expires the durable grant instead of allowing',
    () async {
      bridge = TaskApprovalBridge(
        repository: repository,
        channel: _FailingChannel(),
      );
      final grant = await bridge.request(
        approvalId: 'approval-failure',
        binding: binding(),
        nowMs: 100,
      );
      expect(grant.state, ActionApprovalState.expired);
    },
  );
}

final class _FailingChannel implements ApprovalChannel {
  @override
  Future<WechatApprovalDecision> request({
    required String toolName,
    required Map<String, dynamic> params,
    String? reasoning,
  }) async => throw StateError('transport unavailable');
}
