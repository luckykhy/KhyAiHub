/// Provider-neutral completion evidence for one user turn.
///
/// A model saying "I'll do it" is not a completed action. This guard keeps
/// transport completion separate from business completion and permits at most
/// one safe kickoff when no mutating work has been observed.
enum TaskCompletionVerdict { done, incomplete, unknown, failed }

class TaskCompletionEvidence {
  const TaskCompletionEvidence({
    this.resolvedToolCalls = 0,
    this.successfulToolCalls = 0,
    this.verifiedArtifacts = 0,
    this.unresolvedToolCalls = 0,
    this.ambiguousEffect = false,
    this.transportUnknown = false,
    this.explicitFailure = false,
    this.kickoffUsed = false,
  });

  final int resolvedToolCalls;
  final int successfulToolCalls;
  final int verifiedArtifacts;
  final int unresolvedToolCalls;
  final bool ambiguousEffect;
  final bool transportUnknown;
  final bool explicitFailure;
  final bool kickoffUsed;
}

class TaskCompletionDecision {
  const TaskCompletionDecision({
    required this.verdict,
    required this.shouldKickoff,
    required this.reason,
  });

  final TaskCompletionVerdict verdict;
  final bool shouldKickoff;
  final String reason;
}

final RegExp _fileNoun = RegExp(
  r'文件|网页|html|游戏|项目|代码|脚本|页面|应用|app|报告|文档|表格|ppt|excel|word|pdf',
  caseSensitive: false,
);
final RegExp _creationVerb = RegExp(r'做|创建|生成|写|开发|实现|制作|构建|修改|修复|保存|下载');
final RegExp _deviceActionVerb = RegExp(
  r'打开|运行|执行|发送|安装|清理|整理|查询|搜索|检查|分析|修改|修复',
);
final RegExp _creativeText = RegExp(r'诗|故事|文章|文案|解释|说明|建议|计划|算法|数学|计算');

final RegExp _perfectiveDelivery = RegExp(
  r'已经?(完成|创建|修改|生成|实现|修复|整理|部署|运行|验证|启动|打开|执行|发送|安装|下载|配置|跑通|构建|编译)|(验证|测试|编译|构建|运行|启动|部署|检查|安装)(通过|成功|完毕|完成|无误)|通过了|成功了|跑通了|done|passed|succeeded|built successfully|completed successfully',
  caseSensitive: false,
);
final RegExp _conclusion = RegExp(
  r'完成|成功|已创建|已修改|已生成|已实现|已修复|已整理|已部署|已运行|已验证|已启动|已打开|已执行|已发送|已安装|已下载|已配置|结论|总结|结果|综上|done|completed|finished|created|implemented|fixed|launched|opened|started|verified|summary|result',
  caseSensitive: false,
);
final RegExp _bareAck = RegExp(
  r'^(好的?|行|嗯+|哦+|噢+|额+|呃+|ok(ay)?|sure|alright|got\s*it|收到|明白了?|知道了|了解|没问题|可以的?|当然)[，,。.!！?？~、…\s]*$',
  caseSensitive: false,
);
final RegExp _progressLead = RegExp(
  r'^(让我|我来|我先|我现在|我会|稍等|请稍候|正在|接下来|现在|首先|那么我|好的[，,]?\s*(我|让我))',
);
final RegExp _progressTail = RegExp(
  r'(看一?看|查看|检查|读取|分析|了解|确认|搜索|查询|尝试|处理)([一下]*)?[。.…]*$',
);
final RegExp _planStep = RegExp(r'(^|\n)\s*\d+[.)、]\s*\S');
final RegExp _planSequence = RegExp(r'(首先|第一步|然后|接着|随后|之后|再然后|最后|最终|下一步)');
final RegExp _planFuture = RegExp(
  r'(计划|打算|准备|将要?|我会|我要|接下来|下一步|拟|即将|我来(帮|把|给|做|写|建|跑|运行)|下面是|下面.{0,4}(开始|进行|执行))',
);
final RegExp _progressIntent = RegExp(
  r'(让我|我来|我先|我现在|我去|我这就|我马上|我可以先|我打算|我准备|我把|接下来我?|那我|那就|现在我?来?|继续)',
);
final RegExp _progressVerb = RegExp(
  r'(检查|排查|查看|看一?看|看一?下|看一眼|读取|读|分析|识别|了解|确认|搜索|查询|尝试|处理|定位|梳理|整理|清理|运行|执行|打开|扫描|浏览)',
);
final RegExp _progressTransition = RegExp(
  r'(继续|接下来|往下|回到正题|回来|再回|补齐|稍后|随后|马上就?|这就)',
);

