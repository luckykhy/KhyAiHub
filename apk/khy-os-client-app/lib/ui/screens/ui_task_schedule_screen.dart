// Manage natural-language UI task schedules and saved skills.
//
// Schedules have two execution paths: the in-process 30s tick, and an OS
// AlarmManager wake-up that reopens the app at the due time. If Android blocks
// the background start, the native side posts a tap-to-run notification — the
// screen says so instead of claiming the task ran.
//
// Skills are successful past runs (goal + authorised packages) re-executed
// semantically: fresh observation, same approval gate, never a raw tap replay.

import 'package:flutter/material.dart';

import '../../core/floating/floating_task_hub.dart';
import '../../core/tasks/ui_task_knowledge.dart';
import '../../core/tasks/ui_task_knowledge_store.dart';
import '../../core/tasks/ui_task_schedule.dart';
import '../../core/tasks/ui_task_schedule_store.dart';
import '../../core/tasks/ui_task_skill.dart';
import '../../core/tasks/ui_task_skill_store.dart';
import '../theme/design_tokens.dart';
import '../widgets/app_components.dart';

class UiTaskScheduleScreen extends StatefulWidget {
  const UiTaskScheduleScreen({
    super.key,
    this.store,
    this.skillStore,
    this.knowledgeStore,
    this.clock,
  });

  final UiTaskScheduleStore? store;
  final UiTaskSkillStore? skillStore;
  final UiTaskKnowledgeStore? knowledgeStore;
  final DateTime Function()? clock;

  @override
  State<UiTaskScheduleScreen> createState() => _UiTaskScheduleScreenState();
}

class _UiTaskScheduleScreenState extends State<UiTaskScheduleScreen> {
  late final UiTaskScheduleStore _store =
      widget.store ?? UiTaskScheduleStore();
  late final UiTaskSkillStore _skillStore =
      widget.skillStore ?? UiTaskSkillStore();
  late final UiTaskKnowledgeStore _knowledgeStore =
      widget.knowledgeStore ?? UiTaskKnowledgeStore();
  late final DateTime Function() _clock = widget.clock ?? DateTime.now;
  List<UiTaskSchedule> _schedules = const <UiTaskSchedule>[];
  List<UiTaskSkill> _skills = const <UiTaskSkill>[];
  List<UiTaskKnowledge> _knowledge = const <UiTaskKnowledge>[];
  bool _loading = true;

  @override
  void initState() {
    super.initState();
    _reload();
  }

  Future<void> _reload() async {
    final list = await _store.load();
    final skills = await _skillStore.load();
    final knowledge = await _knowledgeStore.load();
    if (!mounted) return;
    setState(() {
      _schedules = list;
      _skills = skills;
      _knowledge = knowledge;
      _loading = false;
    });
  }

