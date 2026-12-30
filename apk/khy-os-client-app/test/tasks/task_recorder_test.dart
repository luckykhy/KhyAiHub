import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/tasks/task_recorder.dart';
import 'package:khy_os_client/core/tasks/task_recording.dart';
import 'package:khy_os_client/core/tasks/task_recording_store.dart';
import 'package:khy_os_client/core/ui_agent/ui_models.dart';

UiGraph graph({Set<UiRisk> risks = const <UiRisk>{}}) => UiGraph(
  observation: const UiObservation(
    id: 'o1',
    packageName: 'com.example.app',
    windowId: 'w1',
    displayId: 0,
    generation: 1,
    windowActive: true,
    windowFocused: true,
    screenWidth: 1080,
    screenHeight: 1920,
    screenshotDigest: 'digest-1',
    source: 'accessibility',
  ),
  risks: risks,
);

UiActionPlan click() => const UiActionPlan(
  observationId: 'o1',
  kind: UiActionKind.click,
  target: 'c01',
  intent: '继续',
  expected: 'screen_changed',
  progress: '一步',
);

UiActionResult verified() => const UiActionResult(
  state: UiActionResultState.verified,
  receipt: UiDispatchReceipt(
    accepted: true,
    verified: true,
    dispatchMayHaveOccurred: false,
    code: 'ok',
  ),
  evidence: <String, Object?>{
    'reason': '页面已切换',
    'acceptance_known': true,
    'acceptance_satisfied': true,
  },
);

void main() {
  late Directory temp;
  late TaskRecordingStore store;
  late DateTime now;

  setUp(() async {
    temp = await Directory.systemTemp.createTemp('khy-task-recorder-');
    store = TaskRecordingStore(rootPath: temp.path);
    now = DateTime.utc(2026, 12, 4, 8);
  });

  tearDown(() async {
    if (await temp.exists()) await temp.delete(recursive: true);
  });

  TaskRecorder recorder({
    TaskRecordingCapture? capture,
    int maxSteps = taskRecordingMaxSteps,
  }) => TaskRecorder(
    store: store,
    taskId: 'task-1',
    runId: 'run-1',
    sessionId: 'conversation-1',
    goal: '打开设置',
    capture: capture,
    clock: () => now,
    maxSteps: maxSteps,
  );

  test('records the initial screen and one action with a frame', () async {
    var captures = 0;
    final rec = recorder(
      capture: (displayId) async {
        captures++;
        return base64Encode(<int>[0xFF, 0xD8, 0xFF, 0xD9]);
      },
    );
    await rec.observe(graph(), captureFrame: true);
    await rec.action(click(), graph());
    await rec.verification(verified());
    await rec.finish(verdict: 'done', summary: '完成');

    expect(captures, 2);
    final loaded = await store.load('task-1');
    expect(loaded, isNotNull);
    expect(loaded!.verdict, 'done');
    expect(loaded.steps.length, 2);
    expect(loaded.steps.first.screenshotPath, 'frames/step-0000.jpg');
    expect(loaded.steps.last.screenshotPath, 'frames/step-0001.jpg');
    final verification = loaded.steps.last.verification;
    expect(verification, isNotNull);
    expect(verification!.state, 'verified');
    expect(verification.evidence, contains('页面已切换'));
    expect(verification.acceptanceSatisfied, isTrue);
  });

  test('credential screens never capture a frame', () async {
    var captures = 0;
    final rec = recorder(
      capture: (_) async {
        captures++;
        return base64Encode(<int>[1]);
      },
    );
    await rec.action(click(), graph(risks: const <UiRisk>{UiRisk.password}));
    await rec.finish(verdict: 'unknown');

    expect(captures, 0);
    final loaded = await store.load('task-1');
    expect(loaded!.steps.single.screenshotOmittedReason, 'sensitive');
    expect(loaded.steps.single.screenshotPath, isNull);
  });

  test('wait actions do not spend a frame', () async {
    var captures = 0;
    final rec = recorder(
      capture: (_) async {
        captures++;
        return base64Encode(<int>[1]);
      },
    );
    await rec.action(
      const UiActionPlan(
        observationId: 'o1',
        kind: UiActionKind.wait,
        intent: '等待加载',
        expected: 'screen_changed',
        progress: '等待',
      ),
      graph(),
    );
    expect(captures, 0);
  });

  test('usage and first feedback survive the seal', () async {
    final rec = recorder();
    now = now.add(const Duration(seconds: 3));
    rec.markFirstFeedback();
    rec.addUsage(
      const TaskRecordingUsage(
        modelCalls: 2,
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
      ),
    );
    now = now.add(const Duration(seconds: 7));
    await rec.finish(verdict: 'done');
    final loaded = await store.load('task-1');
    expect(loaded!.firstFeedbackMs, 3000);
    expect(loaded.usage.modelCalls, 2);
    expect(loaded.usage.totalTokens, 15);
    expect(loaded.durationMs, 10000);
  });

  test('step budget stops the recorder instead of growing without bound', () async {
    final rec = recorder(maxSteps: 2);
    await rec.observe(graph());
    await rec.observe(graph());
    await rec.observe(graph());
    await rec.action(click(), graph());
    final loaded = await store.load('task-1');
    expect(loaded!.steps.length, 2);
    expect(rec.truncated, isTrue);
  });

  test('finish is idempotent', () async {
    final rec = recorder();
    await rec.observe(graph());
    await rec.finish(verdict: 'done');
    final first = await store.load('task-1');
    now = now.add(const Duration(minutes: 1));
    await rec.finish(verdict: 'failed');
    final second = await store.load('task-1');
    expect(second!.verdict, 'done');
    expect(second.endedAtMs, first!.endedAtMs);
  });
}