bool isFileDeliverableTask(String userText) {
  if (_fileNoun.hasMatch(userText)) return true;
  return _creationVerb.hasMatch(userText) &&
      RegExp(r'文件|保存|下载|生成|创建').hasMatch(userText);
}

bool isActionTask(String userText) {
  if (isFileDeliverableTask(userText)) return true;
  if (_creativeText.hasMatch(userText) && !_fileNoun.hasMatch(userText)) {
    return false;
  }
  return _creationVerb.hasMatch(userText) ||
      _deviceActionVerb.hasMatch(userText);
}

bool looksLikeProgressOnly(String text) {
  final value = text.trim();
  if (value.isEmpty) return true;
  if (_looksLikeUnexecutedPlan(value)) return true;
  if (_conclusion.hasMatch(value)) return false;
  if (_bareAck.hasMatch(value)) return true;
  final firstLine = value
      .split('\n')
      .map((line) => line.trim())
      .firstWhere((line) => line.isNotEmpty, orElse: () => '');
  if (_progressLead.hasMatch(firstLine) || _progressTail.hasMatch(firstLine)) {
    return true;
  }
  if (value.length <= 80 &&
      _progressTransition.hasMatch(value) &&
      _progressVerb.hasMatch(value)) {
    return true;
  }
  final clauses = value
      .split(RegExp(r'[。．.!?！？;；\n]+'))
      .map((clause) => clause.trim())
      .where((clause) => clause.isNotEmpty);
  if (clauses.isEmpty) return false;
  final last = clauses.last;
  return _progressIntent.hasMatch(last) && _progressVerb.hasMatch(last);
}

bool _looksLikeUnexecutedPlan(String text) {
  if (_perfectiveDelivery.hasMatch(text)) return false;
  final steps = _planStep.allMatches(text).length;
  final sequences = _planSequence.allMatches(text).length;
  final enumerated = steps >= 2 || sequences >= 2;
  return enumerated && _planFuture.hasMatch(text);
}

TaskCompletionDecision decideTaskCompletion({
  required String userText,
  required String reply,
  required TaskCompletionEvidence evidence,
}) {
  if (evidence.transportUnknown ||
      evidence.unresolvedToolCalls > 0 ||
      evidence.ambiguousEffect) {
    return const TaskCompletionDecision(
      verdict: TaskCompletionVerdict.unknown,
      shouldKickoff: false,
      reason: 'execution outcome is not fully resolved',
    );
  }
  if (evidence.explicitFailure) {
    return const TaskCompletionDecision(
      verdict: TaskCompletionVerdict.failed,
      shouldKickoff: false,
      reason: 'explicit execution failure',
    );
  }

  final action = isActionTask(userText);
  if (!action) {
    return TaskCompletionDecision(
      verdict: reply.trim().isEmpty
          ? TaskCompletionVerdict.incomplete
          : TaskCompletionVerdict.done,
      shouldKickoff: false,
      reason: 'non-action turn',
    );
  }

  final fileTask = isFileDeliverableTask(userText);
  if (fileTask && evidence.verifiedArtifacts > 0) {
    return const TaskCompletionDecision(
      verdict: TaskCompletionVerdict.done,
      shouldKickoff: false,
      reason: 'verified file artifact present',
    );
  }
  if (!fileTask && evidence.successfulToolCalls > 0) {
    return const TaskCompletionDecision(
      verdict: TaskCompletionVerdict.done,
      shouldKickoff: false,
      reason: 'successful action evidence present',
    );
  }

  final noMutatingEvidence =
      evidence.resolvedToolCalls == 0 &&
      evidence.successfulToolCalls == 0 &&
      evidence.verifiedArtifacts == 0;
  if (!evidence.kickoffUsed &&
      noMutatingEvidence &&
      (looksLikeProgressOnly(reply) ||
          fileTask ||
          evidence.successfulToolCalls == 0)) {
    return TaskCompletionDecision(
      verdict: TaskCompletionVerdict.incomplete,
      shouldKickoff: true,
      reason: fileTask
          ? 'file task has no verified artifact'
          : 'action task has no execution evidence',
    );
  }

  return TaskCompletionDecision(
    verdict: TaskCompletionVerdict.incomplete,
    shouldKickoff: false,
    reason: fileTask
        ? 'required file artifact is missing or unverified'
        : 'required action evidence is missing',
  );
}