  Future<void> _add() async {
    final draft = await showDialog<_ScheduleDraft>(
      context: context,
      builder: (_) => _AddScheduleDialog(now: _clock()),
    );
    if (draft == null) return;
    final now = _clock();
    final schedule = UiTaskSchedule.create(
      id: 'ui-sched-${now.microsecondsSinceEpoch}',
      goal: draft.goal,
      appQuery: draft.appQuery,
      schedule: draft.rule,
      now: now,
    );
    if (schedule == null) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('时间规则无效')),
        );
      }
      return;
    }
    await _store.upsert(schedule);
    await _reload();
  }

  Future<void> _toggle(UiTaskSchedule schedule) async {
    await _store.setEnabled(schedule.id, !schedule.enabled);
    await _reload();
  }

  Future<void> _delete(UiTaskSchedule schedule) async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text('删除定时任务'),
        content: Text('不再按时执行「${schedule.goal}」？'),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: const Text('删除'),
          ),
        ],
      ),
    );
    if (confirmed != true) return;
    await _store.remove(schedule.id);
    await _reload();
  }

  Future<void> _runSkill(UiTaskSkill skill) async {
    final outcome = await FloatingTaskHub.instance.resumeUiTaskWithScope(
      skill.goal,
      skill.allowedPackages,
    );
    await _skillStore.recordRun(
      skill.id,
      atMs: _clock().millisecondsSinceEpoch,
      outcome: outcome,
    );
    await _reload();
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text('技能执行结果：${_outcomeLabel(outcome)}')),
    );
  }

  Future<void> _deleteSkill(UiTaskSkill skill) async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text('删除技能'),
        content: Text('不再保留「${skill.goal}」？'),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: const Text('删除'),
          ),
        ],
      ),
    );
    if (confirmed != true) return;
    await _skillStore.remove(skill.id);
    await _reload();
  }

  Future<void> _deleteKnowledge(UiTaskKnowledge entry) async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text('删除知识'),
        content: Text('不再参考「${entry.goal}」的成功经验？'),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: const Text('删除'),
          ),
        ],
      ),
    );
    if (confirmed != true) return;
    await _knowledgeStore.remove(entry.id);
    await _reload();
  }

  static String _outcomeLabel(String outcome) => switch (outcome) {
    'done' => '已完成',
    'needsUser' || 'needs_user' => '等待你处理',
    'failed' => '失败',
    'unknown' => '结果未知',
    'missed' => '未运行（App 未就绪）',
    'busy' => '跳过（已有任务）',
    'unavailable' => '当前页面无法执行',
    _ => outcome,
  };

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    return Scaffold(
      appBar: AppBar(
        title: const Text('定时任务'),
        actions: [
          IconButton(
            tooltip: '新增定时任务',
            onPressed: _add,
            icon: const Icon(Icons.add_alarm),
          ),
        ],
      ),
      body: _loading
          ? const Center(child: CircularProgressIndicator())
          : ListView(
              padding: const EdgeInsets.all(AppSpacing.page),
              children: [
                Text(
                  '用一句话安排重复操作，例如「每天 08:00 去 Amoo 签到」。'
                  '到点会由系统闹钟唤醒 App（没有悬浮窗权限时改为通知提醒），'
                  '再走同一条视觉任务与审批管线。',
                  style: AppText.body.copyWith(color: palette.textSecondary),
                ),
                const SizedBox(height: AppSpacing.cardGap),
                if (_schedules.isEmpty)
                  AppCard(
                    child: Text(
                      '还没有定时任务。点右上角 + 新建。',
                      style: AppText.body.copyWith(
                        color: palette.textSecondary,
                      ),
                    ),
                  )
                else
                  for (final schedule in _schedules) ...[
                    _ScheduleCard(
                      schedule: schedule,
                      onToggle: () => _toggle(schedule),
                      onDelete: () => _delete(schedule),
                    ),
                    const SizedBox(height: AppSpacing.dense),
                  ],
                if (_skills.isNotEmpty) ...[
                  const SizedBox(height: AppSpacing.cardGap),
                  Text(
                    '技能',
                    style: AppText.title.copyWith(color: palette.textPrimary),
                  ),
                  const SizedBox(height: AppSpacing.micro),
                  Text(
                    '由成功完成的任务保存而来。运行时会重新观察屏幕，'
                    '不会按坐标重放旧动作。',
                    style: AppText.secondary.copyWith(
                      color: palette.textSecondary,
                    ),
                  ),
                  const SizedBox(height: AppSpacing.dense),
                  for (final skill in _skills) ...[
                    _SkillCard(
                      skill: skill,
                      onRun: () => _runSkill(skill),
                      onDelete: () => _deleteSkill(skill),
                    ),
                    const SizedBox(height: AppSpacing.dense),
                  ],
                ],
                if (_knowledge.isNotEmpty) ...[
                  const SizedBox(height: AppSpacing.cardGap),
                  Text(
                    '知识库',
                    style: AppText.title.copyWith(color: palette.textPrimary),
                  ),
                  const SizedBox(height: AppSpacing.micro),
                  Text(
                    '从成功任务里提炼的本机经验，只作为模型提示；'
                    '当前屏幕与验收条件始终优先。',
                    style: AppText.secondary.copyWith(
                      color: palette.textSecondary,
                    ),
                  ),
                  const SizedBox(height: AppSpacing.dense),
                  for (final entry in _knowledge) ...[
                    _KnowledgeCard(
                      entry: entry,
                      onDelete: () => _deleteKnowledge(entry),
                    ),
                    const SizedBox(height: AppSpacing.dense),
                  ],
                ],
              ],
            ),
    );
  }
}

class _ScheduleCard extends StatelessWidget {
  const _ScheduleCard({
    required this.schedule,
    required this.onToggle,
    required this.onDelete,
  });

