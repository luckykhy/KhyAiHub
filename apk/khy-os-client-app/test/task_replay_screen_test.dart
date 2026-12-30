import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/tasks/task_recording.dart';
import 'package:khy_os_client/core/tasks/task_recording_store.dart';
import 'package:khy_os_client/ui/screens/task_replay_screen.dart';

TaskRecording sampleRecording() => TaskRecording(
  schemaVersion: taskRecordingSchemaVersion,
  taskId: 'task-replay',
  runId: 'run-1',
  sessionId: 'conversation-1',
  goal: '打开设置并查看 Wi-Fi',
  startedAtMs: 10000,
  endedAtMs: 25000,
  verdict: 'done',
  usage: const TaskRecordingUsage(modelCalls: 3, totalTokens: 900),
  steps: const <TaskRecordingStep>[
    TaskRecordingStep(
      seq: 0,
      atMs: 10000,
      kind: TaskRecordingKind.observe,
      packageName: 'com.android.settings',
      displayId: 0,
      observationId: 'o1',
    ),
    TaskRecordingStep(
      seq: 1,
      atMs: 12000,
      kind: TaskRecordingKind.action,
      actionKind: 'click',
      target: 'Wi-Fi',
      intent: '打开 Wi-Fi 页面',
      verification: TaskRecordingVerification(
        state: 'verified',
        evidence: <String>['页面已切换'],
      ),
    ),
    TaskRecordingStep(
      seq: 2,
      atMs: 15000,
      kind: TaskRecordingKind.action,
      actionKind: 'set_text',
      target: '密码',
      screenshotOmittedReason: 'sensitive',
      verification: TaskRecordingVerification(
        state: 'contradicted',
        evidence: <String>['禁止操作密码字段'],
      ),
    ),
  ],
);

void main() {
  late Directory temp;
  late TaskRecordingStore store;

  setUp(() async {
    temp = await Directory.systemTemp.createTemp('khy-replay-ui-');
    store = TaskRecordingStore(rootPath: temp.path);
  });

  tearDown(() async {
    if (await temp.exists()) await temp.delete(recursive: true);
  });

  testWidgets('renders the timeline and moves between steps', (tester) async {
    await tester.pumpWidget(
      MaterialApp(
        home: TaskReplayScreen(recording: sampleRecording(), store: store),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('任务回放'), findsOneWidget);
    expect(find.textContaining('打开设置并查看 Wi-Fi'), findsOneWidget);
    expect(find.textContaining('1. 观察'), findsOneWidget);
    expect(find.textContaining('2. click「Wi-Fi」'), findsOneWidget);
    expect(find.text('第 1 / 3 步'), findsOneWidget);

    await tester.tap(find.byTooltip('下一步'));
    await tester.pump();
    expect(find.text('第 2 / 3 步'), findsOneWidget);

    await tester.tap(find.byTooltip('上一步'));
    await tester.pump();
    expect(find.text('第 1 / 3 步'), findsOneWidget);
  });

  testWidgets('a sensitive step explains the missing frame', (tester) async {
    await tester.pumpWidget(
      MaterialApp(
        home: TaskReplayScreen(recording: sampleRecording(), store: store),
      ),
    );
    await tester.pumpAndSettle();

    await tester.tap(find.textContaining('3. set_text「密码」'));
    await tester.pumpAndSettle();

    expect(find.text('敏感页面未截屏'), findsWidgets);
    expect(find.textContaining('结果：矛盾'), findsOneWidget);
    expect(find.textContaining('证据：禁止操作密码字段'), findsOneWidget);
  });
}
