import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/agent/agent_step_budget.dart';
import 'package:khy_os_client/core/floating/chat_overlay_status.dart';
import 'package:khy_os_client/core/floating/floating_status_controller.dart';
import 'package:khy_os_client/core/floating/task_state.dart';

void main() {
  late Directory tmp;
  late TaskStateStore store;
  late FloatingStatusController controller;

  setUp(() async {
    tmp = await Directory.systemTemp.createTemp('chat-overlay-test');
    store = TaskStateStore(File('${tmp.path}/floating/task_state.json'));
    controller = FloatingStatusController(store: store);
  });

  tearDown(() async {
    await controller.dispose();
    if (tmp.existsSync()) tmp.deleteSync(recursive: true);
  });

  test('projects chat lifecycle with one stable task id', () async {
    final seen = <TaskPhase>[];
    final sub = controller.stream.listen(
      (snapshot) => seen.add(snapshot.phase),
    );
    final status = ChatOverlayStatus(
      controller: controller,
      taskId: 'chat-1',
      origin: TaskEntrypoint.chat,
      conversationId: 'conv-1',
      messageId: 'msg-1',
      totalSteps: 37,
      terminalHold: Duration.zero,
    );

    status.start('给文件传输助手发消息');
    final taskId = controller.current.taskId;
    expect(taskId, 'chat-1');
    expect(controller.current.runId, isNotEmpty);
    expect(controller.current.origin, TaskEntrypoint.chat);
    expect(controller.current.conversationId, 'conv-1');
    expect(controller.current.messageId, 'msg-1');
    expect(controller.current.totalSteps, 37);

    status.modelRequest(stepNo: 1, hint: '分析微信界面');
    status.toolStarted(
      stepNo: 1,
      toolName: 'vision_locate',
      args: {'target': '搜索框'},
    );
    status.toolFinished(
      stepNo: 1,
      toolName: 'vision_locate',
      success: true,
      output: '已找到',
    );
    status.finish(resultExcerpt: '完成');
    await Future<void>.delayed(Duration.zero);

    expect(controller.current.taskId, taskId);
    expect(
      seen,
      containsAllInOrder([
        TaskPhase.thinking,
        TaskPhase.acting,
        TaskPhase.reflecting,
        TaskPhase.done,
        TaskPhase.idle,
      ]),
    );
    await sub.cancel();
  });

  test('tool progress projects the active vision stage into the capsule', () {
    final status = ChatOverlayStatus(
      controller: controller,
      taskId: 'chat-vision-progress',
      terminalHold: Duration.zero,
    );
    status.start('识别屏幕');
    expect(controller.current.totalSteps, AgentRunHealth.dynamicTotalSteps);
    status.toolStarted(stepNo: 2, toolName: 'vision_locate');
    status.toolProgress('正在识别屏幕内容（vision-model）…');

    expect(controller.current.phase, TaskPhase.acting);
    expect(controller.current.lastAction, contains('第 2 步'));
    expect(controller.current.lastAction, contains('正在识别屏幕内容'));
  });

  test('start and finish are idempotent and terminal ignores later events', () {
    final status = ChatOverlayStatus(
      controller: controller,
      taskId: 'chat-2',
      terminalHold: Duration.zero,
    );
    status.start('任务');
    final startedAt = controller.current.startedAtMs;
    status.start('重复任务');
    expect(controller.current.startedAtMs, startedAt);

    status.finish(resultExcerpt: '完成');
    final updatedAt = controller.current.updatedAtMs;
    status.finish(errorMessage: '迟到的错误');
    status.modelRequest(stepNo: 2);
    status.toolStarted(stepNo: 2, toolName: 'ignored');
    expect(controller.current.updatedAtMs, updatedAt);
    expect(controller.current.errorMessage, isEmpty);
  });

  test('projects a display-only local approval without inbox buttons', () {
    final status = ChatOverlayStatus(
      controller: controller,
      taskId: 'chat-approval',
      terminalHold: Duration.zero,
    );
    status.start('给文件传输助手发消息');
    status.approvalWaiting(
      toolName: 'wechat_send_file_transfer',
      target: '文件传输助手',
    );
    expect(controller.current.phase, TaskPhase.awaitingApproval);
    expect(controller.current.pendingApproval, isNull);

    status.approvalResolved();
    expect(controller.current.phase, TaskPhase.acting);
    expect(controller.current.pendingApproval, isNull);

    const body = 'private-body';
    status.toolStarted(
      stepNo: 1,
      toolName: 'wechat_send_file_transfer',
      args: {'message': body},
    );
    expect(controller.current.lastAction, contains('文件传输助手'));
    expect(controller.current.lastAction, isNot(contains(body)));
  });

  test('default completion stays terminal instead of collapsing to idle', () {
    final status = ChatOverlayStatus(
      controller: controller,
      taskId: 'chat-sticky',
    );
    status.start('任务');
    status.finish(resultExcerpt: '完成');
    expect(controller.current.phase, TaskPhase.done);
    expect(controller.current.terminalEventId, isNotEmpty);
  });

  test('remote session remap updates the terminal destination', () {
    final status = ChatOverlayStatus(
      controller: controller,
      taskId: 'chat-remote',
      origin: TaskEntrypoint.remote,
      conversationId: 'local-id',
      messageId: 'msg-1',
    );
    status.start('任务');
    status.remapConversation('canonical-id');
    status.finish(resultExcerpt: '完成');
    expect(controller.current.conversationId, 'canonical-id');
  });

  test('error completion records the failure reason', () {
    final status = ChatOverlayStatus(
      controller: controller,
      taskId: 'chat-3',
      terminalHold: Duration.zero,
    );
    status.start('任务');
    status.finish(errorMessage: '视觉模型请求失败');
    expect(store.read()?.errorMessage, '视觉模型请求失败');
    expect(store.read()?.lastResultExcerpt, isEmpty);
  });
}
