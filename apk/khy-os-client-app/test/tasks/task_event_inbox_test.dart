import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/tasks/task_event_inbox.dart';
import 'package:khy_os_client/core/tasks/task_models.dart';

import 'fake_task_repository.dart';
import 'task_fixture.dart';

TaskEvent steer({
  String id = 'event-1',
  String taskId = 'task-1',
  String ownerId = 'phone-a',
  int epoch = 1,
  String text = 'focus',
  TaskRoute route = TaskRoute.localAgent,
}) => TaskEvent(
  id: EventId(id),
  kind: TaskEventKind.steer,
  route: route,
  atMs: 123,
  payload: <String, Object?>{'text': text},
  targetTaskId: TaskId(taskId),
  ownerId: ownerId,
  ownerEpoch: epoch,
  sequence: 4,
);

void main() {
  late FakeTaskRepository repository;
  late TaskInbox inbox;
  setUp(() async {
    repository = await makeFixture().then((fixture) => fixture.repository);
    inbox = TaskInbox(repository: repository);
  });

  test(
    'same eventId and canonical content is deduped and acknowledged',
    () async {
      final first = await inbox.accept(steer());
      final replay = await inbox.accept(steer());
      expect(first.status, InboxAcceptanceStatus.accepted);
      expect(first.acknowledged, isTrue);
      expect(replay.status, InboxAcceptanceStatus.duplicate);
      expect(replay.acknowledged, isTrue);
      expect((await repository.listEvents(const TaskId('task-1'))).length, 1);
    },
  );

  test('same eventId with changed content or target is a conflict', () async {
    await inbox.accept(steer());
    final changed = await inbox.accept(steer(text: 'different'));
    expect(changed.status, InboxAcceptanceStatus.conflict);
    expect(changed.acknowledged, isFalse);
    expect((await repository.listEvents(const TaskId('task-1'))).length, 1);
  });

  test('route must be explicitly allowed, not inferred from payload', () async {
    final remote = await inbox.accept(steer(route: TaskRoute.remote));
    expect(remote.status, InboxAcceptanceStatus.rejected);
    expect(remote.reason, contains('route'));

    final textClaimsLocal = steer();
    final restricted = TaskInbox(
      repository: repository,
      routePolicies: const <TaskRoute, TaskRoutePolicy>{},
    );
    expect(
      (await restricted.accept(textClaimsLocal)).status,
      InboxAcceptanceStatus.rejected,
    );
  });

  test(
    'non-prompt event requires an existing target and matching route',
    () async {
      final absent = await inbox.accept(steer(taskId: 'absent'));
      expect(absent.status, InboxAcceptanceStatus.rejected);

      await repository.admit(
        task: sampleTask(id: 'remote-task', route: 'remote'),
        run: sampleRun(
          sampleTask(id: 'remote-task', route: 'remote'),
          id: 'remote-run',
        ),
      );
      final wrongRoute = await inbox.accept(steer(taskId: 'remote-task'));
      expect(wrongRoute.status, InboxAcceptanceStatus.rejected);
    },
  );

  test('stale owner epoch cannot update the target task', () async {
    final stale = await inbox.accept(steer(epoch: 0));
    expect(stale.status, InboxAcceptanceStatus.rejected);
    expect(stale.reason, contains('epoch'));
  });

  test(
    'prompt is committed before admission and remains bound to one task',
    () async {
      final prompt = TaskEvent(
        id: const EventId('prompt-1'),
        kind: TaskEventKind.prompt,
        route: TaskRoute.localAgent,
        atMs: 100,
        payload: const <String, Object?>{'text': 'do the work'},
      );
      final accepted = await inbox.accept(prompt);
      expect(accepted.acknowledged, isTrue);
      expect((await repository.findInboxEvent(prompt.id))!.boundTaskId, isNull);

      final task = sampleTask(id: 'new-task');
      final run = sampleRun(task, id: 'new-run');
      final admission = await repository.admit(task: task, run: run);
      expect(admission.conflict, isFalse);
      final binding = await inbox.bindPrompt(prompt.id, task.id);
      expect(binding.status, InboxAcceptanceStatus.accepted);
      expect(
        (await repository.findInboxEvent(prompt.id))!.boundTaskId?.value,
        'new-task',
      );

      final other = sampleTask(id: 'other-task');
      final conflict = await inbox.bindPrompt(prompt.id, other.id);
      expect(conflict.status, InboxAcceptanceStatus.rejected);
    },
  );

  test('ack of an unknown event is rejected', () async {
    final ack = await inbox.acknowledge(const EventId('never-committed'));
    expect(ack.status, InboxAcceptanceStatus.rejected);
    expect(ack.acknowledged, isFalse);
  });
}
