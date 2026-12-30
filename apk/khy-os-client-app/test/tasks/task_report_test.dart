import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/tasks/task_recording.dart';
import 'package:khy_os_client/core/tasks/task_report.dart';

TaskRecording sample() => TaskRecording(
  schemaVersion: taskRecordingSchemaVersion,
  taskId: 'task-1',
  runId: 'run-1',
  sessionId: 'conversation-1',
  goal: '打开小红书收集今天的笔记',
  startedAtMs: 10000,
  endedAtMs: 73000,
  verdict: 'partial',
  summary: '收集了 8 条，未完成第 9 条',
  usage: const TaskRecordingUsage(
    modelCalls: 6,
    promptTokens: 1200,
    completionTokens: 300,
    totalTokens: 1500,
  ),
  firstFeedbackAtMs: 12500,
  unfinished: const <String>['第 9 条笔记打开失败'],
  userAction: '请手动打开第 9 条',
  steps: const <TaskRecordingStep>[
    TaskRecordingStep(
      seq: 0,
      atMs: 10000,
      kind: TaskRecordingKind.observe,
      packageName: 'com.xingin.xhs',
      observationId: 'o1',
    ),
    TaskRecordingStep(
      seq: 1,
      atMs: 11000,
      kind: TaskRecordingKind.action,
      actionKind: 'click',
      target: '登录',
      intent: '打开登录页',
      verification: TaskRecordingVerification(
        state: 'verified',
        evidence: <String>['页面已切换'],
      ),
    ),
    TaskRecordingStep(
      seq: 2,
      atMs: 20000,
      kind: TaskRecordingKind.action,
      actionKind: 'set_text',
      target: '账号',
      intent: '输入账号',
      verification: TaskRecordingVerification(
        state: 'contradicted',
        evidence: <String>['password=secret-value', '验收条件未满足'],
      ),
    ),
    TaskRecordingStep(
      seq: 3,
      atMs: 70000,
      kind: TaskRecordingKind.action,
      actionKind: 'scroll',
      target: '笔记列表',
      verification: TaskRecordingVerification(
        state: 'unverified',
        evidence: <String>['存在未决执行效果'],
        pendingEffect: true,
      ),
    ),
  ],
);

void main() {
  test('derives counters and labels from the recording', () {
    final report = TaskReport(sample());
    expect(report.verdictLabel, '部分完成');
    expect(report.actionCount, 3);
    expect(report.observeCount, 1);
    expect(report.verifiedCount, 1);
    expect(report.contradictedCount, 1);
    expect(report.modelCalls, 6);
    expect(report.totalTokens, 1500);
    expect(report.durationLabel, '1 分 03 秒');
    expect(report.firstFeedbackLabel, '3 秒');
    expect(report.unfinished, <String>['第 9 条笔记打开失败']);
  });

  test('share text is bounded, redacts secrets and never claims screenshots', () {
    final text = TaskReport(sample()).shareText();
    expect(text, contains('【Khy 任务报告】'));
    expect(text, contains('结果：部分完成（partial）'));
    expect(text, contains('动作 3 步'));
    expect(text, contains('模型 6 次'));
    expect(text, contains('Token：输入 1200 / 输出 300（合计 1500）'));
    expect(text, contains('1 步已核实'));
    expect(text, contains('1 步矛盾'));
    expect(text, contains('未完成：第 9 条笔记打开失败'));
    expect(text, contains('需要你：请手动打开第 9 条'));
    expect(text, contains('默认不随报告分享'));
    expect(text, isNot(contains('secret-value')));
    expect(text, contains('password=[已隐藏]'));
  });

  test('share text caps the step list but reports the remainder', () {
    final steps = <TaskRecordingStep>[
      for (var i = 0; i < 12; i++)
        TaskRecordingStep(
          seq: i,
          atMs: i * 1000,
          kind: TaskRecordingKind.action,
          actionKind: 'click',
          target: 'c$i',
        ),
    ];
    final recording = sample().copyWith(steps: steps);
    final text = TaskReport(recording).shareText(maxSteps: 5);
    expect(text, contains('…另 7 步'));
  });

  test('screenshot wording matches the chosen share mode', () {
    final report = TaskReport(sample());
    expect(report.shareText(), contains('默认不随报告分享'));
    expect(
      report.shareText(includeScreenshots: true),
      contains('随报告一起分享'),
    );
    expect(
      report.shareText(includeScreenshots: true),
      isNot(contains('默认不随报告分享')),
    );
  });

  test('json projection is parseable and carries no raw recording object', () {
    final json = jsonDecode(TaskReport(sample()).json) as Map<String, dynamic>;
    expect(json['task_id'], 'task-1');
    expect(json['actions'], 3);
    expect(json['total_tokens'], 1500);
    expect(json['unfinished'], <String>['第 9 条笔记打开失败']);
    expect(json['steps'], isA<List<dynamic>>());
    expect((json['steps'] as List<dynamic>).length, 4);
  });
}
