// Bottom sheet for one task's report: metrics, evidence, unfinished items,
// and the two user actions that make the report useful — copy and share.
//
// The share text is produced by TaskReport.shareText(), which carries no
// screenshots. That is deliberate: the user is sharing a summary, not handing
// over every frame the agent saw (frames may contain unrelated private text).

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../../core/services/device_control.dart';
import '../../core/tasks/task_recording.dart';
import '../../core/tasks/task_recording_store.dart';
import '../../core/tasks/task_report.dart';
import '../../core/tasks/ui_task_skill.dart';
import '../../core/tasks/ui_task_skill_store.dart';
import '../screens/task_replay_screen.dart';
import '../theme/design_tokens.dart';

typedef TaskReportShare = Future<bool> Function(String text);

Future<void> showTaskReportSheet(
  BuildContext context, {
  required TaskRecording recording,
  TaskRecordingStore? store,
  TaskReportShare? share,
}) {
  final report = TaskReport(recording);
  return showModalBottomSheet<void>(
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
              '任务报告',
              style: AppText.title.copyWith(
                color: AppPalette.of(sheetContext).textPrimary,
              ),
            ),
            const SizedBox(height: AppSpacing.dense),
            _ReportBody(report: report),
            const SizedBox(height: AppSpacing.cardGap),
            Row(
              children: [
                Expanded(
                  child: OutlinedButton.icon(
                    onPressed: () async {
                      await Clipboard.setData(
                        ClipboardData(text: report.shareText()),
                      );
                      if (sheetContext.mounted) {
                        ScaffoldMessenger.of(sheetContext).showSnackBar(
                          const SnackBar(content: Text('报告已复制')),
                        );
                      }
                    },
                    icon: const Icon(Icons.copy_all_outlined, size: 18),
                    label: const Text('复制报告'),
                  ),
                ),
                const SizedBox(width: AppSpacing.dense),
                Expanded(
                  child: FilledButton.icon(
                    onPressed: () async {
                      final text = report.shareText();
                      final ok = await (share?.call(text) ??
                          DeviceControl.shareTaskStatus(text));
                      if (!ok && sheetContext.mounted) {
                        ScaffoldMessenger.of(sheetContext).showSnackBar(
                          const SnackBar(content: Text('分享未能启动，请重试')),
                        );
                      }
                    },
                    icon: const Icon(Icons.ios_share, size: 18),
                    label: const Text('分享报告'),
                  ),
                ),
              ],
            ),
            const SizedBox(height: AppSpacing.dense),
            if (store != null && report.screenshotCount > 0) ...[
              SizedBox(
                width: double.infinity,
                child: OutlinedButton.icon(
                  onPressed: () => _shareReplay(
                    sheetContext,
                    report: report,
                    recording: recording,
                    store: store,
                  ),
                  icon: const Icon(Icons.photo_library_outlined, size: 18),
                  label: Text('分享回放（含 ${report.screenshotCount} 张截图）'),
                ),
              ),
              const SizedBox(height: AppSpacing.dense),
            ],
            if (recording.verdict == 'done') ...[
              SizedBox(
                width: double.infinity,
                child: TextButton.icon(
                  onPressed: () =>
                      _saveSkill(sheetContext, recording: recording),
                  icon: const Icon(Icons.bookmark_add_outlined, size: 18),
                  label: const Text('保存为技能（可重复运行）'),
                ),
              ),
            ],
            SizedBox(
              width: double.infinity,
              child: TextButton.icon(
                onPressed: () {
                  Navigator.of(sheetContext).push(
                    MaterialPageRoute<void>(
                      builder: (_) => TaskReplayScreen(
                        recording: recording,
                        store: store,
                      ),
                    ),
                  );
                },
                icon: const Icon(Icons.history, size: 18),
                label: const Text('查看完整回放'),
              ),
            ),
          ],
        ),
      ),
    ),
  );
}

Future<void> _saveSkill(
  BuildContext context, {
  required TaskRecording recording,
  UiTaskSkillStore? store,
}) async {
  final skill = UiTaskSkill.fromRecording(recording);
  if (skill == null) {
    if (context.mounted) {
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(const SnackBar(content: Text('只有成功完成的任务才能保存为技能')));
    }
    return;
  }
  final ok = await (store ?? UiTaskSkillStore()).upsert(skill);
  if (!context.mounted) return;
  ScaffoldMessenger.of(context).showSnackBar(
    SnackBar(content: Text(ok ? '已保存为技能，可在定时任务页运行' : '保存失败，请重试')),
  );
}

