// 状态副屏：当前任务的实时视图（直接推流，不落文件轮询）。
//
// 数据源是 TaskStateFeed，注入而非内部构造：测试给 fake，App 里用
// FloatingTaskHub 的 DirectTaskFeed。提交/停止/批准走 FloatingTaskHub 的
// 同一条本地任务管线——与悬浮窗信箱、微信任务共用同一把锁。

import 'dart:async';
import 'dart:io';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../../core/floating/floating_status_controller.dart';
import '../../core/floating/floating_task_hub.dart';
import '../../core/floating/task_state.dart';
import '../../core/services/device_control.dart';
import '../../core/tasks/task_recording.dart';
import '../../core/tasks/task_recording_store.dart';
import '../theme/app_colors.dart';
import '../theme/design_tokens.dart';
import '../widgets/app_components.dart';
import '../widgets/aurora.dart';
import '../widgets/task_report_sheet.dart';
import 'task_replay_screen.dart';
import 'ui_task_schedule_screen.dart';

/// phase 的中文标签。thinking 特意写成「在想下一步」——这是需求原话，
/// 也是状态区该说的话。
String taskPhaseLabel(TaskPhase phase) => switch (phase) {
  TaskPhase.idle => '空闲',
  TaskPhase.thinking => '在想下一步',
  TaskPhase.acting => '执行中',
  TaskPhase.reflecting => '核对结果',
  TaskPhase.awaitingApproval => '等你批准',
  TaskPhase.done => '已完成',
  TaskPhase.error => '出错',
  TaskPhase.cancelled => '已取消',
  TaskPhase.unknown => '状态未知',
};

String taskResultText(TaskSnapshot snapshot) {
  if (snapshot.phase == TaskPhase.unknown) {
    return snapshot.errorMessage.isEmpty ? '任务状态未知。' : snapshot.errorMessage;
  }
  if (snapshot.phase == TaskPhase.cancelled) {
    return snapshot.errorMessage.isEmpty ? '任务已取消。' : snapshot.errorMessage;
  }
  if (snapshot.phase == TaskPhase.error) {
    return snapshot.errorMessage.isEmpty
        ? '任务失败，但没有提供失败原因。'
        : snapshot.errorMessage;
  }
  return snapshot.lastResultExcerpt.isEmpty
      ? '任务已完成。'
      : snapshot.lastResultExcerpt;
}

bool _isTerminal(TaskSnapshot snapshot) => snapshot.isTerminal;

bool _isActive(TaskSnapshot snapshot) =>
    !snapshot.isIdle && !_isTerminal(snapshot);

String _sourceLabel(TaskSource source) =>
    source == TaskSource.local ? '本机' : source.label;

StatusPillTone _phaseTone(TaskPhase phase) => switch (phase) {
  TaskPhase.idle => StatusPillTone.neutral,
  TaskPhase.thinking ||
  TaskPhase.acting ||
  TaskPhase.reflecting => StatusPillTone.primary,
  TaskPhase.awaitingApproval => StatusPillTone.warning,
  TaskPhase.done => StatusPillTone.success,
  TaskPhase.error => StatusPillTone.error,
  TaskPhase.cancelled => StatusPillTone.neutral,
  TaskPhase.unknown => StatusPillTone.warning,
};

class TaskStatusScreen extends StatefulWidget {
  const TaskStatusScreen({
    super.key,
    this.feed,
    this.initialSnapshot,
    this.taskId,
    this.runId,
    this.onSubmit,
    this.onStop,
    this.onApproval,
    this.onReturn,
    this.onNewTask,
    this.recordingStore,
  });

  /// 注入的数据流；缺省取 FloatingTaskHub 的直推流（未启动时为 null，
  /// 页面摆诚实空态，输入仍可用——submitLocal 会把状态层拉起来）。
  final TaskStateFeed? feed;

  /// Frozen terminal view used by the one-shot return handoff. When present,
  /// later feed snapshots from another task are ignored.
  final TaskSnapshot? initialSnapshot;
  final String? taskId;
  final String? runId;

  /// 测试注入点：三个动作的默认实现都走 FloatingTaskHub。
  final Future<String> Function(String text)? onSubmit;
  final Future<bool> Function()? onStop;
  final Future<bool> Function(String id, bool allow)? onApproval;
  final Future<bool> Function()? onReturn;
  final Future<void> Function()? onNewTask;

