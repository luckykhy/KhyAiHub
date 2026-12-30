import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/tasks/task_recording.dart';
import 'package:khy_os_client/core/tasks/task_recording_store.dart';

TaskRecording recording(String taskId) => TaskRecording(
  schemaVersion: taskRecordingSchemaVersion,
  taskId: taskId,
  runId: 'run-1',
  sessionId: 'conversation-1',
  goal: '打开设置并查看 Wi-Fi',
  startedAtMs: 1000,
  endedAtMs: 5000,
  verdict: 'done',
  summary: '完成了任务',
  usage: const TaskRecordingUsage(
    modelCalls: 3,
    promptTokens: 100,
    completionTokens: 40,
    totalTokens: 140,
  ),
  firstFeedbackAtMs: 1200,
  steps: const <TaskRecordingStep>[
    TaskRecordingStep(
      seq: 0,
      atMs: 1000,
      kind: TaskRecordingKind.observe,
      packageName: 'com.android.settings',
      displayId: 0,
      observationId: 'o1',
    ),
    TaskRecordingStep(
      seq: 1,
      atMs: 2000,
      kind: TaskRecordingKind.action,
      actionKind: 'click',
      target: 'Wi-Fi',
      intent: '打开 Wi-Fi 页面',
      packageName: 'com.android.settings',
      displayId: 0,
      observationId: 'o1',
      screenshotPath: 'frames/step-0001.jpg',
    ),
  ],
);

void main() {
  late Directory temp;

  setUp(() async {
    temp = await Directory.systemTemp.createTemp('khy-task-recording-');
  });

  tearDown(() async {
    if (await temp.exists()) await temp.delete(recursive: true);
  });

  test('save/load round-trips every field and sorts steps', () async {
    final store = TaskRecordingStore(rootPath: temp.path);
    expect(await store.save(recording('task-a')), isTrue);

    final loaded = await store.load('task-a');
    expect(loaded, isNotNull);
    expect(loaded!.taskId, 'task-a');
    expect(loaded.runId, 'run-1');
    expect(loaded.goal, '打开设置并查看 Wi-Fi');
    expect(loaded.verdict, 'done');
    expect(loaded.durationMs, 4000);
    expect(loaded.firstFeedbackMs, 200);
    expect(loaded.usage.modelCalls, 3);
    expect(loaded.usage.totalTokens, 140);
    expect(loaded.steps.length, 2);
    expect(loaded.steps.last.actionKind, 'click');
    expect(loaded.steps.last.screenshotPath, 'frames/step-0001.jpg');
  });

  test('malformed or newer-schema files read as no recording', () async {
    final store = TaskRecordingStore(rootPath: temp.path);
    final dir = await store.taskDir('task-b');
    await Directory(dir!).create(recursive: true);
    final file = await store.recordingFile('task-b');
    await File(file!).writeAsString('{not json');
    expect(await store.load('task-b'), isNull);

    await File(file).writeAsString(
      jsonEncode(<String, Object?>{'schema_version': 99, 'task_id': 'task-b'}),
    );
    expect(await store.load('task-b'), isNull);
  });

  test('frames are written under frames/ and resolved safely', () async {
    final store = TaskRecordingStore(rootPath: temp.path);
    final relative = await store.saveFrame(
      taskId: 'task-c',
      seq: 3,
      base64Image: base64Encode(<int>[0xFF, 0xD8, 0xFF, 0xD9]),
    );
    expect(relative, 'frames/step-0003.jpg');
    final file = await store.frameFile('task-c', relative!);
    expect(await File(file!).exists(), isTrue);

    expect(await store.frameFile('task-c', '../escape.jpg'), isNull);
    expect(await store.frameFile('task-c', 'frames/../../escape.jpg'), isNull);
  });

  test('frame count budget prunes the oldest frames', () async {
    final store = TaskRecordingStore(rootPath: temp.path, maxFrames: 2);
    for (var seq = 1; seq <= 3; seq++) {
      await store.saveFrame(
        taskId: 'task-d',
        seq: seq,
        base64Image: base64Encode(<int>[seq]),
      );
    }
    final dir = Directory(
      '${(await store.taskDir('task-d'))}${Platform.pathSeparator}frames',
    );
    final names = dir
        .listSync()
        .whereType<File>()
        .map((file) => file.uri.pathSegments.last)
        .toList()
      ..sort();
    expect(names, <String>['step-0002.jpg', 'step-0003.jpg']);
  });

  test('delete removes the task directory', () async {
    final store = TaskRecordingStore(rootPath: temp.path);
    await store.save(recording('task-e'));
    expect(await store.delete('task-e'), isTrue);
    expect(await store.load('task-e'), isNull);
  });
}
