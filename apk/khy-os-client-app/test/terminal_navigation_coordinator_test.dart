import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/floating/floating_status_controller.dart';
import 'package:khy_os_client/core/floating/floating_task_hub.dart';
import 'package:khy_os_client/core/floating/task_state.dart';
import 'package:khy_os_client/core/floating/terminal_handoff.dart';
import 'package:khy_os_client/core/floating/terminal_navigation_coordinator.dart';

Future<void> _pump() async {
  await Future<void>.delayed(Duration.zero);
  await Future<void>.delayed(Duration.zero);
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  late Directory tmp;
  late FloatingStatusController controller;
  final hub = FloatingTaskHub.instance;

  setUp(() async {
    tmp = await Directory.systemTemp.createTemp('terminal-nav-test');
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(
          const MethodChannel('plugins.flutter.io/path_provider'),
          (call) async => tmp.path,
        );
    controller = FloatingStatusController(
      store: TaskStateStore(File('${tmp.path}/floating/task_state.json')),
    );
    hub.controllerOverride = controller;
    await hub.ensureStarted();
  });

  tearDown(() async {
    await hub.dispose();
    hub.controllerOverride = null;
    hub.openStatusHandler = null;
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(
          const MethodChannel('plugins.flutter.io/path_provider'),
          null,
        );
    if (tmp.existsSync()) tmp.deleteSync(recursive: true);
  });

  test('foreground done navigates exactly once', () async {
    final requests = <OpenStatusRequest>[];
    final coordinator = TerminalNavigationCoordinator(
      hub: hub,
      isForeground: () async => true,
      gracePeriod: const Duration(milliseconds: 10),
      navigate: (request) async {
        requests.add(request);
        return true;
      },
    );
    coordinator.start();
    final identity = controller.taskStarted(
      taskId: 'a',
      source: TaskSource.local,
      lastAction: 'A',
      origin: TaskEntrypoint.chat,
      conversationId: 'conv-a',
      messageId: 'msg-a',
    )!;
    controller.finish(identity, resultExcerpt: '完成');
    await Future<void>.delayed(const Duration(milliseconds: 40));
    expect(requests, hasLength(1));
    expect(requests.single.source, 'auto');
    expect(requests.single.handoff?.conversationId, 'conv-a');
    expect(hub.handoffs.current, isNull);
    await coordinator.dispose();
  });

  test('expansion defers auto-return and collapse resumes it', () async {
    final requests = <OpenStatusRequest>[];
    final coordinator = TerminalNavigationCoordinator(
      hub: hub,
      isForeground: () async => true,
      gracePeriod: const Duration(milliseconds: 40),
      navigate: (request) async {
        requests.add(request);
        return true;
      },
    );
    coordinator.start();
    final identity = controller.taskStarted(
      taskId: 'a',
      source: TaskSource.local,
      lastAction: 'A',
    )!;
    hub.deferAutoReturn(identity);
    controller.finish(identity, resultExcerpt: '完成');
    await Future<void>.delayed(const Duration(milliseconds: 90));
    expect(requests, isEmpty);
    expect(hub.handoffs.current?.taskId, 'a');

    hub.resumeAutoReturn(identity);
    await Future<void>.delayed(const Duration(milliseconds: 90));
    expect(requests, hasLength(1));
    await coordinator.dispose();
  });

  test('background done waits for explicit tap', () async {
    var foreground = false;
    final requests = <OpenStatusRequest>[];
    final coordinator = TerminalNavigationCoordinator(
      hub: hub,
      isForeground: () async => foreground,
      navigate: (request) async {
        requests.add(request);
        return true;
      },
    );
    coordinator.start();
    final identity = controller.taskStarted(
      taskId: 'a',
      source: TaskSource.local,
      lastAction: 'A',
    )!;
    controller.finish(identity, resultExcerpt: '完成');
    await _pump();
    expect(requests, isEmpty);
    expect(hub.handoffs.current?.taskId, 'a');

    foreground = true;
    await _pump();
    expect(requests, isEmpty, reason: 'resume 不代替用户点击');
    final handoff = hub.handoffs.consume(taskId: 'a');
    expect(handoff, isNotNull);
    await coordinator.dispose();
  });

  test('cancelled and unknown never create auto-return handoffs', () async {
    final coordinator = TerminalNavigationCoordinator(
      hub: hub,
      isForeground: () async => true,
      navigate: (_) async => true,
    );
    coordinator.start();
    final first = controller.taskStarted(
      taskId: 'cancel',
      source: TaskSource.local,
      lastAction: 'cancel',
    )!;
    controller.finish(first, terminalPhase: TaskPhase.cancelled);
    final second = controller.taskStarted(
      taskId: 'unknown',
      source: TaskSource.local,
      lastAction: 'unknown',
    )!;
    controller.finish(second, terminalPhase: TaskPhase.unknown);
    await _pump();
    expect(hub.handoffs.current, isNull);
    await coordinator.dispose();
  });

  test(
    'newer terminal supersedes older pending handoff without identity mixing',
    () async {
      var foreground = false;
      final coordinator = TerminalNavigationCoordinator(
        hub: hub,
        isForeground: () async => foreground,
        navigate: (_) async => true,
      );
      coordinator.start();
      final a = controller.taskStarted(
        taskId: 'a',
        source: TaskSource.local,
        lastAction: 'A',
      )!;
      controller.finish(a, resultExcerpt: 'A');
      final b = controller.taskStarted(
        taskId: 'b',
        source: TaskSource.local,
        lastAction: 'B',
        conversationId: 'conv-b',
      )!;
      controller.finish(b, resultExcerpt: 'B');
      await _pump();
      expect(hub.handoffs.current?.taskId, 'b');
      expect(hub.handoffs.current?.conversationId, 'conv-b');
      expect(hub.handoffs.current?.resultExcerpt, 'B');
      await coordinator.dispose();
    },
  );
}
