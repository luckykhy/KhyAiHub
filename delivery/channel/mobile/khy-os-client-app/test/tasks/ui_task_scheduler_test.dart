import 'dart:async';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/tasks/ui_task_schedule.dart';
import 'package:khy_os_client/core/tasks/ui_task_schedule_store.dart';
import 'package:khy_os_client/core/tasks/ui_task_scheduler.dart';
import 'package:path/path.dart' as p;

void main() {
  late Directory temp;
  late UiTaskScheduleStore store;

  setUp(() async {
    temp = await Directory.systemTemp.createTemp('khy-scheduler-');
    store = UiTaskScheduleStore(filePath: p.join(temp.path, 'schedules.json'));
  });

  tearDown(() async {
    if (await temp.exists()) await temp.delete(recursive: true);
  });

  Future<UiTaskSchedule> add({
    String id = 'a',
    String goal = '去 Amoo 签到',
    String rule = 'daily 08:00',
    DateTime? now,
  }) async {
    final schedule = UiTaskSchedule.create(
      id: id,
      goal: goal,
      schedule: rule,
      now: now ?? DateTime(2026, 12, 4, 7),
    )!;
    expect(await store.upsert(schedule), isTrue);
    return schedule;
  }

  test('runs a due schedule once and advances it', () async {
    await add();
    final scheduler = UiTaskScheduler(store: store);
    final calls = <String>[];
    scheduler.executor = (schedule) async {
      calls.add(schedule.id);
      return 'done';
    };

    final at = DateTime(2026, 12, 4, 8, 0, 5);
    final first = await scheduler.tick(now: at);
    expect(first.single.scheduleId, 'a');
    expect(first.single.outcome, 'done');
    expect(calls, <String>['a']);

    final loaded = (await store.load()).single;
    expect(loaded.lastOutcome, 'done');
    expect(
      DateTime.fromMillisecondsSinceEpoch(loaded.nextDueAtMs),
      DateTime(2026, 12, 5, 8),
    );

    final second = await scheduler.tick(now: at);
    expect(second, isEmpty);
    expect(calls, <String>['a']);
  });

  test('a due schedule with no executor is recorded as missed', () async {
    await add();
    final scheduler = UiTaskScheduler(store: store);
    final results = await scheduler.tick(now: DateTime(2026, 12, 4, 8, 0, 5));
    expect(results.single.outcome, 'missed');
    expect((await store.load()).single.lastOutcome, 'missed');
  });

  test('missed keeps the due instant so the next tick retries', () async {
    await add();
    final scheduler = UiTaskScheduler(store: store);
    final at = DateTime(2026, 12, 4, 8, 0, 5);
    await scheduler.tick(now: at);
    final missed = (await store.load()).single;
    expect(
      DateTime.fromMillisecondsSinceEpoch(missed.nextDueAtMs),
      DateTime(2026, 12, 4, 8),
      reason: 'a missed attempt must not consume today\'s run',
    );

    scheduler.executor = (_) async => 'done';
    final retried = await scheduler.tick(now: at.add(const Duration(seconds: 30)));
    expect(retried.single.outcome, 'done');
  });

  test('disabled schedules are skipped', () async {
    await add();
    await store.setEnabled('a', false);
    final scheduler = UiTaskScheduler(store: store);
    var ran = 0;
    scheduler.executor = (_) async {
      ran++;
      return 'done';
    };
    final results = await scheduler.tick(now: DateTime(2026, 12, 4, 8, 0, 5));
    expect(results, isEmpty);
    expect(ran, 0);
  });

  test('an executor failure is recorded, not retried in the same tick', () async {
    await add();
    final scheduler = UiTaskScheduler(store: store);
    scheduler.executor = (_) async => throw StateError('boom');
    final results = await scheduler.tick(now: DateTime(2026, 12, 4, 8, 0, 5));
    expect(results.single.outcome, 'failed');
    expect((await store.load()).single.lastOutcome, 'failed');
  });

  test('a schedule added during a run is not dropped by the merge', () async {
    await add(id: 'a');
    final scheduler = UiTaskScheduler(store: store);
    scheduler.executor = (schedule) async {
      // Simulate the user adding another schedule while the task runs.
      final b = UiTaskSchedule.create(
        id: 'b',
        goal: '看天气',
        schedule: 'daily 09:00',
        now: DateTime(2026, 12, 4, 8),
      )!;
      await store.upsert(b);
      return 'done';
    };
    await scheduler.tick(now: DateTime(2026, 12, 4, 8, 0, 5));
    final ids = (await store.load()).map((s) => s.id).toList()..sort();
    expect(ids, <String>['a', 'b']);
  });

  test('a concurrent tick is refused instead of running two device tasks', () async {
    await add();
    final gate = Completer<void>();
    final scheduler = UiTaskScheduler(store: store);
    scheduler.executor = (_) async {
      await gate.future;
      return 'done';
    };

    final first = scheduler.tick(now: DateTime(2026, 12, 4, 8, 0, 5));
    final second = await scheduler.tick(now: DateTime(2026, 12, 4, 8, 0, 5));
    expect(second, isEmpty);

    gate.complete();
    expect((await first).single.outcome, 'done');
  });

  test('runNow executes an alarm-triggered schedule before its next due time',
      () async {
    await add();
    final scheduler = UiTaskScheduler(store: store);
    final calls = <String>[];
    scheduler.executor = (schedule) async {
      calls.add(schedule.id);
      return 'done';
    };

    final result = await scheduler.runNow(
      'a',
      now: DateTime(2026, 12, 4, 7, 50),
    );
    expect(result!.outcome, 'done');
    expect(calls, <String>['a']);
    final loaded = (await store.load()).single;
    expect(loaded.lastOutcome, 'done');
    expect(
      DateTime.fromMillisecondsSinceEpoch(loaded.nextDueAtMs),
      DateTime(2026, 12, 4, 8),
    );
  });

  test('runNow refuses disabled or removed schedules', () async {
    await add();
    await store.setEnabled('a', false);
    final scheduler = UiTaskScheduler(store: store);
    var ran = 0;
    scheduler.executor = (_) async {
      ran++;
      return 'done';
    };

    final disabled = await scheduler.runNow(
      'a',
      now: DateTime(2026, 12, 4, 8, 0, 5),
    );
    expect(disabled!.outcome, 'disabled');
    expect(await scheduler.runNow('missing'), isNull);
    expect(ran, 0);
  });

  test('tick mirrors enabled schedules to OS alarms and cancels removed ones',
      () async {
    await add();
    final armed = <String, int>{};
    final cancelled = <String>[];
    final scheduler = UiTaskScheduler(
      store: store,
      armAlarm: ({required id, required atMs, required goal}) async {
        armed[id] = atMs;
        return true;
      },
      cancelAlarm: (id) async {
        cancelled.add(id);
        return true;
      },
    );
    scheduler.executor = (_) async => 'done';

    await scheduler.tick(now: DateTime(2026, 12, 4, 7));
    expect(armed.keys, <String>['a']);

    await store.remove('a');
    await scheduler.tick(now: DateTime(2026, 12, 4, 7, 0, 30));
    expect(cancelled, <String>['a']);
  });

  test('a pending OS alarm is consumed once and runs the schedule', () async {
    await add();
    var consumed = 0;
    final scheduler = UiTaskScheduler(
      store: store,
      consumePendingAlarm: () async {
        consumed++;
        return 'a';
      },
    );
    var ran = 0;
    scheduler.executor = (_) async {
      ran++;
      return 'done';
    };

    final id = await scheduler.consumePendingAlarmNow();
    expect(id, 'a');
    expect(consumed, 1);
    expect(ran, 1);
    expect((await store.load()).single.lastOutcome, 'done');
  });
}
