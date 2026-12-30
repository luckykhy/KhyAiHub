// Replay of one recorded UI task: the screens the agent saw, the actions it
// took, and the verification attached to each action.
//
// The screen is readable without playback controls: the timeline is the
// primary artifact, and the player only advances the selected index. Frames
// are loaded lazily from the recording store; a missing frame renders as an
// explicit chip ("敏感页面未截屏" / "截图不可用") rather than a blank box.

import 'dart:async';
import 'dart:io';

import 'package:flutter/material.dart';

import '../../core/tasks/task_recording.dart';
import '../../core/tasks/task_recording_store.dart';
import '../../core/tasks/task_report.dart';
import '../theme/design_tokens.dart';
import '../widgets/app_components.dart';

class TaskReplayScreen extends StatefulWidget {
  const TaskReplayScreen({
    super.key,
    required this.recording,
    this.store,
  });

  final TaskRecording recording;
  final TaskRecordingStore? store;

  @override
  State<TaskReplayScreen> createState() => _TaskReplayScreenState();
}

class _TaskReplayScreenState extends State<TaskReplayScreen> {
  late final TaskRecordingStore _store =
      widget.store ?? TaskRecordingStore();
  late final TaskReport _report = TaskReport(widget.recording);
  final Map<int, String> _framePaths = <int, String>{};
  Timer? _player;
  int _index = 0;

  List<TaskRecordingStep> get _steps => widget.recording.steps;

  bool get _playing => _player != null;

  @override
  void initState() {
    super.initState();
    _loadFrames();
  }

  @override
  void dispose() {
    _player?.cancel();
    super.dispose();
  }

  Future<void> _loadFrames() async {
    for (final step in _steps) {
      final relative = step.screenshotPath;
      if (relative == null) continue;
      final path = await _store.frameFile(widget.recording.taskId, relative);
      if (path != null && await File(path).exists()) {
        _framePaths[step.seq] = path;
      }
    }
    if (mounted) setState(() {});
  }

  void _togglePlay() {
    if (_playing) {
      _player?.cancel();
      setState(() => _player = null);
      return;
    }
    if (_steps.isEmpty) return;
    setState(() {
      _player = Timer.periodic(const Duration(milliseconds: 900), (_) {
        if (!mounted) return;
        if (_index >= _steps.length - 1) {
          _player?.cancel();
          setState(() => _player = null);
          return;
        }
        setState(() => _index++);
      });
    });
  }

