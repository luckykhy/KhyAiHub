import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/tasks/task_recording.dart';
import 'package:khy_os_client/core/tasks/ui_task_knowledge.dart';
import 'package:khy_os_client/core/tasks/ui_task_knowledge_store.dart';
import 'package:path/path.dart' as p;

TaskRecording recording({
  String verdict = 'done',
  String goal = '每天打开 Amoo 签到',
  String package = 'com.stepos.ailauncher',
  String siteHost = '',
}) => TaskRecording(
  schemaVersion: taskRecordingSchemaVersion,
  taskId: 'task-1',
  runId: 'run-1',
  sessionId: 'conversation-1',
  goal: goal,
  startedAtMs: 1000,
  endedAtMs: 2000,
  verdict: verdict,
  summary: '签到成功',
  steps: <TaskRecordingStep>[
    TaskRecordingStep(
      seq: 0,
      atMs: 1000,
      kind: TaskRecordingKind.observe,
      packageName: package,
      siteHost: siteHost,
    ),
    TaskRecordingStep(
      seq: 1,
      atMs: 1200,
      kind: TaskRecordingKind.action,
      actionKind: 'click',
      target: '签到',
      packageName: package,
      verification: const TaskRecordingVerification(
        state: 'verified',
        evidence: <String>['签到成功'],
      ),
    ),
    TaskRecordingStep(
      seq: 2,
      atMs: 1400,
      kind: TaskRecordingKind.action,
      actionKind: 'click',
      target: '签到',
      packageName: package,
      verification: const TaskRecordingVerification(
        state: 'verified',
        evidence: <String>['签到成功'],
      ),
    ),
  ],
);

void main() {
  test('only done recordings produce knowledge, hints are deduped', () {
    expect(UiTaskKnowledge.fromRecording(recording(verdict: 'partial')), isNull);
    final knowledge = UiTaskKnowledge.fromRecording(recording())!;
    expect(knowledge.hints, <String>['click「签到」 → verified（签到成功）']);
    expect(knowledge.packages, <String>['com.stepos.ailauncher']);
  });

  test('hints are redacted and bounded', () {
    final long = 'x' * 400;
    final knowledge = UiTaskKnowledge.fromRecording(
      recording(goal: '密码 123456 登录 $long'),
    )!;
    expect(knowledge.goal, isNot(contains('123456')));
    expect(knowledge.hints.single.length, lessThanOrEqualTo(121));
  });

  test('site host is extracted only when a URL is actually visible', () async {
    expect(
      extractSiteHost(<Object?>[
        <String, Object?>{'text': 'https://www.xiaohongshu.com/explore'},
      ]),
      'www.xiaohongshu.com',
    );
    expect(
      extractSiteHost(<Object?>[
        <String, Object?>{'text': '日常笔记 2026'},
      ]),
      '',
    );

    final temp = await Directory.systemTemp.createTemp('khy-kb-site-');
    addTearDown(() async {
      if (await temp.exists()) await temp.delete(recursive: true);
    });
    final store = UiTaskKnowledgeStore(filePath: p.join(temp.path, 'kb.json'));
    final knowledge = UiTaskKnowledge.fromRecording(
      recording(siteHost: 'www.xiaohongshu.com'),
    )!;
    expect(knowledge.hosts, <String>['www.xiaohongshu.com']);
    await store.upsert(knowledge);

    expect(
      await store.hintsFor(
        packages: const <String>[],
        goal: '完全不同的句子',
        siteHost: 'www.xiaohongshu.com',
      ),
      isNotEmpty,
      reason: 'the same site is enough to surface its hints',
    );
  });

  test('store returns package-matched hints and caps the count', () async {
    final temp = await Directory.systemTemp.createTemp('khy-kb-');
    addTearDown(() async {
      if (await temp.exists()) await temp.delete(recursive: true);
    });
    final store = UiTaskKnowledgeStore(filePath: p.join(temp.path, 'kb.json'));
    expect(await store.upsert(UiTaskKnowledge.fromRecording(recording())!), isTrue);

    final byPackage = await store.hintsFor(
      packages: const <String>['com.stepos.ailauncher'],
      goal: '再签到一次',
    );
    expect(byPackage, isNotEmpty);

    final byGoal = await store.hintsFor(
      packages: const <String>[],
      goal: '每天打开 Amoo 签到',
    );
    expect(byGoal, isNotEmpty);

    final unrelated = await store.hintsFor(
      packages: const <String>['com.other.app'],
      goal: '看看天气',
    );
    expect(unrelated, isEmpty);

    expect(await store.hintsFor(packages: const [], goal: '', limit: 0), isEmpty);

    // A second success merges instead of duplicating.
    await store.upsert(UiTaskKnowledge.fromRecording(recording())!);
    final latest = await store.latest();
    expect(latest!.successCount, 2);
    expect(latest.hints.length, 1);
  });
}