Future<void> _shareReplay(
  BuildContext context, {
  required TaskReport report,
  required TaskRecording recording,
  required TaskRecordingStore store,
}) async {
  final confirmed = await showDialog<bool>(
    context: context,
    builder: (dialogContext) => AlertDialog(
      title: const Text('分享回放截图'),
      content: Text(
        '会把本次任务的 ${report.screenshotCount} 张截图连同报告一起发出去。'
        '截图可能包含与任务无关的隐私内容。',
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(dialogContext).pop(false),
          child: const Text('取消'),
        ),
        FilledButton(
          onPressed: () => Navigator.of(dialogContext).pop(true),
          child: const Text('分享'),
        ),
      ],
    ),
  );
  if (confirmed != true) return;
  final paths = await store.framePaths(recording);
  final ok = await DeviceControl.shareTaskFiles(
    text: report.shareText(includeScreenshots: true),
    paths: paths,
  );
  if (!ok && context.mounted) {
    ScaffoldMessenger.of(
      context,
    ).showSnackBar(const SnackBar(content: Text('分享未能启动，请重试')));
  }
}

class _ReportBody extends StatelessWidget {
  const _ReportBody({required this.report});

  final TaskReport report;

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    final recording = report.recording;
    final metrics = <(String, String)>[
      ('结果', report.verdictLabel),
      ('耗时', report.durationLabel),
      ('首响', report.firstFeedbackLabel),
      ('动作', '${report.actionCount} 步'),
      ('模型', '${report.modelCalls} 次'),
      if (report.totalTokens > 0) ('Token', '${report.totalTokens}'),
      ('验证', '${report.verifiedCount} 已核实 / ${report.contradictedCount} 矛盾'),
      ('截图', '${report.screenshotCount} 张（仅本机）'),
    ];
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          report.goal.isEmpty ? '未记录目标' : report.goal,
          style: AppText.cardTitle.copyWith(color: palette.textPrimary),
        ),
        if (recording.summary.trim().isNotEmpty) ...[
          const SizedBox(height: AppSpacing.micro),
          Text(
            recording.summary,
            style: AppText.body.copyWith(color: palette.textSecondary),
          ),
        ],
        const SizedBox(height: AppSpacing.dense),
        Wrap(
          spacing: AppSpacing.dense,
          runSpacing: AppSpacing.micro,
          children: [
            for (final metric in metrics)
              _Metric(label: metric.$1, value: metric.$2),
          ],
        ),
        if (report.evidenceLines.isNotEmpty) ...[
          const SizedBox(height: AppSpacing.cardGap),
          _Section(title: '证据', lines: report.evidenceLines),
        ],
        if (report.unfinished.isNotEmpty) ...[
          const SizedBox(height: AppSpacing.cardGap),
          _Section(title: '未完成', lines: report.unfinished),
        ],
        if (report.userAction.isNotEmpty) ...[
          const SizedBox(height: AppSpacing.cardGap),
          _Section(title: '需要你', lines: <String>[report.userAction]),
        ],
      ],
    );
  }
}

class _Metric extends StatelessWidget {
  const _Metric({required this.label, required this.value});

  final String label;
  final String value;

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    return Container(
      padding: const EdgeInsets.symmetric(
        horizontal: AppSpacing.dense,
        vertical: AppSpacing.micro,
      ),
      decoration: BoxDecoration(
        color: palette.surfaceHigh,
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: palette.stroke),
      ),
      child: Text(
        '$label $value',
        style: AppText.secondary.copyWith(color: palette.textSecondary),
      ),
    );
  }
}

class _Section extends StatelessWidget {
  const _Section({required this.title, required this.lines});

  final String title;
  final List<String> lines;

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          title,
          style: AppText.label.copyWith(color: palette.textSecondary),
        ),
        const SizedBox(height: AppSpacing.micro),
        for (final line in lines)
          Padding(
            padding: const EdgeInsets.only(bottom: AppSpacing.micro),
            child: Text(
              '· $line',
              style: AppText.body.copyWith(color: palette.textPrimary),
            ),
          ),
      ],
    );
  }
}
