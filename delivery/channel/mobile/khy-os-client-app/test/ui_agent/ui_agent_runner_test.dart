import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/tasks/task_approval_bridge.dart';
import 'package:khy_os_client/core/tasks/task_models.dart';
import 'package:khy_os_client/core/tasks/task_recorder.dart';
import 'package:khy_os_client/core/tasks/task_recording.dart';
import 'package:khy_os_client/core/tasks/task_recording_store.dart';
import 'package:khy_os_client/core/tasks/task_runtime_controller.dart';
import 'package:khy_os_client/core/ui_agent/p2_ui_execution_gateway.dart';
import 'package:khy_os_client/core/ui_agent/ui_adapter.dart';
import 'package:khy_os_client/core/ui_agent/ui_agent_runner.dart';
import 'package:khy_os_client/core/ui_agent/ui_app_allowlist.dart';
import 'package:khy_os_client/core/ui_agent/ui_models.dart';
import 'package:khy_os_client/core/ui_agent/ui_report_sink.dart';
import 'package:khy_os_client/core/floating/task_state.dart';
import 'package:khy_os_client/core/floating/terminal_handoff.dart';
import 'package:khy_os_client/core/floating/ui_task_return_coordinator.dart';
import 'package:khy_os_client/core/services/device_control.dart';
import 'package:khy_os_client/core/wechat/wechat_approval_bridge.dart';

import '../tasks/fake_task_repository.dart';
import 'p2_test_support.dart';
import 'test_support.dart';

final class FakeRunnerAdapter implements UiAdapter {
  FakeRunnerAdapter(this.current);

  UiObservation current;
  final List<UiActionPlan> executed = <UiActionPlan>[];
  bool throwOnExecute = false;
  UiObservation Function(UiActionPlan plan)? afterExecute;

  @override
  Future<UiObservation> observe() async => current;

  @override
  Future<UiDispatchReceipt> execute(
    UiActionPlan plan,
    UiGraph graph,
    UiObservation observation,
  ) async {
    executed.add(plan);
    if (throwOnExecute) throw StateError('adapter crashed');
    final next = afterExecute?.call(plan) ?? current;
    current = next;
    return UiDispatchReceipt(
      accepted: true,
      verified: true,
      dispatchMayHaveOccurred: false,
      postObservation: next,
      code: 'ok',
    );
  }
}

final class FakeTransport {
  FakeTransport(this.responses);

  final List<Map<String, dynamic>> responses;
  final List<Map<String, dynamic>> bodies = <Map<String, dynamic>>[];

  Future<Map<String, dynamic>> call(Map<String, dynamic> body) async {
    bodies.add(body);
    if (responses.isEmpty) throw StateError('unexpected model call');
    return responses.removeAt(0);
  }
}

Map<String, dynamic> modelReply(Object action) => <String, dynamic>{
  'choices': <Map<String, dynamic>>[
    {
      'message': <String, dynamic>{'content': jsonEncode(action)},
    },
  ],
};

Map<String, dynamic> clickAction(String observationId) => <String, dynamic>{
  'observationId': observationId,
  'kind': 'click',
  'target': 'c01',
  'intent': 'continue',
  'expected': 'screen_changed',
  'progress': 'one step',
};

UiObservation screen({
  required String id,
  String text = 'Continue',
  bool clickable = true,
}) => uiObservation(
  id: id,
  packageName: 'com.example.browser',
  windowId: 'window-1',
  generation: id == 'o1' ? 1 : 2,
  rawNodes: <Map<String, Object?>>[
    uiNode(
      nodeId: 'button',
      text: text,
      role: 'button',
      clickable: clickable,
      bounds: const {'x': 10, 'y': 10, 'w': 200, 'h': 80},
    ),
  ],
);

