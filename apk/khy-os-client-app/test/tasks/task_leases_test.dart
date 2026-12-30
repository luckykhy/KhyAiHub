import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/tasks/task_leases.dart';
import 'package:khy_os_client/core/tasks/task_models.dart';

import 'task_fixture.dart';

LeaseRecord leaseFor(TaskFixture fixture, {String id = 'lease-1'}) =>
    LeaseRecord(
      id: LeaseId(id),
      resourceKey: 'screen:device-1',
      holderId: fixture.task.ownerId,
      taskId: fixture.task.id,
      runId: fixture.run.id,
      ownerEpoch: fixture.task.ownerEpoch,
      grantedAt: 100,
      expiresAt: 200,
    );

void main() {
  test('resource key is mutually exclusive and release frees it', () async {
    final first = await makeFixture();
    final second = await makeFixture(
      repository: first.repository,
      task: sampleTask(id: 'task-2'),
    );
    final coordinator = TaskLeaseCoordinator(first.repository);
    expect(
      (await coordinator.acquire(leaseFor(first))).status,
      LeaseOperationStatus.success,
    );
    expect(
      (await coordinator.acquire(leaseFor(second, id: 'lease-2'))).status,
      LeaseOperationStatus.busy,
    );
    expect(
      (await coordinator.release(
        const LeaseId('lease-1'),
        holderId: 'phone-a',
        ownerEpoch: 1,
        nowMs: 150,
        evidence: 'executor acknowledged stop',
      )).lease!.state,
      LeaseState.released,
    );
    expect(
      (await coordinator.acquire(leaseFor(second, id: 'lease-2'))).status,
      LeaseOperationStatus.success,
    );
  });

  test(
    'expiry blocks new holder and does not prove old action stopped',
    () async {
      final first = await makeFixture();
      final second = await makeFixture(
        repository: first.repository,
        task: sampleTask(id: 'task-2'),
      );
      final coordinator = TaskLeaseCoordinator(first.repository);
      await coordinator.acquire(leaseFor(first));
      final checked = await coordinator.check(
        const LeaseId('lease-1'),
        holderId: 'phone-a',
        ownerEpoch: 1,
        nowMs: 200,
      );
      expect(checked.status, LeaseOperationStatus.illegal);
      expect(checked.lease!.state, LeaseState.reconciling);
      expect(
        (await coordinator.acquire(leaseFor(second, id: 'lease-2'))).status,
        LeaseOperationStatus.busy,
      );

      final unresolved = await coordinator.reconcile(
        const LeaseId('lease-1'),
        holderId: 'phone-a',
        ownerEpoch: 1,
        nowMs: 210,
        stoppedConfirmed: false,
        evidence: 'worker unreachable',
      );
      expect(unresolved.lease!.state, LeaseState.reconciling);
      expect(
        (await coordinator.acquire(leaseFor(second, id: 'lease-2'))).status,
        LeaseOperationStatus.busy,
      );

      final stopped = await coordinator.reconcile(
        const LeaseId('lease-1'),
        holderId: 'phone-a',
        ownerEpoch: 1,
        nowMs: 220,
        stoppedConfirmed: true,
        evidence: 'native callId receipt confirms no process remains',
      );
      expect(stopped.lease!.state, LeaseState.released);
      expect(
        (await coordinator.acquire(leaseFor(second, id: 'lease-2'))).status,
        LeaseOperationStatus.success,
      );
    },
  );

  test('renewal is from now and stale epoch is rejected', () async {
    final fixture = await makeFixture();
    final coordinator = TaskLeaseCoordinator(fixture.repository);
    await coordinator.acquire(leaseFor(fixture));
    final renewed = await coordinator.renew(
      const LeaseId('lease-1'),
      holderId: 'phone-a',
      ownerEpoch: 1,
      nowMs: 150,
      ttlMs: 500,
    );
    expect(renewed.status, LeaseOperationStatus.success);
    expect(renewed.lease!.grantedAt, 100);
    expect(renewed.lease!.expiresAt, 650);
    expect(renewed.lease!.renewedAt, 150);

    final stale = await coordinator.renew(
      const LeaseId('lease-1'),
      holderId: 'phone-a',
      ownerEpoch: 0,
      nowMs: 160,
      ttlMs: 500,
    );
    expect(stale.status, LeaseOperationStatus.staleEpoch);
  });

  test(
    'revocation remains blocking until explicit stop confirmation',
    () async {
      final fixture = await makeFixture();
      final coordinator = TaskLeaseCoordinator(fixture.repository);
      await coordinator.acquire(leaseFor(fixture));
      final revoked = await coordinator.revoke(
        const LeaseId('lease-1'),
        holderId: 'phone-a',
        ownerEpoch: 1,
        nowMs: 150,
        reason: 'permission revoked',
      );
      expect(revoked.lease!.state, LeaseState.reconciling);
      final confirmed = await coordinator.reconcile(
        const LeaseId('lease-1'),
        holderId: 'phone-a',
        ownerEpoch: 1,
        nowMs: 160,
        stoppedConfirmed: true,
        evidence: 'driver stopped callId call-1',
      );
      expect(confirmed.lease!.state, LeaseState.revoked);
      expect(confirmed.lease!.revocationReason, 'permission revoked');
    },
  );
}
