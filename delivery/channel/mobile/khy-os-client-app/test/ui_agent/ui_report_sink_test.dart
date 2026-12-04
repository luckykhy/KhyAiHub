import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/agent/execution_log.dart';
import 'package:khy_os_client/core/floating/task_state.dart';
import 'package:khy_os_client/core/ui_agent/ui_models.dart';
import 'package:khy_os_client/core/ui_agent/ui_report_sink.dart';

import 'test_support.dart';

void main() {
  test(
    'records digest-only action evidence and produces a Chinese summary',
    () {
      final log = ExecutionLog(conversationId: 'c1', userMessage: 'goal');
      UiReport? terminal;
      final sink = UiReportSink(
        executionLog: log,
        onTerminal: (report) => terminal = report,
      );
      final observation = uiObservation(id: 'o1');
      final graph = UiGraph(observation: observation);
      const plan = UiActionPlan(
        observationId: 'o1',
        kind: UiActionKind.setText,
        target: 'c01',
        text: 'password=do-not-store',
        intent: 'input',
        expected: 'none',
        progress: 'continue',
      );
      const result = UiActionResult(
        state: UiActionResultState.verified,
        receipt: UiDispatchReceipt(
          accepted: true,
          verified: true,
          dispatchMayHaveOccurred: false,
        ),
        evidence: <String, Object?>{
          'reason': '输入回读与屏幕文本精确匹配',
          'acceptance_known': true,
          'acceptance_satisfied': true,
          'pending_effect': false,
        },
      );

      sink.action(plan, graph);
      sink.verification(result);
      sink.recordStep(action: 'set_text', target: 'c01', result: result);
      final snapshot = const TaskSnapshot(
        phase: TaskPhase.done,
        taskId: 'task-1',
        runId: 'run-1',
        terminalEventId: 'event-1',
      );
      final report = sink.terminal(
        verdict: UiAgentVerdict.done,
        snapshot: snapshot,
        reason: '验收通过',
      );

      expect(terminal, same(report));
      expect(report.summary, contains('UI 任务已完成'));
      expect(report.summary, contains('已完成 1 个动作'));
      expect(report.summary, contains('验证证据'));
      expect(log.steps.single.args.toString(), isNot(contains('do-not-store')));
      expect(log.steps.single.args.toString(), isNot(contains('password')));
      expect(report.toJson().toString(), isNot(contains('do-not-store')));
    },
  );

  test('needUser summary states the required user action', () {
    final sink = UiReportSink();
    final report = sink.terminal(
      verdict: UiAgentVerdict.needsUser,
      snapshot: const TaskSnapshot(
        phase: TaskPhase.awaitingApproval,
        taskId: 'task-1',
        runId: 'run-1',
        terminalEventId: 'event-1',
      ),
      reason: '需要选择目标应用',
      userAction: '选择要操作的应用',
      unfinished: const <String>['尚未开始界面操作'],
    );

    expect(report.needsUser, isTrue);
    expect(report.summary, contains('需要你处理'));
    expect(report.summary, contains('选择要操作的应用'));
    expect(report.summary, contains('未完成'));
  });

  test('redacts common secret assignments and six-digit OTP values', () {
    final safe = sanitizeUiReportText(
      'password=hunter2 otp:123456 token=abc-def 正常文字',
    );
    expect(safe, isNot(contains('hunter2')));
    expect(safe, isNot(contains('123456')));
    expect(safe, isNot(contains('abc-def')));
    expect(safe, contains('正常文字'));
  });
}
