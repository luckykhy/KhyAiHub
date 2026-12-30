import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/tasks/ui_task_schedule.dart';
import 'package:khy_os_client/core/tasks/ui_task_schedule_store.dart';
import 'package:path/path.dart' as p;

void main() {
  final now = DateTime(2026, 12, 4, 10, 0);

  test('a daily rule starts at the next occurrence, never immediately', () {
    final tomorrow = UiTaskSchedule.create(
      id: 'a',
      goal: '去 Amoo 签到',
      schedule: 'daily 08:00',
      now: now,
    );
    expect(tomorrow, isNotNull);
    expect(
      DateTime.fromMillisecondsSinceEpoch(tomorrow!.nextDueAtMs),
      DateTime(2026, 12, 5, 8),
    );

    final today = UiTaskSchedule.create(
      id: 'b',
      goal: '看天气',
      schedule: 'daily 18:30',
      now: now,
    );
    expect(
      DateTime.fromMillisecondsSinceEpoch(today!.nextDueAtMs),
      DateTime(2026, 12, 4, 18, 30),
    );
  });

  test('an interval rule starts one interval from creation', () {
    final schedule = UiTaskSchedule.create(
      id: 'c',
      goal: '刷一次消息',
      schedule: 'every 15m',
      now: now,
    );
    expect(
      DateTime.fromMillisecondsSinceEpoch(schedule!.nextDueAtMs),
      now.add(const Duration(minutes: 15)),
    );
    expect(schedule.scheduleLabel, '每 15 分钟');
  });

  test('invalid rules and empty goals are refused', () {
    expect(
      UiTaskSchedule.create(
        id: 'd',
        goal: 'x',
        schedule: 'tomorrow morning',
        now: now,
      ),
      isNull,
    );
    expect(
      UiTaskSchedule.create(id: 'e', goal: ' ', schedule: 'daily 08:00', now: now),
      isNull,
    );
  });

  test('advanced records the outcome and moves the next instant', () {
    final schedule = UiTaskSchedule.create(
      id: 'f',
      goal: '签到',
      schedule: 'daily 08:00',
      now: now,
    )!;
    final at = DateTime(2026, 12, 5, 8, 0, 5);
    final after = schedule.advanced(at, outcome: 'done');
    expect(after.lastOutcome, 'done');
    expect(after.lastRunAtMs, at.millisecondsSinceEpoch);
    expect(
      DateTime.fromMillisecondsSinceEpoch(after.nextDueAtMs),
      DateTime(2026, 12, 6, 8),
    );
    expect(schedule.isDue(DateTime(2026, 12, 5, 7, 59)), isFalse);
    expect(schedule.isDue(at), isTrue);
  });

  test('rescheduled refuses an unparsable rule', () {
    final schedule = UiTaskSchedule.create(
      id: 'g',
      goal: '签到',
      schedule: 'daily 08:00',
      now: now,
    )!;
    expect(schedule.rescheduled('nope', now), isNull);
    final changed = schedule.rescheduled('every 2h', now);
    expect(changed, isNotNull);
    expect(
      changed!.nextDueAtMs,
      now.add(const Duration(hours: 2)).millisecondsSinceEpoch,
    );
  });

  test('store round-trips, upserts, toggles and removes', () async {
    final temp = await Directory.systemTemp.createTemp('khy-schedules-');
    addTearDown(() async {
      if (await temp.exists()) await temp.delete(recursive: true);
    });
    final store = UiTaskScheduleStore(
      filePath: p.join(temp.path, 'schedules.json'),
    );
    final a = UiTaskSchedule.create(
      id: 'a',
      goal: '签到',
      schedule: 'daily 08:00',
      now: now,
    )!;
    final b = UiTaskSchedule.create(
      id: 'b',
      goal: '看数据',
      schedule: 'every 1h',
      now: now,
    )!;
    expect(await store.upsert(a), isTrue);
    expect(await store.upsert(b), isTrue);
    expect((await store.load()).length, 2);

    expect(await store.setEnabled('a', false), isTrue);
    final loaded = await store.load();
    expect(loaded.firstWhere((s) => s.id == 'a').enabled, isFalse);

    final replaced = a.copyWith(goal: '新目标');
    expect(await store.upsert(replaced), isTrue);
    expect(
      (await store.load()).firstWhere((s) => s.id == 'a').goal,
      '新目标',
    );

    expect(await store.remove('b'), isTrue);
    expect((await store.load()).single.id, 'a');
  });
}
