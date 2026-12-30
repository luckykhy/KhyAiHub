import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/floating/task_state.dart';
import 'package:khy_os_client/core/tasks/task_models.dart';
import 'package:khy_os_client/core/tasks/task_projection.dart';

import 'task_fixture.dart';

void main() {
  test('explicit done projects to done only with no unresolved work', () async {
    final fixture = await makeFixture();
    const projector = TaskSnapshotProjector();
    final done = fixture.task.copyWith(
      execution: TaskExecutionState.settled,
      verdict: TaskVerdict.done,
      updatedAt: 300,
    );
    final snapshot = projector.project(
      TaskProjectionInput(
        task: done,
        runs: <RunRecord>[fixture.run],
        calls: <CallRecord>[
          fixture.call.copyWith(state: CallExecutionState.verified),
        ],
      ),
    );
    expect(snapshot.phase, TaskPhase.done);
    expect(snapshot.taskId, 'task-1');
  });

  test(
    'max-step, stream exhaustion and empty verdict never invent done',
    () async {
      final fixture = await makeFixture();
      const projector = TaskSnapshotProjector();
      for (final task in <TaskRecord>[
        fixture.task.copyWith(
          execution: TaskExecutionState.settled,
          endReason: TaskEndReason.maxSteps,
          verdict: TaskVerdict.none,
        ),
        fixture.task.copyWith(
          execution: TaskExecutionState.settled,
          endReason: TaskEndReason.streamExhausted,
          verdict: TaskVerdict.unknown,
        ),
        fixture.task.copyWith(execution: TaskExecutionState.unknown),
      ]) {
        final snapshot = projector.project(TaskProjectionInput(task: task));
        expect(snapshot.phase, isNot(TaskPhase.done));
      }
    },
  );

  test('done verdict with uncertain effect still cannot render done', () async {
    final fixture = await makeFixture();
    final done = fixture.task.copyWith(
      execution: TaskExecutionState.settled,
      verdict: TaskVerdict.done,
    );
    final snapshot = const TaskSnapshotProjector().project(
      TaskProjectionInput(
        task: done,
        calls: <CallRecord>[
          fixture.call.copyWith(state: CallExecutionState.verified),
        ],
        effects: <EffectRecord>[
          EffectRecord(
            id: const EffectId('effect-1'),
            callId: fixture.call.id,
            taskId: fixture.task.id,
            runId: fixture.run.id,
            target: 'device-1',
            createdAt: 100,
            updatedAt: 200,
            state: EffectExecutionState.unknown,
          ),
        ],
      ),
    );
    expect(snapshot.phase, TaskPhase.unknown);
    expect(snapshot.isAutoReturnTerminal, isFalse);
    expect(snapshot.lastResultExcerpt, startsWith('unknown:'));
  });

  test('settled partial is terminal, never active', () async {
    final fixture = await makeFixture();
    final snapshot = const TaskSnapshotProjector().project(
      TaskProjectionInput(
        task: fixture.task.copyWith(
          execution: TaskExecutionState.settled,
          verdict: TaskVerdict.partial,
        ),
      ),
    );
    expect(snapshot.phase, TaskPhase.error);
    expect(snapshot.isTerminal, isTrue);
    expect(snapshot.isActive, isFalse);
  });

  test('trajectory and audit DTOs retain identity and execution/verdict separation', () async {
    final fixture = await makeFixture();
    const projector = TaskProjector();
    final trajectory = projector.trajectory(fixture.task, <CallRecord>[
      fixture.call,
    ]);
    expect(trajectory.single.toJson(), containsPair('call_id', 'call-1'));
    expect(
      trajectory.single.toJson(),
      containsPair('execution_state', 'running'),
    );
    expect(trajectory.single.toJson(), containsPair('verdict', 'none'));
    expect(
      trajectory.single.toJson(),
      containsPair('params_hash', 'digest-call-1'),
    );

    final effect = EffectRecord(
      id: const EffectId('effect-1'),
      callId: fixture.call.id,
      taskId: fixture.task.id,
      runId: fixture.run.id,
      target: 'device-1',
      createdAt: 100,
      updatedAt: 200,
      state: EffectExecutionState.mayHaveOccurred,
    );
    final audit = projector.audit(
      fixture.task,
      <CallRecord>[fixture.call],
      <EffectRecord>[effect],
    );
    expect(audit.length, 2);
    expect(audit.last.toJson(), containsPair('effect_id', 'effect-1'));
    expect(audit.last.toJson(), containsPair('verdict', 'none'));
    expect(audit.last.ok, isFalse);
  });
}