  final UiTaskSchedule schedule;
  final VoidCallback onToggle;
  final VoidCallback onDelete;

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    final due = DateTime.fromMillisecondsSinceEpoch(schedule.nextDueAtMs);
    return AppCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Expanded(
                child: Text(
                  schedule.goal,
                  style: AppText.cardTitle.copyWith(
                    color: schedule.enabled
                        ? palette.textPrimary
                        : palette.textFaint,
                  ),
                ),
              ),
              Switch(value: schedule.enabled, onChanged: (_) => onToggle()),
            ],
          ),
          Text(
            '${schedule.scheduleLabel} · 下次 ${_format(due)}',
            style: AppText.secondary.copyWith(color: palette.textSecondary),
          ),
          if (schedule.lastOutcome.isNotEmpty)
            Text(
              '上次：${_outcomeLabel(schedule.lastOutcome)}',
              style: AppText.secondary.copyWith(
                color: schedule.lastOutcome == 'done'
                    ? palette.success
                    : palette.textFaint,
              ),
            ),
          Align(
            alignment: Alignment.centerRight,
            child: TextButton.icon(
              onPressed: onDelete,
              icon: Icon(Icons.delete_outline, size: 18, color: palette.error),
              label: Text('删除', style: TextStyle(color: palette.error)),
            ),
          ),
        ],
      ),
    );
  }

  String _format(DateTime time) =>
      '${time.month.toString().padLeft(2, '0')}-'
      '${time.day.toString().padLeft(2, '0')} '
      '${time.hour.toString().padLeft(2, '0')}:'
      '${time.minute.toString().padLeft(2, '0')}';

  String _outcomeLabel(String outcome) => switch (outcome) {
    'done' => '已完成',
    'needsUser' || 'needs_user' => '等待你处理',
    'failed' => '失败',
    'unknown' => '结果未知',
    'missed' => '未运行（App 未就绪）',
    'busy' => '跳过（已有任务）',
    _ => outcome,
  };
}

class _KnowledgeCard extends StatelessWidget {
  const _KnowledgeCard({required this.entry, required this.onDelete});

  final UiTaskKnowledge entry;
  final VoidCallback onDelete;

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    return AppCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            entry.goal,
            style: AppText.cardTitle.copyWith(color: palette.textPrimary),
          ),
          Text(
            '成功 ${entry.successCount} 次 · ${entry.hints.length} 条提示',
            style: AppText.secondary.copyWith(color: palette.textSecondary),
          ),
          if (entry.hosts.isNotEmpty)
            Text(
              '站点：${entry.hosts.join('、')}',
              style: AppText.secondary.copyWith(color: palette.textSecondary),
            ),
          for (final hint in entry.hints.take(3))
            Padding(
              padding: const EdgeInsets.only(top: AppSpacing.micro),
              child: Text(
                '· $hint',
                style: AppText.body.copyWith(color: palette.textPrimary),
              ),
            ),
          Align(
            alignment: Alignment.centerRight,
            child: TextButton.icon(
              onPressed: onDelete,
              icon: Icon(Icons.delete_outline, size: 18, color: palette.error),
              label: Text('删除', style: TextStyle(color: palette.error)),
            ),
          ),
        ],
      ),
    );
  }
}

class _SkillCard extends StatelessWidget {
  const _SkillCard({
    required this.skill,
    required this.onRun,
    required this.onDelete,
  });