  /// Injectable for tests; the app uses the default documents-directory store.
  final TaskRecordingStore? recordingStore;

  @override
  State<TaskStatusScreen> createState() => _TaskStatusScreenState();
}

class _TaskStatusScreenState extends State<TaskStatusScreen> {
  StreamSubscription<TaskSnapshot>? _sub;
  TaskSnapshot? _latest;
  bool _busy = false;
  bool _frozen = false;
  String? _pendingApprovalId;
  final _input = TextEditingController();
  String? _notice;
  String? _streamError;

  @override
  void initState() {
    super.initState();
    final initial = widget.initialSnapshot;
    _frozen = initial?.isTerminal == true;
    if (_frozen) {
      _latest = initial;
      return;
    }
    final feed = widget.feed ?? FloatingTaskHub.instance.feed;
    if (widget.feed == null) {
      // 测试注入 feed 时不碰真 hub；App 路径确保状态层活着（开关关也允许
      // 副屏提交任务——开关只管悬浮胶囊画不画）。
      unawaited(FloatingTaskHub.instance.ensureStarted());
    }
    if (feed != null) {
      _sub = feed.stream.listen(
        (s) {
          if (!mounted || _frozen) return;
          if (widget.taskId != null && s.taskId != widget.taskId) return;
          if (widget.runId != null && s.runId != widget.runId) return;
          setState(() {
            _latest = s;
            _streamError = null;
          });
        },
        onError: (Object error) {
          if (!mounted) return;
          setState(() => _streamError = '任务状态流异常：$error');
        },
      );
      // 静态入口点开时先拿一份当前快照，不等下一次变化。
      final c = FloatingTaskHub.instance.controller;
      if (c != null &&
          mounted &&
          (widget.taskId == null || c.current.taskId == widget.taskId) &&
          (widget.runId == null || c.current.runId == widget.runId)) {
        setState(() => _latest = c.current);
      }
    }
  }

