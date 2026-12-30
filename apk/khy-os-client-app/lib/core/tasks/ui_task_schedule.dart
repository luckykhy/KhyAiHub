// A scheduled natural-language UI task ("每天 8:00 去 Amoo 签到").
//
// WHY A NEXT-DUE INSTANT INSTEAD OF RE-PARSING ON EVERY TICK. A schedule has
// two facts: the human-facing rule (`daily 08:00`) and the next instant it
// should fire. Storing the instant makes "already ran today" a comparison,
// not a guess about whether the last run was before or after the target time.
//
// The rule parser is the VFS automation scheduler's `ScheduleSpec`: one
// parser, one label vocabulary, no second dialect. This model only adds the
// task payload and the next-instant bookkeeping.
//
// Pure: no IO, no Timer.

import '../vfs/automation_scheduler.dart' show ScheduleSpec;

class UiTaskSchedule {
  const UiTaskSchedule({
    required this.id,
    required this.goal,
    required this.schedule,
    required this.enabled,
    required this.createdAtMs,
    required this.nextDueAtMs,
    this.appQuery = '',
    this.lastRunAtMs,
    this.lastOutcome = '',
  });

  final String id;
  final String goal;
  final String appQuery;

  /// The human rule, e.g. `daily 08:00` or `every 6h`.
  final String schedule;
  final bool enabled;
  final int createdAtMs;
  final int nextDueAtMs;
  final int? lastRunAtMs;

  /// Last executor verdict (`done`, `needsUser`, `failed`, `unknown`,
  /// `missed`, `busy`) or empty when never run.
  final String lastOutcome;

  String get scheduleLabel => ScheduleSpec.parse(schedule)?.label ?? schedule;

  bool isDue(DateTime now) => now.millisecondsSinceEpoch >= nextDueAtMs;

  /// Builds a schedule or returns null for an unparsable rule. The first run
  /// is the next occurrence of the rule, never "immediately": adding a 08:00
  /// daily job at 10:00 must not fire on the spot.
  static UiTaskSchedule? create({
    required String id,
    required String goal,
    String appQuery = '',
    required String schedule,
    required DateTime now,
  }) {
    final spec = ScheduleSpec.parse(schedule);
    if (spec == null || goal.trim().isEmpty || id.trim().isEmpty) {
      return null;
    }
    final next = _nextDue(spec, now);
    if (next == null) return null;
    return UiTaskSchedule(
      id: id.trim(),
      goal: goal.trim(),
      appQuery: appQuery.trim(),
      schedule: schedule.trim(),
      enabled: true,
      createdAtMs: now.millisecondsSinceEpoch,
      nextDueAtMs: next.millisecondsSinceEpoch,
    );
  }

  /// Advances after one attempt (or one skip). [outcome] is recorded verbatim.
  UiTaskSchedule advanced(DateTime now, {required String outcome}) {
    final spec = ScheduleSpec.parse(schedule);
    final next = spec == null ? null : _nextDue(spec, now);
    return UiTaskSchedule(
      id: id,
      goal: goal,
      appQuery: appQuery,
      schedule: schedule,
      enabled: enabled,
      createdAtMs: createdAtMs,
      nextDueAtMs: next?.millisecondsSinceEpoch ??
          now.add(const Duration(days: 1)).millisecondsSinceEpoch,
      lastRunAtMs: now.millisecondsSinceEpoch,
      lastOutcome: outcome,
    );
  }

  UiTaskSchedule copyWith({
    String? goal,
    String? appQuery,
    String? schedule,
    bool? enabled,
    int? nextDueAtMs,
    String? lastOutcome,
  }) => UiTaskSchedule(
    id: id,
    goal: goal ?? this.goal,
    appQuery: appQuery ?? this.appQuery,
    schedule: schedule ?? this.schedule,
    enabled: enabled ?? this.enabled,
    createdAtMs: createdAtMs,
    nextDueAtMs: nextDueAtMs ?? this.nextDueAtMs,
    lastRunAtMs: lastRunAtMs,
    lastOutcome: lastOutcome ?? this.lastOutcome,
  );

  /// Recomputes the next instant after the rule changes. Invalid rules keep
  /// the old instant and return null, so the caller can refuse the edit.
  UiTaskSchedule? rescheduled(String rule, DateTime now) {
    final spec = ScheduleSpec.parse(rule);
    final next = spec == null ? null : _nextDue(spec, now);
    if (next == null) return null;
    return copyWith(
      schedule: rule.trim(),
      nextDueAtMs: next.millisecondsSinceEpoch,
    );
  }

  Map<String, dynamic> toJson() => <String, dynamic>{
    'id': id,
    'goal': goal,
    if (appQuery.isNotEmpty) 'app_query': appQuery,
    'schedule': schedule,
    'enabled': enabled,
    'created_at_ms': createdAtMs,
    'next_due_at_ms': nextDueAtMs,
    if (lastRunAtMs != null) 'last_run_at_ms': lastRunAtMs,
    if (lastOutcome.isNotEmpty) 'last_outcome': lastOutcome,
  };

  static UiTaskSchedule? fromJson(Object? raw) {
    if (raw is! Map) return null;
    final id = raw['id']?.toString() ?? '';
    final goal = raw['goal']?.toString() ?? '';
    final schedule = raw['schedule']?.toString() ?? '';
    final created = raw['created_at_ms'];
    final next = raw['next_due_at_ms'];
    if (id.isEmpty || goal.isEmpty || schedule.isEmpty) return null;
    if (created is! int || next is! int) return null;
    return UiTaskSchedule(
      id: id,
      goal: goal,
      appQuery: raw['app_query']?.toString() ?? '',
      schedule: schedule,
      enabled: raw['enabled'] != false,
      createdAtMs: created,
      nextDueAtMs: next,
      lastRunAtMs: raw['last_run_at_ms'] is int
          ? raw['last_run_at_ms'] as int
          : null,
      lastOutcome: raw['last_outcome']?.toString() ?? '',
    );
  }

  static DateTime? _nextDue(ScheduleSpec spec, DateTime now) {
    final interval = spec.interval;
    if (interval != null) return now.add(interval);
    final hour = spec.hour;
    final minute = spec.minute;
    if (hour == null || minute == null) return null;
    var next = DateTime(now.year, now.month, now.day, hour, minute);
    if (!next.isAfter(now)) next = next.add(const Duration(days: 1));
    return next;
  }
}
