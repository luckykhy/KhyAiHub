import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/agent/task_completion_guard.dart';

void main() {
  test('贪吃蛇计划零工具触发一次回核', () {
    final decision = decideTaskCompletion(
      userText: '帮我做一个贪吃蛇小游戏。',
      reply: '我来做一个能在手机上直接玩的贪吃蛇，做成一个网页文件交给你。',
      evidence: const TaskCompletionEvidence(),
    );
    expect(decision.shouldKickoff, isTrue);
    expect(decision.verdict, TaskCompletionVerdict.incomplete);
  });

  test('回核后仍无工件不得完成', () {
    final decision = decideTaskCompletion(
      userText: '帮我做一个贪吃蛇小游戏。',
      reply: '我来做一个贪吃蛇网页文件。',
      evidence: const TaskCompletionEvidence(kickoffUsed: true),
    );
    expect(decision.shouldKickoff, isFalse);
    expect(decision.verdict, TaskCompletionVerdict.incomplete);
  });

  test('verified artifact 才允许文件任务完成', () {
    final decision = decideTaskCompletion(
      userText: '帮我做一个贪吃蛇小游戏。',
      reply: '已完成贪吃蛇网页。',
      evidence: const TaskCompletionEvidence(
        resolvedToolCalls: 1,
        successfulToolCalls: 1,
        verifiedArtifacts: 1,
      ),
    );
    expect(decision.verdict, TaskCompletionVerdict.done);
  });

  test('已知写成功但工件缺失禁止盲目重写', () {
    final decision = decideTaskCompletion(
      userText: '帮我做一个贪吃蛇小游戏。',
      reply: '已写完，但工件暂时拿不到。',
      evidence: const TaskCompletionEvidence(
        resolvedToolCalls: 1,
        successfulToolCalls: 1,
      ),
    );
    expect(decision.shouldKickoff, isFalse);
    expect(decision.verdict, TaskCompletionVerdict.incomplete);
  });

  test('纯聊天不要求工具', () {
    final decision = decideTaskCompletion(
      userText: '你好',
      reply: '你好，需要我做什么？',
      evidence: const TaskCompletionEvidence(),
    );
    expect(decision.verdict, TaskCompletionVerdict.done);
  });

  test('创作文本不被误判为文件动作', () {
    final decision = decideTaskCompletion(
      userText: '写一首关于秋天的诗',
      reply: '秋风起，落叶黄。',
      evidence: const TaskCompletionEvidence(),
    );
    expect(decision.verdict, TaskCompletionVerdict.done);
  });

  test('unresolved 工具必须 unknown', () {
    final decision = decideTaskCompletion(
      userText: '帮我做一个贪吃蛇小游戏。',
      reply: '已完成。',
      evidence: const TaskCompletionEvidence(unresolvedToolCalls: 1),
    );
    expect(decision.verdict, TaskCompletionVerdict.unknown);
  });
}