  void _move(int delta) {
    if (_steps.isEmpty) return;
    final next = (_index + delta).clamp(0, _steps.length - 1);
    if (next != _index) {
      setState(() => _index = next);
    }
  }

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    return Scaffold(
      appBar: AppBar(
        title: const Text('任务回放'),
        actions: [
          IconButton(
            tooltip: '播放/暂停',
            onPressed: _steps.isEmpty ? null : _togglePlay,
            icon: Icon(_playing ? Icons.pause : Icons.play_arrow),
          ),
        ],
      ),
      body: Column(
        children: [
          Expanded(
            child: ListView(
              padding: const EdgeInsets.all(AppSpacing.page),
              children: [
                _SummaryCard(recording: widget.recording, report: _report),
                const SizedBox(height: AppSpacing.cardGap),
                if (_steps.isEmpty)
                  AppCard(
                    child: Text(
                      '这次任务没有可回放的步骤。',
                      style: AppText.body.copyWith(
                        color: palette.textSecondary,
                      ),
                    ),
                  )
                else
                  for (var i = 0; i < _steps.length; i++) ...[
                    _StepTile(
                      step: _steps[i],
                      index: i,
                      selected: i == _index,
                      startedAtMs: widget.recording.startedAtMs,
                      framePath: _framePaths[_steps[i].seq],
                      onTap: () {
                        setState(() => _index = i);
                        _showStep(_steps[i]);
                      },
                    ),
                    if (i != _steps.length - 1)
                      const SizedBox(height: AppSpacing.dense),
                  ],
              ],
            ),
          ),
          SafeArea(
            top: false,
            child: Padding(
              padding: const EdgeInsets.fromLTRB(
                AppSpacing.page,
                AppSpacing.dense,
                AppSpacing.page,
                AppSpacing.dense,
              ),
              child: Row(
                children: [
                  IconButton(
                    tooltip: '上一步',
                    onPressed: _index > 0 ? () => _move(-1) : null,
                    icon: const Icon(Icons.chevron_left),
                  ),
                  Expanded(
                    child: Text(
                      _steps.isEmpty
                          ? '无步骤'
                          : '第 ${_index + 1} / ${_steps.length} 步',
                      textAlign: TextAlign.center,
                      style: AppText.body.copyWith(
                        color: palette.textSecondary,
                      ),
                    ),
                  ),
                  IconButton(
                    tooltip: '下一步',
                    onPressed: _index < _steps.length - 1
                        ? () => _move(1)
                        : null,
                    icon: const Icon(Icons.chevron_right),
                  ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }

  Future<void> _showStep(TaskRecordingStep step) async {
    final palette = AppPalette.of(context);
    final path = _framePaths[step.seq];
    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      builder: (sheetContext) => SafeArea(
        child: SingleChildScrollView(
          padding: const EdgeInsets.fromLTRB(
            AppSpacing.page,
            0,
            AppSpacing.page,
            AppSpacing.page,
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                _stepTitle(step),
                style: AppText.cardTitle.copyWith(
                  color: palette.textPrimary,
                ),
              ),
              const SizedBox(height: AppSpacing.dense),
              if (path != null)
                ClipRRect(
                  borderRadius: BorderRadius.circular(12),
                  child: Image.file(
                    File(path),
                    fit: BoxFit.contain,
                    errorBuilder: (_, _, _) => _MissingFrame(
                      reason: '截图不可用',
                      palette: palette,
                    ),
                  ),
                )
              else if (step.screenshotOmittedReason != null)
                _MissingFrame(
                  reason: _omittedLabel(step.screenshotOmittedReason!),
                  palette: palette,
                ),
              const SizedBox(height: AppSpacing.dense),
              for (final line in _stepDetails(step))
                Padding(
                  padding: const EdgeInsets.only(bottom: AppSpacing.micro),
                  child: Text(
                    line,
                    style: AppText.body.copyWith(
                      color: palette.textSecondary,
                    ),
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }

  String _stepTitle(TaskRecordingStep step) {
    final action = step.actionKind;
    final target = step.target.isEmpty ? '' : '「${step.target}」';
    return switch (step.kind) {
      TaskRecordingKind.observe => '观察$target',
      TaskRecordingKind.action => '${action ?? '动作'}$target',
      TaskRecordingKind.verification => '验证$target',
      TaskRecordingKind.finish => '结束',
    };
  }

  List<String> _stepDetails(TaskRecordingStep step) {
    final out = <String>[
      '时间：+${_offset(step.atMs)}',
      if (step.packageName.isNotEmpty) '应用：${step.packageName}',
      if (step.intent.isNotEmpty) '意图：${step.intent}',
      if (step.verification != null) '结果：${_stateLabel(step.verification!.state)}',
      for (final evidence in step.verification?.evidence ?? const <String>[])
        '证据：$evidence',
      if (step.screenshotOmittedReason != null)
        '未截屏：${_omittedLabel(step.screenshotOmittedReason!)}',
    ];
    return out;
  }

  String _offset(int atMs) {
    final seconds = ((atMs - widget.recording.startedAtMs) / 1000)
        .clamp(0, 1 << 31)
        .round();
    final minutes = seconds ~/ 60;
    final rest = seconds % 60;
    return '${minutes.toString().padLeft(2, '0')}:${rest.toString().padLeft(2, '0')}';
  }
}

String _stateLabel(String state) => switch (state) {
  'verified' => '已核实',
  'unverified' => '未核实',
  'contradicted' => '矛盾',
  'unknown' => '未知',
  _ => state,
};

String _omittedLabel(String reason) => switch (reason) {
  'sensitive' => '敏感页面未截屏',
  'capture_failed' => '截图失败',
  'too_large' => '截图超出容量',
  'budget' => '截图数量已达上限',
  'unavailable' => '截图不可用',
  _ => '未截屏',
};

class _SummaryCard extends StatelessWidget {
  const _SummaryCard({required this.recording, required this.report});

  final TaskRecording recording;
  final TaskReport report;

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    return AppCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            report.goal.isEmpty ? '未记录目标' : report.goal,
            style: AppText.cardTitle.copyWith(color: palette.textPrimary),
          ),
          const SizedBox(height: AppSpacing.dense),
          Text(
            '${report.verdictLabel} · ${report.durationLabel} · '
            '${report.actionCount} 步动作 · ${report.modelCalls} 次模型',
            style: AppText.body.copyWith(color: palette.textSecondary),
          ),
          if (report.totalTokens > 0)
            Text(
              'Token ${report.totalTokens} · 首响 ${report.firstFeedbackLabel}',
              style: AppText.secondary.copyWith(color: palette.textFaint),
            ),
        ],
      ),
    );
  }
}

class _StepTile extends StatelessWidget {
  const _StepTile({
    required this.step,
    required this.index,
    required this.selected,
    required this.startedAtMs,
    required this.framePath,
    required this.onTap,
  });

  final TaskRecordingStep step;
  final int index;
  final bool selected;
  final int startedAtMs;
  final String? framePath;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    final title = switch (step.kind) {
      TaskRecordingKind.observe => '观察',
      TaskRecordingKind.action => step.actionKind ?? '动作',
      TaskRecordingKind.verification => '验证',
      TaskRecordingKind.finish => '结束',
    };
    final target = step.target.isEmpty ? '' : '「${step.target}」';
    final state = step.verification?.state;
    final seconds = ((step.atMs - startedAtMs) / 1000).clamp(0, 1 << 31).round();
    final offset =
        '${(seconds ~/ 60).toString().padLeft(2, '0')}:'
        '${(seconds % 60).toString().padLeft(2, '0')}';
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(12),
      child: Container(
        padding: const EdgeInsets.all(AppSpacing.dense),
        decoration: BoxDecoration(
          color: selected
              ? palette.primary.withValues(alpha: 0.10)
              : Colors.transparent,
          borderRadius: BorderRadius.circular(12),
          border: Border.all(
            color: selected
                ? palette.primary.withValues(alpha: 0.45)
                : palette.stroke,
          ),
        ),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            _Thumb(path: framePath, palette: palette),
            const SizedBox(width: AppSpacing.dense),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    '${index + 1}. $title$target',
                    style: AppText.body.copyWith(color: palette.textPrimary),
                  ),
                  const SizedBox(height: AppSpacing.micro),
                  Text(
                    [
                      '+$offset',
                      if (state != null) _stateLabel(state),
                      if (step.screenshotOmittedReason != null)
                        _omittedLabel(step.screenshotOmittedReason!),
                    ].join(' · '),
                    style: AppText.secondary.copyWith(
                      color: palette.textSecondary,
                    ),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _Thumb extends StatelessWidget {
  const _Thumb({required this.path, required this.palette});

  final String? path;
  final AppPalette palette;

  @override
  Widget build(BuildContext context) {
    final path = this.path;
    return ClipRRect(
      borderRadius: BorderRadius.circular(8),
      child: Container(
        width: 56,
        height: 88,
        color: palette.surfaceHigh,
        child: path == null
            ? Icon(Icons.image_not_supported_outlined,
                size: 20, color: palette.textFaint)
            : Image.file(
                File(path),
                fit: BoxFit.cover,
                errorBuilder: (_, _, _) => Icon(
                  Icons.broken_image_outlined,
                  size: 20,
                  color: palette.textFaint,
                ),
              ),
      ),
    );
  }
}

class _MissingFrame extends StatelessWidget {
  const _MissingFrame({required this.reason, required this.palette});

  final String reason;
  final AppPalette palette;

  @override
  Widget build(BuildContext context) => Container(
    width: double.infinity,
    padding: const EdgeInsets.all(AppSpacing.cardPad),
    decoration: BoxDecoration(
      color: palette.surfaceHigh,
      borderRadius: BorderRadius.circular(12),
    ),
    child: Text(
      reason,
      textAlign: TextAlign.center,
      style: AppText.body.copyWith(color: palette.textSecondary),
    ),
  );
}
