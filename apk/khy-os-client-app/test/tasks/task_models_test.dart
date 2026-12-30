import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/tasks/task_models.dart';

import 'task_fixture.dart';

void main() {
  test('task/run/call/effect/checkpoint/lease JSON round trips', () async {
    final fixture = await makeFixture();
    final task = fixture.task;
    final run = fixture.run;
    final call = fixture.call;
    final effect = EffectRecord(
      id: const EffectId('effect-1'),
      callId: call.id,
      taskId: task.id,
      runId: run.id,
      target: 'device-1',
      createdAt: 110,
      updatedAt: 210,
      state: EffectExecutionState.mayHaveOccurred,
      startedBoundaryAt: 150,
      irreversible: true,
      externallyVisible: true,
      ownerId: task.ownerId,
      ownerEpoch: task.ownerEpoch,
    );
    final checkpoint = CheckpointRecord(
      id: const CheckpointId('checkpoint-1'),
      taskId: task.id,
      runId: run.id,
      eventSequence: 7,
      createdAt: 220,
      contentDigest: 'checkpoint-digest',
      pendingCallIds: <CallId>[call.id],
      pendingEffectIds: <EffectId>[effect.id],
      ownerId: task.ownerId,
      ownerEpoch: task.ownerEpoch,
    );
    final lease = LeaseRecord(
      id: const LeaseId('lease-1'),
      resourceKey: 'screen:device-1',
      holderId: 'phone-a',
      taskId: task.id,
      runId: run.id,
      ownerEpoch: task.ownerEpoch,
      grantedAt: 100,
      expiresAt: 1000,
    );

    // Records intentionally use identity equality, so compare their codecs.
    void codecRoundTrip(
      Map<String, dynamic> json,
      Map<String, dynamic> Function(Map<String, dynamic>) decode,
    ) {
      final wire = jsonDecode(jsonEncode(json)) as Map<String, dynamic>;
      expect(decode(wire), json);
    }

    codecRoundTrip(task.toJson(), (json) => TaskRecord.fromJson(json).toJson());
    codecRoundTrip(run.toJson(), (json) => RunRecord.fromJson(json).toJson());
    codecRoundTrip(call.toJson(), (json) => CallRecord.fromJson(json).toJson());
    codecRoundTrip(
      effect.toJson(),
      (json) => EffectRecord.fromJson(json).toJson(),
    );
    codecRoundTrip(
      checkpoint.toJson(),
      (json) => CheckpointRecord.fromJson(json).toJson(),
    );
    codecRoundTrip(
      lease.toJson(),
      (json) => LeaseRecord.fromJson(json).toJson(),
    );
  });

  test('event JSON round trip retains canonical target binding', () {
    final event = TaskEvent(
      id: const EventId('event-1'),
      kind: TaskEventKind.steer,
      route: TaskRoute.localAgent,
      atMs: 100,
      payload: const <String, Object?>{'text': 'focus on step two'},
      targetTaskId: const TaskId('task-1'),
      ownerId: 'phone-a',
      ownerEpoch: 3,
      sequence: 9,
    );
    final decoded = TaskEvent.fromJson(
      jsonDecode(jsonEncode(event.toJson())) as Map<String, dynamic>,
    );
    expect(decoded.canonicalContent, event.canonicalContent);
    expect(decoded.targetTaskId?.value, 'task-1');
    expect(decoded.ownerEpoch, 3);
    expect(decoded.sequence, 9);
  });

  test('unknown/missing state defaults never invent done', () {
    final taskJson = sampleTask().toJson()
      ..remove('execution')
      ..remove('verdict')
      ..remove('cancellation');
    final task = TaskRecord.fromJson(taskJson);
    expect(task.execution, TaskExecutionState.unknown);
    expect(task.verdict, TaskVerdict.unknown);
    expect(task.cancellation, CancellationState.unknown);
    expect(task.execution.isTerminal, isFalse);

    final callJson = sampleCall(sampleTask(), sampleRun(sampleTask())).toJson()
      ..['state'] = 'future_state';
    expect(CallRecord.fromJson(callJson).state, CallExecutionState.unknown);
    final effectJson = EffectRecord(
      id: const EffectId('e'),
      callId: const CallId('c'),
      taskId: const TaskId('t'),
      runId: const RunId('r'),
      target: 'device',
      createdAt: 1,
      updatedAt: 2,
    ).toJson()..['state'] = 'future_state';
    expect(
      EffectRecord.fromJson(effectJson).state,
      EffectExecutionState.unknown,
    );
  });

  test('future schema versions and invalid route fail closed', () {
    expect(
      () => TaskRecord.fromJson(sampleTask().toJson()..['schema_version'] = 2),
      throwsFormatException,
    );
    expect(
      () =>
          TaskRecord.fromJson(sampleTask().toJson()..['route'] = 'privileged'),
      throwsFormatException,
    );
  });

  test('canonical JSON normalizes nested key order but keeps list order', () {
    expect(
      canonicalTaskJson(<String, Object?>{
        'b': <String, Object?>{'y': 2, 'x': 1},
        'a': <Object?>[1, 2],
      }),
      canonicalTaskJson(<String, Object?>{
        'a': <Object?>[1, 2],
        'b': <String, Object?>{'x': 1, 'y': 2},
      }),
    );
    expect(
      canonicalTaskJson(<String, Object?>{
        'a': <Object?>[1, 2],
      }),
      isNot(
        canonicalTaskJson(<String, Object?>{
          'a': <Object?>[2, 1],
        }),
      ),
    );
  });

  test('record collections are immutable snapshots', () {
    final source = <String>['a'];
    final task = TaskRecord(
      id: const TaskId('t'),
      sessionId: 's',
      origin: TaskOrigin.chat,
      route: TaskRoute.localAgent,
      ownerId: 'phone',
      ownerEpoch: 1,
      createdAt: 1,
      updatedAt: 2,
      acceptanceCriteria: source,
    );
    source.add('b');
    expect(task.acceptanceCriteria, <String>['a']);
    expect(() => task.acceptanceCriteria.add('c'), throwsUnsupportedError);
  });
}