  @override
  void dispose() {
    _sub?.cancel();
    _input.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    if (_frozen) return;
    final text = _input.text.trim();
    if (text.isEmpty || _busy) return;
    setState(() {
      _busy = true;
      _notice = null;
    });
    try {
      final refusal =
          await (widget.onSubmit ?? FloatingTaskHub.instance.submitLocal)(text);
      if (!mounted) return;
      setState(() {
        if (refusal.isEmpty) {
          _input.clear();
        } else {
          _notice = refusal;
        }
      });
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _stop() async {
    if (_frozen ||
        _busy ||
        !_isActive(_latest ?? const TaskSnapshot(phase: TaskPhase.idle))) {
      return;
    }
    setState(() {
      _busy = true;
      _notice = null;
    });
    try {
      final stopped =
          await (widget.onStop ?? FloatingTaskHub.instance.stopCurrent)();
      if (!mounted) return;
      setState(() {
        _notice = stopped ? '已放弃等待：AgentLoop 不支持中断，后台步骤可能仍在跑' : '当前没有正在执行的任务';
      });
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _approve(String id, bool allow) async {
    if (_frozen) return;
    // 同一审批只允许一个在途决定；等待响应时两个按钮都保持挂载但禁用。
    if (_pendingApprovalId != null) return;
    setState(() => _pendingApprovalId = id);
    try {
      final ok =
          await (widget.onApproval ?? FloatingTaskHub.instance.resolveApproval)(
            id,
            allow,
          );
      if (!mounted) return;
      if (!ok) setState(() => _notice = '这个审批已经不在了（可能刚超时自动拒绝）');
    } finally {
      if (mounted) setState(() => _pendingApprovalId = null);
    }
  }

  Future<void> _copyResult() async {
    final snapshot = _latest;
    if (snapshot == null) return;
    await Clipboard.setData(ClipboardData(text: taskResultText(snapshot)));
    if (!mounted) return;
    setState(() => _notice = '已复制结果/原因');
  }

  Future<void> _shareResult() async {
    final snapshot = _latest;
    if (snapshot == null) return;
    final ok = await DeviceControl.shareTaskStatus(taskResultText(snapshot));
    if (!mounted) return;
    setState(() => _notice = ok ? null : '分享未能启动，请重试');
  }

  Future<void> _returnToTask() async {
    final callback = widget.onReturn;
    if (callback != null) {
      await callback();
      return;
    }
    if (!mounted) return;
    Navigator.pop(context);
  }

  Future<void> _newTask() async {
    final callback = widget.onNewTask;
    if (callback != null) {
      await callback();
      return;
    }
    if (!mounted) return;
    Navigator.pop(context);
  }

  @override
  Widget build(BuildContext context) {
    final s = _latest;
    final active = s != null && _isActive(s);
    return Scaffold(
      appBar: AppBar(
        title: const Text('任务副屏'),
        actions: [
          IconButton(
            tooltip: '定时任务',
            onPressed: () {
              Navigator.of(context).push(
                MaterialPageRoute<void>(
                  builder: (_) => const UiTaskScheduleScreen(),
                ),
              );
            },
            icon: const Icon(Icons.schedule),
          ),
        ],
      ),
      body: Column(
        children: [
          Expanded(
            child: ListView(
              padding: const EdgeInsets.all(AppSpacing.page),
              children: [
                if (s == null)
                  _NoSnapshotView(
                    loading: widget.feed != null && _streamError == null,
                    streamError: _streamError,
                  )
                else ...[
                  _OverviewCard(snapshot: s),
                  if (s.pendingApproval != null) ...[
                    const SizedBox(height: AppSpacing.cardGap),
                    _ApprovalCard(
                      approval: s.pendingApproval!,
                      busy: _pendingApprovalId != null,
                      onDecision: _approve,
                    ),
                  ],
                  if (s.phase == TaskPhase.awaitingApproval &&
                      s.pendingApproval == null &&
                      s.taskId.isNotEmpty) ...[
                    const SizedBox(height: AppSpacing.cardGap),
                    _ResumeCard(
                      taskId: s.taskId,
                      store: widget.recordingStore,
                    ),
                  ],
                  if (_notice != null || _streamError != null) ...[
                    const SizedBox(height: AppSpacing.cardGap),
                    InlineNotice(
                      message: _streamError ?? _notice!,
                      tone: NoticeTone.error,
                    ),
                  ],
                  if (active) ...[
                    const SizedBox(height: AppSpacing.cardGap),
                    _RunningCard(snapshot: s),
                  ],
                  if (s.phase == TaskPhase.idle &&
                      s.lastResultExcerpt.isEmpty &&
                      s.errorMessage.isEmpty) ...[
                    const SizedBox(height: AppSpacing.cardGap),
                    const _IdleView(),
                  ],
                  if (_isTerminal(s) ||
                      s.lastResultExcerpt.isNotEmpty ||
                      s.errorMessage.isNotEmpty) ...[
                    const SizedBox(height: AppSpacing.cardGap),
                    _ResultCard(
                      snapshot: s,
                      onCopy: _isTerminal(s) ? _copyResult : null,
                      onShare: _isTerminal(s) ? _shareResult : null,
                      onReturn: _isTerminal(s) ? _returnToTask : null,
                      onNewTask: _isTerminal(s) ? _newTask : null,
                    ),
                    if (_isTerminal(s) && s.taskId.isNotEmpty) ...[
                      const SizedBox(height: AppSpacing.cardGap),
                      _TaskHistoryCard(
                        taskId: s.taskId,
                        store: widget.recordingStore,
                      ),
                    ],
                  ],
                  if (s.steps.isNotEmpty ||
                      (!_isTerminal(s) && s.lastScreenshotPath.isNotEmpty)) ...[
                    const SizedBox(height: AppSpacing.cardGap),
                    _DetailsCard(
                      snapshot: s,
                      showScreenshot:
                          !_isTerminal(s) && s.lastScreenshotPath.isNotEmpty,
                    ),
                  ],
                ],
                if (s == null && _notice != null) ...[
                  const SizedBox(height: AppSpacing.cardGap),
                  InlineNotice(message: _notice!, tone: NoticeTone.warning),
                ],
              ],
            ),
          ),
          SafeArea(
            top: false,
            child: _Composer(
              controller: _input,
              busy: _busy,
              enabled: !_frozen,
              active: active,
              onSubmit: _submit,
              onStop: _stop,
            ),
          ),
        ],
      ),
    );
  }
}

class _TaskHistoryCard extends StatefulWidget {
  const _TaskHistoryCard({required this.taskId, this.store});

  final String taskId;
  final TaskRecordingStore? store;

  @override
  State<_TaskHistoryCard> createState() => _TaskHistoryCardState();
}

class _TaskHistoryCardState extends State<_TaskHistoryCard> {
  late final TaskRecordingStore _store =
      widget.store ?? TaskRecordingStore();
  TaskRecording? _recording;
  bool _loaded = false;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final recording = await _store.load(widget.taskId);
    if (!mounted) return;
    setState(() {
      _recording = recording;
      _loaded = true;
    });
  }

  @override
  Widget build(BuildContext context) {
    final recording = _recording;
    // No recording is an honest empty state, not a broken button: this card
    // only appears when there is a history to open.
    if (!_loaded || recording == null) return const SizedBox.shrink();
    final palette = AppPalette.of(context);
    return AppCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            '任务记录',
            style: AppText.cardTitle.copyWith(color: palette.textPrimary),
          ),
          const SizedBox(height: AppSpacing.micro),
          Text(
            '${recording.steps.length} 步 · 截图 ${recording.steps.where((s) => s.screenshotPath != null).length} 张 · 仅保存在本机',
            style: AppText.secondary.copyWith(color: palette.textSecondary),
          ),
          const SizedBox(height: AppSpacing.dense),
          Row(
            children: [
              Expanded(
                child: OutlinedButton.icon(
                  onPressed: () => showTaskReportSheet(
                    context,
                    recording: recording,
                    store: _store,
                  ),
                  icon: const Icon(Icons.description_outlined, size: 18),
                  label: const Text('任务报告'),
                ),
              ),
              const SizedBox(width: AppSpacing.dense),
              Expanded(
                child: FilledButton.icon(
                  onPressed: () {
                    Navigator.of(context).push(
                      MaterialPageRoute<void>(
                        builder: (_) => TaskReplayScreen(
                          recording: recording,
                          store: _store,
                        ),
                      ),
                    );
                  },
                  icon: const Icon(Icons.history, size: 18),
                  label: const Text('过程回放'),
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

class _ResumeCard extends StatefulWidget {
  const _ResumeCard({required this.taskId, this.store});

  final String taskId;
  final TaskRecordingStore? store;

  @override
  State<_ResumeCard> createState() => _ResumeCardState();
}

class _ResumeCardState extends State<_ResumeCard> {
  late final TaskRecordingStore _store =
      widget.store ?? TaskRecordingStore();
  TaskRecording? _recording;
  bool _loaded = false;
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final recording = await _store.load(widget.taskId);
    if (!mounted) return;
    setState(() {
      _recording = recording;
      _loaded = true;
    });
  }

  Future<void> _resume() async {
    final recording = _recording;
    if (recording == null || recording.goal.trim().isEmpty) return;
    setState(() => _busy = true);
    final outcome = await FloatingTaskHub.instance.resumeUiTask(recording.goal);
    if (!mounted) return;
    setState(() => _busy = false);
    final message = switch (outcome) {
      'unavailable' => '请回到聊天页再继续',
      'missed' => '任务运行环境未就绪，请回到聊天页重试',
      'busy' => '已有任务正在执行，请稍后再试',
      'failed' => '继续失败，请回到聊天页重试',
      _ => '已继续（新任务）',
    };
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(message)));
  }

  @override
  Widget build(BuildContext context) {
    final recording = _recording;
    if (!_loaded || recording == null || recording.verdict != 'needsUser') {
      return const SizedBox.shrink();
    }
    final palette = AppPalette.of(context);
    return AppCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            '任务需要你处理',
            style: AppText.cardTitle.copyWith(color: palette.warning),
          ),
          const SizedBox(height: AppSpacing.micro),
          Text(
            recording.userAction.isEmpty
                ? '请在目标应用里完成登录/验证码/授权等步骤，然后点继续。'
                : recording.userAction,
            style: AppText.body.copyWith(color: palette.textPrimary),
          ),
          const SizedBox(height: AppSpacing.micro),
          Text(
            '继续会重新观察当前屏幕并开一个新任务，不会重放暂停前的动作。',
            style: AppText.secondary.copyWith(color: palette.textSecondary),
          ),
          const SizedBox(height: AppSpacing.dense),
          Row(
            children: [
              Expanded(
                child: OutlinedButton.icon(
                  onPressed: _busy ? null : _resume,
                  icon: const Icon(Icons.play_arrow, size: 18),
                  label: const Text('我已处理，继续'),
                ),
              ),
              const SizedBox(width: AppSpacing.dense),
              Expanded(
                child: TextButton.icon(
                  onPressed: () {
                    Navigator.of(context).push(
                      MaterialPageRoute<void>(
                        builder: (_) => TaskReplayScreen(
                          recording: recording,
                          store: _store,
                        ),
                      ),
                    );
                  },
                  icon: const Icon(Icons.history, size: 18),
                  label: const Text('查看回放'),
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

class _NoSnapshotView extends StatelessWidget {
  const _NoSnapshotView({required this.loading, required this.streamError});

  final bool loading;
  final String? streamError;

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    if (streamError != null) {
      return AppCard(
        color: palette.error.withValues(alpha: 0.06),
        borderColor: palette.error.withValues(alpha: 0.35),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              '状态读取失败',
              style: AppText.cardTitle.copyWith(color: palette.error),
            ),
            const SizedBox(height: AppSpacing.dense),
            Text(
              streamError!,
              style: AppText.body.copyWith(color: palette.textPrimary),
            ),
          ],
        ),
      );
    }
    return AppCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          if (loading) ...[
            SizedBox(
              width: 18,
              height: 18,
              child: CircularProgressIndicator(
                value: MediaQuery.disableAnimationsOf(context) ? 0.25 : null,
                strokeWidth: 2,
                color: palette.primary,
                backgroundColor: palette.stroke,
              ),
            ),
            const SizedBox(height: AppSpacing.dense),
            Text(
              '正在读取任务状态…',
              style: AppText.cardTitle.copyWith(color: palette.textPrimary),
            ),
          ] else ...[
            Icon(Icons.inbox_outlined, color: palette.textSecondary),
            const SizedBox(height: AppSpacing.dense),
            Text(
              '还没有任务数据',
              style: AppText.cardTitle.copyWith(color: palette.textPrimary),
            ),
            const SizedBox(height: AppSpacing.micro),
            Text(
              '在下方输入框提交一条指令，或先在设置里打开任务悬浮胶囊。',
              style: AppText.secondary.copyWith(color: palette.textSecondary),
            ),
          ],
        ],
      ),
    );
  }
}

class _IdleView extends StatelessWidget {
  const _IdleView();

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    return Text(
      '空闲，等待新任务',
      style: AppText.secondary.copyWith(color: palette.textSecondary),
    );
  }
}

/// 紧凑总览：摘要、唯一状态徽标、来源与当前进度。
class _OverviewCard extends StatelessWidget {
  const _OverviewCard({required this.snapshot});

  final TaskSnapshot snapshot;

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    final s = snapshot;
    final progress = _TaskProgress(snapshot: s);
    return AppCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Expanded(
                child: Text(
                  s.summary.isEmpty ? '（还没有动作）' : s.summary,
                  style: AppText.cardTitle.copyWith(color: palette.textPrimary),
                ),
              ),
              const SizedBox(width: AppSpacing.dense),
              Semantics(
                key: const Key('task-phase'),
                container: true,
                label: '任务状态：${taskPhaseLabel(s.phase)}',
                child: StatusPill(
                  label: taskPhaseLabel(s.phase),
                  tone: _phaseTone(s.phase),
                ),
              ),
            ],
          ),
          const SizedBox(height: AppSpacing.dense),
          Text(
            '来源：${_sourceLabel(s.source)}',
            style: AppText.secondary.copyWith(color: palette.textSecondary),
          ),
          if (_isActive(s)) ...[
            const SizedBox(height: AppSpacing.inner),
            progress,
          ],
        ],
      ),
    );
  }
}