  final UiTaskSkill skill;
  final VoidCallback onRun;
  final VoidCallback onDelete;

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    return AppCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            skill.goal,
            style: AppText.cardTitle.copyWith(color: palette.textPrimary),
          ),
          if (skill.allowedPackages.isNotEmpty)
            Text(
              '授权应用：${skill.allowedPackages.join('、')}',
              style: AppText.secondary.copyWith(color: palette.textSecondary),
            ),
          if (skill.lastOutcome.isNotEmpty)
            Text(
              '上次：${_UiTaskScheduleScreenState._outcomeLabel(skill.lastOutcome)}'
              '（共运行 ${skill.runCount} 次）',
              style: AppText.secondary.copyWith(
                color: skill.lastOutcome == 'done'
                    ? palette.success
                    : palette.textFaint,
              ),
            ),
          const SizedBox(height: AppSpacing.micro),
          Row(
            children: [
              Expanded(
                child: FilledButton.icon(
                  onPressed: onRun,
                  icon: const Icon(Icons.play_arrow, size: 18),
                  label: const Text('运行'),
                ),
              ),
              const SizedBox(width: AppSpacing.dense),
              TextButton.icon(
                onPressed: onDelete,
                icon: Icon(Icons.delete_outline, size: 18, color: palette.error),
                label: Text('删除', style: TextStyle(color: palette.error)),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

class _ScheduleDraft {
  const _ScheduleDraft({
    required this.goal,
    required this.appQuery,
    required this.rule,
  });

  final String goal;
  final String appQuery;
  final String rule;
}

class _AddScheduleDialog extends StatefulWidget {
  const _AddScheduleDialog({required this.now});

  final DateTime now;

  @override
  State<_AddScheduleDialog> createState() => _AddScheduleDialogState();
}

class _AddScheduleDialogState extends State<_AddScheduleDialog> {
  final _goal = TextEditingController();
  final _app = TextEditingController();
  TimeOfDay _time = const TimeOfDay(hour: 8, minute: 0);
  int _intervalHours = 0; // 0 = daily
  String? _error;

  @override
  void dispose() {
    _goal.dispose();
    _app.dispose();
    super.dispose();
  }

  String get _rule => _intervalHours == 0
      ? 'daily ${_time.hour.toString().padLeft(2, '0')}:'
          '${_time.minute.toString().padLeft(2, '0')}'
      : 'every ${_intervalHours}h';

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      title: const Text('新建定时任务'),
      content: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            TextField(
              controller: _goal,
              autofocus: true,
              decoration: const InputDecoration(
                labelText: '要做什么',
                hintText: '例如：去 Amoo 签到并告诉我结果',
              ),
            ),
            TextField(
              controller: _app,
              decoration: const InputDecoration(
                labelText: '目标应用（可选）',
                hintText: '例如：Amoo / 小红书',
              ),
            ),
            const SizedBox(height: AppSpacing.dense),
            Row(
              children: [
                Expanded(
                  child: DropdownButtonFormField<int>(
                    initialValue: _intervalHours,
                    decoration: const InputDecoration(labelText: '频率'),
                    items: const [
                      DropdownMenuItem(value: 0, child: Text('每天固定时间')),
                      DropdownMenuItem(value: 1, child: Text('每小时')),
                      DropdownMenuItem(value: 2, child: Text('每 2 小时')),
                      DropdownMenuItem(value: 4, child: Text('每 4 小时')),
                      DropdownMenuItem(value: 6, child: Text('每 6 小时')),
                      DropdownMenuItem(value: 12, child: Text('每 12 小时')),
                    ],
                    onChanged: (value) =>
                        setState(() => _intervalHours = value ?? 0),
                  ),
                ),
                if (_intervalHours == 0) ...[
                  const SizedBox(width: AppSpacing.dense),
                  OutlinedButton(
                    onPressed: () async {
                      final picked = await showTimePicker(
                        context: context,
                        initialTime: _time,
                      );
                      if (picked != null) setState(() => _time = picked);
                    },
                    child: Text(
                      '${_time.hour.toString().padLeft(2, '0')}:'
                      '${_time.minute.toString().padLeft(2, '0')}',
                    ),
                  ),
                ],
              ],
            ),
            const SizedBox(height: AppSpacing.dense),
            Text(
              '仅 App 运行期间生效。支付、登录、验证码等敏感页面仍会停下来问你。',
              style: AppText.secondary.copyWith(
                color: AppPalette.of(context).textFaint,
              ),
            ),
            if (_error != null)
              Padding(
                padding: const EdgeInsets.only(top: AppSpacing.dense),
                child: Text(
                  _error!,
                  style: TextStyle(color: AppPalette.of(context).error),
                ),
              ),
          ],
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: const Text('取消'),
        ),
        FilledButton(
          onPressed: () {
            final goal = _goal.text.trim();
            if (goal.isEmpty) {
              setState(() => _error = '请写清楚要做什么');
              return;
            }
            final schedule = UiTaskSchedule.create(
              id: 'draft',
              goal: goal,
              appQuery: _app.text,
              schedule: _rule,
              now: widget.now,
            );
            if (schedule == null) {
              setState(() => _error = '时间规则无效');
              return;
            }
            Navigator.of(context).pop(
              _ScheduleDraft(
                goal: goal,
                appQuery: _app.text.trim(),
                rule: _rule,
              ),
            );
          },
          child: const Text('创建'),
        ),
      ],
    );
  }
}
