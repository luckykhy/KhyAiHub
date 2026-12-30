import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/tasks/task_approval_bridge.dart';
import 'package:khy_os_client/core/tasks/task_runtime_controller.dart';
import 'package:khy_os_client/core/floating/task_state.dart';
import 'package:khy_os_client/core/tools/tool_engine.dart';
import 'package:khy_os_client/core/tools/ui_agent_tool.dart';
import 'package:khy_os_client/core/ui_agent/p2_ui_execution_gateway.dart';
import 'package:khy_os_client/core/ui_agent/ui_adapter.dart';
import 'package:khy_os_client/core/ui_agent/ui_agent_runner.dart';
import 'package:khy_os_client/core/ui_agent/ui_models.dart';
import 'package:khy_os_client/core/ui_agent/ui_report_sink.dart';
import 'package:khy_os_client/core/wechat/wechat_approval_bridge.dart';

import 'tasks/fake_task_repository.dart';
import 'ui_agent/p2_test_support.dart';
import 'ui_agent/test_support.dart';

final class _Adapter implements UiAdapter {
  @override
  Future<UiObservation> observe() async => uiObservation();

  @override
  Future<UiDispatchReceipt> execute(
    UiActionPlan plan,
    UiGraph graph,
    UiObservation observation,
  ) async => throw UnsupportedError('not used by tool test');
}

final class _Runner extends UiAgentRunner {
  _Runner({
    required super.runtime,
    required super.gateway,
    required super.adapter,
    required super.approvalChannel,
    required super.reportSink,
  }) : super(transport: (_) async => <String, dynamic>{});

  UiTaskSpec? spec;
  String? sessionId;

  @override
  Future<UiAgentRunResult> run(
    UiTaskSpec taskSpec, {
    required String sessionId,
    String? appQuery,
    List<String>? allowedPackages,
    List<int>? allowedDisplayIds,
    List<String>? acceptanceCriteria,
    CancelToken? cancelToken,
  }) async {
    this.spec = taskSpec;
    this.sessionId = sessionId;
    final snapshot = TaskSnapshot(
      phase: TaskPhase.awaitingApproval,
      taskId: 'task-1',
      runId: 'run-1',
      terminalEventId: 'event-1',
    );
    final report = reportSink.terminal(
      verdict: UiAgentVerdict.needsUser,
      snapshot: snapshot,
      reason: '需要用户选择',
      userAction: '选择目标应用',
    );
    return UiAgentRunResult(report: report);
  }
}

void main() {
  test('ui_agent schema delegates approval to the bounded runner', () {
    final tool = createUiAgentTool(
      runnerFactory: () => throw StateError('unused'),
    );
    expect(tool.name, 'ui_agent');
    expect(tool.permission, PermissionLevel.auto);
    expect(tool.inputSchema['required'], contains('goal'));
    final properties = tool.inputSchema['properties'] as Map;
    expect(
      properties.keys,
      containsAll(<String>[
        'appQuery',
        'allowedPackages',
        'allowedDisplayIds',
        'acceptanceCriteria',
        'maxSteps',
        'maxWrites',
        'recipeId',
      ]),
    );
  });

  test(
    'execute builds UiTaskSpec and returns verdict/steps/artifacts/needsUser',
    () async {
      final repository = FakeTaskRepository();
      final approval = FakeApprovalChannel(WechatApprovalDecision.allow);
      final runtime = TaskRuntimeController(
        repository: repository,
        approvals: TaskApprovalBridge(
          repository: repository,
          channel: approval,
        ),
      );
      final adapter = _Adapter();
      final gateway = P2UiExecutionGateway(
        repository: repository,
        adapter: adapter,
        approvals: runtime.approvals,
      );
      final sink = UiReportSink();
      final runner = _Runner(
        runtime: runtime,
        gateway: gateway,
        adapter: adapter,
        approvalChannel: approval,
        reportSink: sink,
      );
      final tool = createUiAgentTool(
        runnerFactory: () => runner,
        sessionIdFactory: () => 'conversation-42',
      );

      final result = await tool.execute(<String, dynamic>{
        'goal': '跨应用完成操作',
        'maxSteps': 3,
        'maxWrites': 1,
        'acceptanceCriteria': <String>['text_contains:完成'],
        'recipeId': 'browser_search',
      });

      expect(runner.sessionId, 'conversation-42');
      expect(runner.spec?.goal, '跨应用完成操作');
      expect(runner.spec?.maxSteps, 3);
      expect(runner.spec?.maxWrites, 1);
      expect(runner.spec?.recipeId, 'browser_search');
      expect(result.success, isTrue);
      expect(result.metadata?['verdict'], 'needsUser');
      expect(result.metadata?['steps'], 0);
      expect(result.metadata?['artifacts'], isEmpty);
      expect(result.metadata?['needsUser'], isTrue);
    },
  );
}