/// 运行态：令牌色 spinner + 当前阶段提示。终态不构建这个组件。
class _RunningCard extends StatelessWidget {
  const _RunningCard({required this.snapshot});

  final TaskSnapshot snapshot;

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    final disabled = MediaQuery.disableAnimationsOf(context);
    return AppCard(
      color: palette.surfaceHigh,
      child: Row(
        children: [
          SizedBox(
            width: 20,
            height: 20,
            child: CircularProgressIndicator(
              value: disabled ? 0.25 : null,
              strokeWidth: 2,
              color: palette.primary,
              backgroundColor: palette.stroke,
            ),
          ),
          const SizedBox(width: AppSpacing.cardPadNarrow),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  taskPhaseLabel(snapshot.phase),
                  style: AppText.cardTitle.copyWith(color: palette.textPrimary),
                ),
                if (snapshot.thinkingHint.isNotEmpty) ...[
                  const SizedBox(height: AppSpacing.micro),
                  Text(
                    '在想：${snapshot.thinkingHint}',
                    style: AppText.secondary.copyWith(
                      color: palette.textSecondary,
                    ),
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                  ),
                ],
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _TaskProgress extends StatelessWidget {
  const _TaskProgress({required this.snapshot});

  final TaskSnapshot snapshot;

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    final s = snapshot;
    final determinate = s.totalSteps > 0;
    final value = determinate
        ? math.min(s.stepIndex, s.totalSteps) / s.totalSteps
        : null;
    final label = determinate
        ? '第 ${math.min(s.stepIndex, s.totalSteps)}/${s.totalSteps} 步'
        : '准备中';
    return Semantics(
      key: const Key('task-progress'),
      container: true,
      label: '任务进度：$label',
      liveRegion: true,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            label,
            style: AppText.secondary.copyWith(color: palette.textSecondary),
          ),
          const SizedBox(height: AppSpacing.dense),
          SizedBox(
            height: 4,
            child: ClipRRect(
              borderRadius: BorderRadius.circular(AppRadius.pill),
              child: LinearProgressIndicator(
                value: MediaQuery.disableAnimationsOf(context) && value == null
                    ? 0.25
                    : value,
                minHeight: 4,
                color: palette.primary,
                backgroundColor: palette.surfaceHigh,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

/// 待批卡：批准的是哪个工具、对什么目标，按钮文案里说全。
class _ApprovalCard extends StatelessWidget {
  const _ApprovalCard({
    required this.approval,
    required this.busy,
    required this.onDecision,
  });

  final PendingApprovalInfo approval;
  final bool busy;
  final Future<void> Function(String id, bool allow) onDecision;

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    final target = approval.target.isEmpty ? '' : '，目标：${approval.target}';
    return Semantics(
      key: const Key('task-approval'),
      container: true,
      label: '待审批：${approval.tool}$target',
      liveRegion: true,
      child: AppCard(
        color: palette.warning.withValues(alpha: 0.08),
        borderColor: palette.warning.withValues(alpha: 0.35),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              '等你批准：${approval.tool}$target',
              style: AppText.cardTitle.copyWith(color: palette.textPrimary),
            ),
            const SizedBox(height: AppSpacing.micro),
            Text(
              '120 秒不答复会自动拒绝。',
              style: AppText.secondary.copyWith(color: palette.textSecondary),
            ),
            const SizedBox(height: AppSpacing.dense),
            Wrap(
              spacing: AppSpacing.dense,
              runSpacing: AppSpacing.dense,
              children: [
                ActionCapsule(
                  key: const Key('approval-allow'),
                  label: '批准',
                  icon: Icons.check,
                  tone: ActionCapsuleTone.primary,
                  filled: true,
                  busy: busy,
                  semanticLabel: '允许 ${approval.tool}',
                  onPressed: busy ? null : () => onDecision(approval.id, true),
                ),
                ActionCapsule(
                  key: const Key('approval-deny'),
                  label: '拒绝',
                  icon: Icons.close,
                  tone: ActionCapsuleTone.danger,
                  semanticLabel: '拒绝 ${approval.tool}',
                  onPressed: busy ? null : () => onDecision(approval.id, false),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

/// 截图与最近步骤默认收起；终态截图不再构建。
class _DetailsCard extends StatelessWidget {
  const _DetailsCard({required this.snapshot, required this.showScreenshot});

  final TaskSnapshot snapshot;
  final bool showScreenshot;

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    return Semantics(
      key: const Key('task-details'),
      label: '任务详情',
      button: true,
      child: AppCard(
        padding: EdgeInsets.zero,
        child: Material(
          color: Colors.transparent,
          child: Theme(
            data: Theme.of(context).copyWith(dividerColor: Colors.transparent),
            child: ExpansionTile(
              key: const Key('task-details-disclosure'),
              maintainState: false,
              tilePadding: const EdgeInsets.symmetric(
                horizontal: AppSpacing.cardPad,
                vertical: AppSpacing.micro,
              ),
              childrenPadding: const EdgeInsets.fromLTRB(
                AppSpacing.cardPad,
                0,
                AppSpacing.cardPad,
                AppSpacing.cardPad,
              ),
              iconColor: palette.textSecondary,
              collapsedIconColor: palette.textSecondary,
              title: Text(
                '详情',
                style: AppText.cardTitle.copyWith(color: palette.textPrimary),
              ),
              children: [
                if (showScreenshot) ...[
                  _ScreenshotCard(path: snapshot.lastScreenshotPath),
                  const SizedBox(height: AppSpacing.cardPadNarrow),
                ],
                if (snapshot.steps.isNotEmpty) _StepsCard(snapshot: snapshot),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// 文件缺失或读取失败时摆占位，不把丢失的截图说成仍在运行。
class _ScreenshotCard extends StatelessWidget {
  const _ScreenshotCard({required this.path});

  final String path;

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    return Semantics(
      key: const Key('task-screenshot'),
      container: true,
      label: '任务截图',
      image: true,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            '当前画面',
            style: AppText.cardTitle.copyWith(color: palette.textPrimary),
          ),
          const SizedBox(height: AppSpacing.dense),
          ClipRRect(
            borderRadius: BorderRadius.circular(AppRadius.small),
            child: SizedBox(
              height: 160,
              width: double.infinity,
              child: File(path).existsSync()
                  ? Image.file(
                      File(path),
                      fit: BoxFit.cover,
                      errorBuilder: (_, _, _) => _ScreenshotUnavailable(),
                    )
                  : const _ScreenshotUnavailable(),
            ),
          ),
        ],
      ),
    );
  }
}

class _ScreenshotUnavailable extends StatelessWidget {
  const _ScreenshotUnavailable();

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    return Center(
      child: Text(
        '截图还在路上（或已被清出保留窗口）',
        style: AppText.secondary.copyWith(color: palette.textSecondary),
      ),
    );
  }
}

/// 最近步骤（新在前，来自快照的 8 条摘要）。
class _StepsCard extends StatelessWidget {
  const _StepsCard({required this.snapshot});

  final TaskSnapshot snapshot;

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    final steps = snapshot.steps;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          '最近步骤（新在前，最多 ${FloatingStatusController.maxSteps} 条）',
          style: AppText.cardTitle.copyWith(color: palette.textPrimary),
        ),
        const SizedBox(height: AppSpacing.dense),
        for (var i = 0; i < steps.length; i++)
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 2),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  i == 0 ? '▶' : '·',
                  style: TextStyle(
                    color: i == 0 ? palette.primary : palette.textSecondary,
                  ),
                ),
                const SizedBox(width: AppSpacing.dense),
                Expanded(
                  child: Text(
                    steps[i].text,
                    style: (i == 0 ? AppText.body : AppText.secondary).copyWith(
                      color: i == 0
                          ? palette.textPrimary
                          : palette.textSecondary,
                      fontWeight: i == 0 ? FontWeight.w600 : FontWeight.w400,
                    ),
                  ),
                ),
              ],
            ),
          ),
      ],
    );
  }
}

class _ResultCard extends StatelessWidget {
  const _ResultCard({
    required this.snapshot,
    this.onCopy,
    this.onShare,
    this.onReturn,
    this.onNewTask,
  });

  final TaskSnapshot snapshot;
  final Future<void> Function()? onCopy;
  final Future<void> Function()? onShare;
  final Future<void> Function()? onReturn;
  final Future<void> Function()? onNewTask;

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    final unknown = snapshot.phase == TaskPhase.unknown;
    final cancelled = snapshot.phase == TaskPhase.cancelled;
    final failed = snapshot.phase == TaskPhase.error;
    final message = taskResultText(snapshot);
    final color = unknown
        ? palette.warning
        : cancelled
        ? palette.textSecondary
        : failed
        ? palette.error
        : palette.success;
    final label = unknown
        ? '状态说明'
        : cancelled
        ? '取消说明'
        : failed
        ? '失败原因'
        : '结果';
    return AppCard(
      color: color.withValues(alpha: 0.06),
      borderColor: color.withValues(alpha: 0.35),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(
                unknown
                    ? Icons.help_outline
                    : cancelled
                    ? Icons.cancel_outlined
                    : failed
                    ? Icons.error_outline
                    : Icons.check_circle_outline,
                size: 18,
                color: color,
              ),
              const SizedBox(width: AppSpacing.dense),
              Text(label, style: AppText.cardTitle.copyWith(color: color)),
            ],
          ),
          const SizedBox(height: AppSpacing.dense),
          Text(
            message,
            style: AppText.body.copyWith(color: palette.textPrimary),
          ),
          if (onReturn != null) ...[
            const SizedBox(height: AppSpacing.dense),
            Wrap(
              spacing: AppSpacing.dense,
              runSpacing: AppSpacing.dense,
              children: [
                ActionCapsule(
                  label: unknown
                      ? '返回查看状态'
                      : cancelled
                      ? '返回查看状态'
                      : failed
                      ? '返回查看原因'
                      : '返回查看结果',
                  icon: Icons.open_in_new,
                  tone: ActionCapsuleTone.primary,
                  onPressed: onReturn,
                ),
                if (onCopy != null)
                  ActionCapsule(
                    label: '复制结果/原因',
                    icon: Icons.copy,
                    tone: ActionCapsuleTone.neutral,
                    onPressed: onCopy,
                  ),
                if (onShare != null)
                  ActionCapsule(
                    label: '分享',
                    icon: Icons.share,
                    tone: ActionCapsuleTone.neutral,
                    onPressed: onShare,
                  ),
                if (onNewTask != null)
                  ActionCapsule(
                    label: '新任务',
                    icon: Icons.add,
                    tone: ActionCapsuleTone.neutral,
                    onPressed: onNewTask,
                  ),
              ],
            ),
          ],
        ],
      ),
    );
  }
}

