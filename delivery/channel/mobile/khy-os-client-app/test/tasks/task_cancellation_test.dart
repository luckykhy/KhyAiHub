import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/tasks/task_cancellation.dart';
import 'package:khy_os_client/core/tasks/task_models.dart';

import 'task_fixture.dart';

CancellationToken token({CancellationState state = CancellationState.none}) =>
    CancellationToken(
      taskId: const TaskId('task-1'),
      runId: const RunId('run-1'),
      ownerEpoch: 1,
      state: state,
      requestedAt: state == CancellationState.none ? null : 150,
    );

final class FakeExecutor implements TaskCancellationExecutor {
  FakeExecutor(this.result);
  final CancellationConfirmation? result;

  @override
  bool supports(String tool) => tool == 'exec';

  @override
  Future<CancellationConfirmation> confirmStop(
    CancellationToken request,
  ) async {
    if (result == null) throw StateError('bridge unavailable');
    return result!;
  }
}

void main() {
  test('requested, confirmed and unknown all block new dispatch', () {
    for (final state in <CancellationState>[
      CancellationState.requested,
      CancellationState.confirmed,
      CancellationState.unknown,
    ]) {
      final context = TaskExecutionContext(
        taskId: const TaskId('task-1'),
        runId: const RunId('run-1'),
        ownerId: 'phone-a',
        ownerEpoch: 1,
        route: TaskRoute.localAgent,
        cancellation: token(state: state),
      );
      expect(
        () => context.checkBoundary(callId: const CallId('call-2')),
        throwsA(isA<TaskCancellationException>()),
      );
    }
    const context = TaskExecutionContext(
      taskId: TaskId('task-1'),
      runId: RunId('run-1'),
      ownerId: 'phone-a',
      ownerEpoch: 1,
      route: TaskRoute.localAgent,
      cancellation: CancellationToken(
        taskId: TaskId('task-1'),
        runId: RunId('run-1'),
        ownerEpoch: 1,
      ),
    );
    expect(() => context.checkBoundary(), returnsNormally);
  });

  test('requested is durable cancelling, not confirmed stopped', () async {
    final fixture = await makeFixture();
    final coordinator = CancellationCoordinator(repository: fixture.repository);
    final requested = await coordinator.request(
      token(),
      nowMs: 150,
      reason: 'user pressed stop',
    );
    expect(requested.state, CancellationState.requested);
    expect(requested.confirmedAt, isNull);
    final stored = await fixture.repository.findTask(fixture.task.id);
    expect(stored!.execution, TaskExecutionState.cancelling);
    expect(stored.cancellation, CancellationState.requested);
  });

  test('missing executor capability or failure becomes unknown', () async {
    final fixture = await makeFixture();
    final coordinator = CancellationCoordinator(repository: fixture.repository);
    final requested = await coordinator.request(token(), nowMs: 150);
    final unknown = await coordinator.confirm(
      requested,
      tool: 'exec',
      callId: const CallId('call-1'),
      nowMs: 160,
    );
    expect(unknown.state, CancellationState.unknown);
    expect(unknown.confirmedAt, isNull);
    final stored = await fixture.repository.findTask(fixture.task.id);
    expect(stored!.execution, TaskExecutionState.reconciling);
  });

  test('executor evidence confirms exactly the bound call', () async {
    final fixture = await makeFixture();
    final coordinator = CancellationCoordinator(
      repository: fixture.repository,
      executors: <TaskCancellationExecutor>[
        FakeExecutor(
          const CancellationConfirmation(
            state: CancellationState.confirmed,
            callId: CallId('call-1'),
            checkedAt: 160,
            evidence: 'native worker no longer holds callId call-1',
          ),
        ),
      ],
    );
    final requested = await coordinator.request(token(), nowMs: 150);
    final confirmed = await coordinator.confirm(
      requested,
      tool: 'exec',
      callId: const CallId('call-1'),
      nowMs: 160,
    );
    expect(confirmed.state, CancellationState.confirmed);
    expect(confirmed.confirmedAt, 160);
  });

  test('a different callId cannot confirm this cancellation', () async {
    final fixture = await makeFixture();
    final coordinator = CancellationCoordinator(
      repository: fixture.repository,
      executors: <TaskCancellationExecutor>[
        FakeExecutor(
          const CancellationConfirmation(
            state: CancellationState.confirmed,
            callId: CallId('another-call'),
            checkedAt: 160,
            evidence: 'stopped another call',
          ),
        ),
      ],
    );
    final requested = await coordinator.request(token(), nowMs: 150);
    final result = await coordinator.confirm(
      requested,
      tool: 'exec',
      callId: const CallId('call-1'),
      nowMs: 160,
    );
    expect(result.state, CancellationState.unknown);
  });

  test('non-local route cannot execute in the P2 context', () {
    expect(
      () => TaskExecutionContext(
        taskId: const TaskId('task-1'),
        runId: const RunId('run-1'),
        ownerId: 'phone-a',
        ownerEpoch: 1,
        route: TaskRoute.remote,
        cancellation: token(),
      ).checkBoundary(),
      throwsStateError,
    );
  });
}