void main() {
  late FakeTaskRepository repository;
  late FakeRunnerAdapter adapter;
  late FakeApprovalChannel approval;
  late FakeClock clock;
  late TaskRuntimeController runtime;
  late P2UiExecutionGateway gateway;
  late UiReportSink sink;
  late StreamController<UiTaskReturnLifecycle> lifecycle;
  late UiTaskReturnCoordinator returnCoordinator;
  late List<TerminalHandoff> handoffs;
  late int sequence;

  setUp(() {
    repository = FakeTaskRepository();
    adapter = FakeRunnerAdapter(screen(id: 'o1'));
    approval = FakeApprovalChannel(WechatApprovalDecision.allow);
    clock = FakeClock(DateTime.utc(2026, 12, 3, 12));
    runtime = TaskRuntimeController(
      repository: repository,
      approvals: TaskApprovalBridge(repository: repository, channel: approval),
      clock: clock.call,
    );
    gateway = P2UiExecutionGateway(
      repository: repository,
      adapter: adapter,
      approvals: runtime.approvals,
      clock: clock.call,
      idFactory: () => 'gateway-${sequence++}',
    );
    sink = UiReportSink();
    lifecycle = StreamController<UiTaskReturnLifecycle>.broadcast();
    handoffs = <TerminalHandoff>[];
    returnCoordinator = UiTaskReturnCoordinator(
      offerHandoff: (handoff) {
        handoffs.add(handoff);
        return true;
      },
      bringToForeground: () async => true,
      isForeground: () async => true,
      lifecycle: lifecycle.stream,
      openTask: (_) async => true,
      clock: clock.call,
    );
    lifecycle.add(UiTaskReturnLifecycle.resumed);
    sequence = 0;
  });

  tearDown(() async {
    await returnCoordinator.dispose();
    await lifecycle.close();
  });

  UiAgentRunner runner(FakeTransport transport) => UiAgentRunner(
    runtime: runtime,
    gateway: gateway,
    adapter: adapter,
    transport: transport.call,
    approvalChannel: approval,
    reportSink: sink,
    returnCoordinator: returnCoordinator,
    appResolver: (_) async =>
        const AppInfo(label: 'Example', packageName: 'com.example.browser'),
    clock: clock.call,
    idFactory: () => 'runner-${sequence++}',
  );

  test(
    'approves once, loops model actions, verifies and returns done',
    () async {
      adapter.afterExecute = (_) =>
          screen(id: 'o2', text: 'Done', clickable: false);
      final transport = FakeTransport(<Map<String, dynamic>>[
        modelReply(clickAction('o1')),
        modelReply(<String, Object?>{
          'decision': 'requestDone',
          'reason': '目标页面已打开',
        }),
      ]);

      final result = await runner(transport).run(
        uiTask(
          acceptanceCriteria: const <String>['text_contains:Done'],
          maxSteps: 4,
        ),
        sessionId: 'conversation-1',
        appQuery: 'Example',
      );

      expect(result.verdict, UiAgentVerdict.done);
      expect(approval.requests, 1);
      expect(approval.tools.single, 'ui.authorize_task');
      expect(adapter.executed.length, 1);
      expect(transport.bodies.length, 2);
      expect(transport.bodies.first.containsKey('tools'), isFalse);
      expect(result.report.steps.single.action, 'click');
      expect(result.report.summary, contains('UI 任务已完成'));
      expect(handoffs.single.outcome, TaskPhase.done);
      final task = (await repository.findTask(TaskId(result.snapshot.taskId)))!;
      expect(task.verdict, TaskVerdict.done);
    },
  );

  test(
    'default screen_changed acceptance is judged against the pre-action screen',
    () async {
      // No acceptanceCriteria on purpose: the runner then defaults to
      // screen_changed, which is only meaningful when compared with the
      // observation before the last action.
      adapter.afterExecute = (_) =>
          screen(id: 'o2', text: 'Done', clickable: false);
      final transport = FakeTransport(<Map<String, dynamic>>[
        modelReply(clickAction('o1')),
        modelReply(<String, Object?>{
          'decision': 'requestDone',
          'reason': '页面已变化',
        }),
      ]);

      final result = await runner(transport).run(
        uiTask(maxSteps: 4),
        sessionId: 'conversation-1',
        appQuery: 'Example',
      );

      expect(result.verdict, UiAgentVerdict.done);
      expect(adapter.executed.length, 1);
    },
  );

  test('needUser pauses without dispatch and returns a help handoff', () async {
    final transport = FakeTransport(<Map<String, dynamic>>[
      modelReply(<String, Object?>{
        'decision': 'needUser',
        'reason': '需要用户选择目标应用',
        'question': '请选择要操作的应用',
      }),
    ]);

    final result = await runner(transport).run(
      uiTask(acceptanceCriteria: const <String>['text_contains:Done']),
      sessionId: 'conversation-1',
      appQuery: 'Example',
    );

    expect(result.verdict, UiAgentVerdict.needsUser);
    expect(result.needsUser, isTrue);
    expect(adapter.executed, isEmpty);
    expect(approval.requests, 1);
    final task = (await repository.findTask(TaskId(result.snapshot.taskId)))!;
    expect(task.execution, TaskExecutionState.waitingExternal);
    expect(handoffs.single.outcome, TaskPhase.awaitingApproval);
  });

  test('unknown effect is never replayed and settles unknown', () async {
    adapter.throwOnExecute = true;
    final transport = FakeTransport(<Map<String, dynamic>>[
      modelReply(clickAction('o1')),
    ]);

    final result = await runner(transport).run(
      uiTask(acceptanceCriteria: const <String>['text_contains:Done']),
      sessionId: 'conversation-1',
      appQuery: 'Example',
    );

    expect(result.verdict, UiAgentVerdict.unknown);
    expect(adapter.executed.length, 1);
    expect(transport.bodies.length, 1);
    expect(result.report.summary, contains('结果未知'));
    expect(handoffs.single.outcome, TaskPhase.unknown);
  });

  test('max steps settles partial and never reports done', () async {
    adapter.afterExecute = (_) =>
        screen(id: 'o2', text: 'Done', clickable: false);
    final transport = FakeTransport(<Map<String, dynamic>>[
      modelReply(clickAction('o1')),
    ]);

    final result = await runner(transport).run(
      uiTask(
        acceptanceCriteria: const <String>['text_contains:Done'],
        maxSteps: 1,
      ),
      sessionId: 'conversation-1',
      appQuery: 'Example',
    );

    expect(result.verdict, UiAgentVerdict.partial);
    expect(adapter.executed.length, 1);
    expect(result.snapshot.phase, isNot(TaskPhase.done));
  });

  test(
    'requestDone without satisfied acceptance does not settle done',
    () async {
      final transport = FakeTransport(<Map<String, dynamic>>[
        modelReply(<String, Object?>{
          'decision': 'requestDone',
          'reason': '模型认为完成',
        }),
      ]);

      final result = await runner(transport).run(
        uiTask(acceptanceCriteria: const <String>['text_contains:Missing']),
        sessionId: 'conversation-1',
        appQuery: 'Example',
      );

      expect(result.verdict, isNot(UiAgentVerdict.done));
      expect(adapter.executed, isEmpty);
    },
  );

  test('records observations, actions and verification durably', () async {
    final temp = await Directory.systemTemp.createTemp('khy-runner-recording-');
    addTearDown(() async {
      if (await temp.exists()) await temp.delete(recursive: true);
    });
    final store = TaskRecordingStore(rootPath: temp.path);
    var captures = 0;
    adapter.afterExecute = (_) =>
        screen(id: 'o2', text: 'Done', clickable: false);
    final transport = FakeTransport(<Map<String, dynamic>>[
      modelReply(clickAction('o1')),
      modelReply(<String, Object?>{
        'decision': 'requestDone',
        'reason': '目标页面已打开',
      }),
    ]);
    final recordingRunner = UiAgentRunner(
      runtime: runtime,
      gateway: gateway,
      adapter: adapter,
      transport: transport.call,
      approvalChannel: approval,
      reportSink: sink,
      returnCoordinator: returnCoordinator,
      appResolver: (_) async =>
          const AppInfo(label: 'Example', packageName: 'com.example.browser'),
      clock: clock.call,
      idFactory: () => 'runner-${sequence++}',
      recorderFactory: (taskId, runId, sessionId, goal) => TaskRecorder(
        store: store,
        taskId: taskId.value,
        runId: runId.value,
        sessionId: sessionId,
        goal: goal,
        clock: clock.call,
        capture: (_) async {
          captures++;
          return base64Encode(<int>[0xFF, 0xD8, 0xFF, 0xD9]);
        },
      ),
    );

    final result = await recordingRunner.run(
      uiTask(
        acceptanceCriteria: const <String>['text_contains:Done'],
        maxSteps: 4,
      ),
      sessionId: 'conversation-1',
      appQuery: 'Example',
    );

    expect(result.verdict, UiAgentVerdict.done);
    final recording = await store.load(result.snapshot.taskId);
    expect(recording, isNotNull);
    expect(recording!.verdict, 'done');
    expect(recording.goal, isNotEmpty);
    final actions = recording.steps
        .where((step) => step.kind == TaskRecordingKind.action)
        .toList(growable: false);
    expect(actions.length, 1);
    expect(actions.single.actionKind, 'click');
    expect(actions.single.verification, isNotNull);
    expect(actions.single.screenshotPath, isNotNull);
    expect(recording.usage.modelCalls, 2);
    expect(captures, greaterThanOrEqualTo(2));
  });

  test(
    'derives a cross-app allowlist and resolves launch labels to packages',
    () async {
      const gameApp = AppInfo(
        label: '星穹铁道',
        packageName: 'com.mihoyo.starrail',
      );
      const browserApp = AppInfo(
        label: '浏览器',
        packageName: 'com.example.browser',
      );
      adapter.afterExecute = (_) =>
          screen(id: 'o2', text: 'Done', clickable: false);
      final transport = FakeTransport(<Map<String, dynamic>>[
        modelReply(<String, Object?>{
          'observationId': 'o1',
          'kind': 'launch_app',
          'appQuery': '星穹铁道',
          'intent': '打开游戏',
          'expected': 'screen_changed',
          'progress': '打开游戏',
        }),
        modelReply(<String, Object?>{
          'decision': 'requestDone',
          'reason': '已经看到体力值',
        }),
      ]);
      final crossAppRunner = UiAgentRunner(
        runtime: runtime,
        gateway: gateway,
        adapter: adapter,
        transport: transport.call,
        approvalChannel: approval,
        reportSink: sink,
        returnCoordinator: returnCoordinator,
        appResolver: (query) async =>
            query.contains('星穹') || query == gameApp.packageName
            ? gameApp
            : null,
        allowlistResolver:
            ({
              required String goal,
              required String currentPackage,
              String? appQuery,
              AppInfo? targetApp,
            }) async {
              final allowlist = await UiAppAllowlistResolver(
                loadInstalledApps: () async =>
                    const <AppInfo>[browserApp, gameApp],
              ).resolve(
                goal: goal,
                currentPackage: currentPackage,
                appQuery: appQuery,
                targetApp: targetApp,
              );
              return allowlist.packages;
            },
        clock: clock.call,
        idFactory: () => 'runner-${sequence++}',
      );

      final result = await crossAppRunner.run(
        uiTask(
          acceptanceCriteria: const <String>['text_contains:Done'],
          allowedPackages: const <String>[],
          maxSteps: 4,
        ),
        sessionId: 'conversation-1',
        appQuery: '星穹铁道',
      );

      expect(result.verdict, UiAgentVerdict.done);
      expect(adapter.executed.single.kind, UiActionKind.launchApp);
      expect(adapter.executed.single.appQuery, gameApp.packageName);
      expect(
        approval.params.first['allowed_packages'],
        containsAll(<String>['com.example.browser', gameApp.packageName]),
      );
    },
  );

  test('injects bounded local knowledge hints as advice', () async {
    adapter.afterExecute = (_) =>
        screen(id: 'o2', text: 'Done', clickable: false);
    final transport = FakeTransport(<Map<String, dynamic>>[
      modelReply(clickAction('o1')),
      modelReply(<String, Object?>{
        'decision': 'requestDone',
        'reason': '已完成',
      }),
    ]);
    final knowledgeRunner = UiAgentRunner(
      runtime: runtime,
      gateway: gateway,
      adapter: adapter,
      transport: transport.call,
      approvalChannel: approval,
      reportSink: sink,
      returnCoordinator: returnCoordinator,
      appResolver: (_) async =>
          const AppInfo(label: 'Example', packageName: 'com.example.browser'),
      knowledgeHints:
          ({
            required List<String> packages,
            required String goal,
            String? siteHost,
          }) async => <String>[
            'click「签到」 → verified（签到成功）',
            for (var i = 0; i < 10; i++) 'hint-$i',
          ],
      clock: clock.call,
      idFactory: () => 'runner-${sequence++}',
    );

    final result = await knowledgeRunner.run(
      uiTask(
        acceptanceCriteria: const <String>['text_contains:Done'],
        maxSteps: 4,
      ),
      sessionId: 'conversation-1',
      appQuery: 'Example',
    );

    expect(result.verdict, UiAgentVerdict.done);
    final messages = transport.bodies.first['messages'] as List<dynamic>;
    final system = (messages.first as Map)['content'] as String;
    expect(system, contains('历史成功经验'));
    expect(system, contains('click「签到」 → verified（签到成功）'));
    expect('- '.allMatches(system).length, lessThanOrEqualTo(6));
  });

  test('rejects a derived allowlist that omits the resolved target', () async {
    const gameApp = AppInfo(
      label: '星穹铁道',
      packageName: 'com.mihoyo.starrail',
    );
    final transport = FakeTransport(const <Map<String, dynamic>>[]);
    final refusingRunner = UiAgentRunner(
      runtime: runtime,
      gateway: gateway,
      adapter: adapter,
      transport: transport.call,
      approvalChannel: approval,
      reportSink: sink,
      returnCoordinator: returnCoordinator,
      appResolver: (_) async => gameApp,
      allowlistResolver:
          ({
            required String goal,
            required String currentPackage,
            String? appQuery,
            AppInfo? targetApp,
          }) async => <String>['com.example.browser'],
      clock: clock.call,
      idFactory: () => 'runner-${sequence++}',
    );

    final result = await refusingRunner.run(
      uiTask(allowedPackages: const <String>[], maxSteps: 4),
      sessionId: 'conversation-1',
      appQuery: '星穹铁道',
    );

    expect(result.verdict, UiAgentVerdict.unknown);
    expect(adapter.executed, isEmpty);
    expect(approval.requests, 0);
  });
}