/// 底部输入条。停止按钮只在活跃非终态出现，文案不撒谎：AgentLoop 没有
/// 中断通道，停止 = 放弃等待，后台步骤可能仍在跑。
class _Composer extends StatelessWidget {
  const _Composer({
    required this.controller,
    required this.busy,
    required this.enabled,
    required this.active,
    required this.onSubmit,
    required this.onStop,
  });

  final TextEditingController controller;
  final bool busy;
  final bool enabled;
  final bool active;
  final Future<void> Function() onSubmit;
  final Future<void> Function() onStop;

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        AppSpacing.page,
        AppSpacing.dense,
        AppSpacing.page,
        AppSpacing.dense,
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Expanded(
                child: TextField(
                  key: const Key('task-input'),
                  controller: controller,
                  enabled: enabled && !busy,
                  decoration: const InputDecoration(
                    hintText: '补充或修改要求…',
                    isDense: true,
                    border: OutlineInputBorder(),
                  ),
                  minLines: 1,
                  maxLines: 3,
                  onSubmitted: (_) => onSubmit(),
                ),
              ),
              const SizedBox(width: AppSpacing.dense),
              Semantics(
                label: '提交任务',
                button: true,
                enabled: enabled && !busy,
                child: ConstrainedBox(
                  constraints: const BoxConstraints(
                    minWidth: 48,
                    minHeight: 48,
                  ),
                  child: IconButton(
                    key: const Key('task-submit'),
                    tooltip: '提交任务',
                    onPressed: enabled && !busy ? onSubmit : null,
                    icon: const Icon(Icons.send),
                  ),
                ),
              ),
            ],
          ),
          if (active) ...[
            const SizedBox(height: AppSpacing.micro),
            Row(
              children: [
                ActionCapsule(
                  key: const Key('task-stop'),
                  label: '停止等待',
                  icon: Icons.stop_circle_outlined,
                  tone: ActionCapsuleTone.danger,
                  semanticLabel: '停止等待，AgentLoop 可能继续运行',
                  onPressed: busy ? null : onStop,
                ),
                const SizedBox(width: AppSpacing.cardPadNarrow),
                Expanded(
                  child: Text(
                    '停止仅放弃等待；AgentLoop 可能继续在后台运行。',
                    style: AppText.secondary.copyWith(
                      color: palette.textSecondary,
                    ),
                  ),
                ),
              ],
            ),
          ],
        ],
      ),
    );
  }
}
