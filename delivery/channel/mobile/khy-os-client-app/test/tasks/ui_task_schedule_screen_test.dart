import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/tasks/ui_task_knowledge.dart';
import 'package:khy_os_client/core/tasks/ui_task_knowledge_store.dart';
import 'package:khy_os_client/core/tasks/ui_task_schedule.dart';
import 'package:khy_os_client/core/tasks/ui_task_schedule_store.dart';
import 'package:khy_os_client/core/tasks/ui_task_skill.dart';
import 'package:khy_os_client/core/tasks/ui_task_skill_store.dart';
import 'package:khy_os_client/ui/screens/ui_task_schedule_screen.dart';

void main() {
  late Directory temp;
  late UiTaskScheduleStore schedules;
  late UiTaskSkillStore skills;
  late UiTaskKnowledgeStore knowledge;

  final now = DateTime(2026, 12, 4, 10, 30);

  UiTaskSchedule sampleSchedule() => UiTaskSchedule.create(
    id: 'ui-sched-1',
    goal: '每天 08:00 去 Amoo 签到',
    appQuery: 'com.example.amoo',
    schedule: 'daily 08:00',
    now: now,
  )!;

  const sampleSkill = UiTaskSkill(
    id: 'skill-1',
    goal: '去 Amoo 签到',
    appQuery: 'com.example.amoo',
    allowedPackages: <String>['com.example.amoo'],
    acceptanceCriteria: <String>['看到已签到'],
    createdAtMs: 1,
    lastRunAtMs: 2,
    lastOutcome: 'done',
    runCount: 3,
  );

  const sampleKnowledge = UiTaskKnowledge(
    id: 'k1',
    goal: '去 Amoo 签到',
    packages: <String>['com.example.amoo'],
    hints: <String>['点击签到按钮'],
    successCount: 2,
    updatedAtMs: 5,
    hosts: <String>['amoo.example.com'],
  );

  setUp(() async {
    temp = await Directory.systemTemp.createTemp('khy-schedule-ui-');
    schedules = UiTaskScheduleStore(
      filePath: '${temp.path}/ui_task_schedules.json',
    );
    skills = UiTaskSkillStore(filePath: '${temp.path}/ui_task_skills.json');
    knowledge = UiTaskKnowledgeStore(
      filePath: '${temp.path}/ui_task_knowledge.json',
    );
  });

  tearDown(() async {
    if (await temp.exists()) await temp.delete(recursive: true);
  });

  // The screen reads its stores from disk in initState. Real file IO does not
  // advance under the fake test clock and the loading spinner animates
  // forever, so pumpAndSettle would just spin: give the isolate a real window
  // (runAsync) and then pump to flush the reload's continuation.
  Future<void> settleIo(WidgetTester tester) async {
    for (var i = 0; i < 3; i++) {
      await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 40)),
      );
      await tester.pump();
    }
  }

  Future<void> pumpScreen(WidgetTester tester) async {
    // The page is a ListView; a tall viewport keeps every section mounted so
    // the finders see the whole page rather than only the first card.
    tester.view.physicalSize = const Size(900, 3200);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(
      MaterialApp(
        home: UiTaskScheduleScreen(
          store: schedules,
          skillStore: skills,
          knowledgeStore: knowledge,
          clock: () => now,
        ),
      ),
    );
    await settleIo(tester);
  }

  testWidgets('empty state explains how to add a schedule', (tester) async {
    await pumpScreen(tester);

    expect(find.text('定时任务'), findsOneWidget);
    expect(find.text('还没有定时任务。点右上角 + 新建。'), findsOneWidget);
    expect(find.text('技能'), findsNothing);
    expect(find.text('知识库'), findsNothing);
  });

  testWidgets('renders schedules, skills and knowledge from local stores', (
    tester,
  ) async {
    await schedules.upsert(sampleSchedule());
    await skills.upsert(sampleSkill);
    await knowledge.upsert(sampleKnowledge);

    await pumpScreen(tester);

    expect(find.text('每天 08:00 去 Amoo 签到'), findsOneWidget);
    expect(find.textContaining('下次 '), findsOneWidget);
    expect(find.byType(Switch), findsOneWidget);

    expect(find.text('技能'), findsOneWidget);
    expect(find.textContaining('授权应用：com.example.amoo'), findsOneWidget);
    expect(find.textContaining('上次：已完成（共运行 3 次）'), findsOneWidget);

    expect(find.text('知识库'), findsOneWidget);
    expect(find.text('成功 2 次 · 1 条提示'), findsOneWidget);
    expect(find.text('站点：amoo.example.com'), findsOneWidget);
    expect(find.text('· 点击签到按钮'), findsOneWidget);
  });

  testWidgets('switching a schedule off persists to the local file', (
    tester,
  ) async {
    await schedules.upsert(sampleSchedule());
    await pumpScreen(tester);

    expect(tester.widget<Switch>(find.byType(Switch)).value, isTrue);

    await tester.tap(find.byType(Switch));
    await settleIo(tester);

    // The screen reloads from disk after the write, so a still-enabled switch
    // would mean the preference never reached the file.
    expect(tester.widget<Switch>(find.byType(Switch)).value, isFalse);
    final stored = await tester.runAsync(() => schedules.load());
    expect(stored!.single.enabled, isFalse);
  });

  testWidgets('deleting knowledge asks first and then forgets it', (
    tester,
  ) async {
    await knowledge.upsert(sampleKnowledge);
    await pumpScreen(tester);

    await tester.tap(find.text('删除'));
    await tester.pumpAndSettle();
    expect(find.text('删除知识'), findsOneWidget);

    await tester.tap(find.widgetWithText(TextButton, '取消'));
    await tester.pumpAndSettle();
    expect(find.text('知识库'), findsOneWidget);

    await tester.tap(find.text('删除'));
    await tester.pumpAndSettle();
    await tester.tap(find.widgetWithText(FilledButton, '删除'));
    await settleIo(tester);

    expect(find.text('知识库'), findsNothing);
    expect(find.text('成功 2 次 · 1 条提示'), findsNothing);
  });
}
