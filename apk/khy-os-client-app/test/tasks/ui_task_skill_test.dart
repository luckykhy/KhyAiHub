import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/tasks/task_recording.dart';
import 'package:khy_os_client/core/tasks/ui_task_skill.dart';
import 'package:khy_os_client/core/tasks/ui_task_skill_store.dart';
import 'package:path/path.dart' as p;

TaskRecording recording({
  String verdict = 'done',
  String goal = '每天打开小红书收集笔记',
  List<String> packages = const <String>[
    'com.xingin.xhs',
    'com.xingin.xhs',
    'com.khyos.khy_os_client',
  ],
}) => TaskRecording(
  schemaVersion: taskRecordingSchemaVersion,
  taskId: 'task-1',
  runId: 'run-1',
  sessionId: 'conversation-1',
  goal: goal,
  startedAtMs: 1000,
  endedAtMs: 2000,
  verdict: verdict,
  summary: '完成',
  steps: <TaskRecordingStep>[
    for (var index = 0; index < packages.length; index++)
      TaskRecordingStep(
        seq: index,
        atMs: 1000 + index,
        kind: TaskRecordingKind.observe,
        packageName: packages[index],
      ),
  ],
);

void main() {
  test('only a done recording becomes a skill', () {
    expect(UiTaskSkill.fromRecording(recording(verdict: 'partial')), isNull);
    expect(UiTaskSkill.fromRecording(recording(verdict: 'unknown')), isNull);
    expect(UiTaskSkill.fromRecording(recording()), isNotNull);
  });

  test('captures distinct non-self packages and a stable id', () {
    final skill = UiTaskSkill.fromRecording(recording())!;
    expect(skill.allowedPackages, <String>['com.xingin.xhs']);
    expect(skill.appQuery, 'com.xingin.xhs');
    expect(skill.id, startsWith('skill-'));
    expect(
      UiTaskSkill.fromRecording(recording())!.id,
      skill.id,
      reason: 'the same sentence must update the same skill',
    );
  });

  test('store round-trips and keeps run history on re-save', () async {
    final temp = await Directory.systemTemp.createTemp('khy-skills-');
    addTearDown(() async {
      if (await temp.exists()) await temp.delete(recursive: true);
    });
    final store = UiTaskSkillStore(filePath: p.join(temp.path, 'skills.json'));
    final skill = UiTaskSkill.fromRecording(recording())!;

    expect(await store.upsert(skill), isTrue);
    expect((await store.load()).single.goal, skill.goal);

    expect(
      await store.recordRun('missing', atMs: 1, outcome: 'done'),
      isFalse,
    );
    expect(
      await store.recordRun(skill.id, atMs: 3000, outcome: 'done'),
      isTrue,
    );
    final ran = (await store.load()).single;
    expect(ran.runCount, 1);
    expect(ran.lastOutcome, 'done');

    // Saving the same goal again must not wipe the run history.
    await store.upsert(skill);
    final saved = (await store.load()).single;
    expect(saved.runCount, 1);
    expect(saved.lastRunAtMs, 3000);

    expect(await store.remove(skill.id), isTrue);
    expect(await store.load(), isEmpty);
  });
}
