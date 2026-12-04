// Scheduler for natural-language UI tasks.
//
// Two layers:
// - an in-process 30s tick, which runs while the app is alive;
// - an OS AlarmManager wake-up (injected as `armAlarm`/`consumePendingAlarm`),
//   which brings the app back at the due time after process death. The alarm
//   only wakes the app; the task still goes through `UiAgentRunner` and the
//   normal approval gate. If the system blocks the background start, the native
//   side posts a tap-to-run notification instead of faking a run.
//
// A due schedule with no registered executor is recorded as `missed`, never as
// a successful run.
//
// WHY 30 SECONDS: schedules are minute-granularity, so a 30s tick gives at most
// half a minute of lateness without waking the device. The tick is serialized;
// a long UI task blocks the next tick instead of running two device tasks at
// once.

import 'dart:async';

import 'ui_task_schedule.dart';
import 'ui_task_schedule_store.dart';

typedef UiTaskScheduleExecutor =
    Future<String> Function(UiTaskSchedule schedule);

typedef UiTaskAlarmArmer =
    Future<bool> Function({
      required String id,
      required int atMs,
      required String goal,
    });

typedef UiTaskAlarmCanceller = Future<bool> Function(String id);

/// Returns the schedule id that woke the app, or null. Consume semantics.
typedef UiTaskAlarmConsumer = Future<String?> Function();

class UiTaskScheduleTick {
  const UiTaskScheduleTick({required this.scheduleId, required this.outcome});

  final String scheduleId;
  final String outcome;
}

class UiTaskScheduler {
  UiTaskScheduler({
    UiTaskScheduleStore? store,
    DateTime Function()? clock,
    this.armAlarm,
    this.cancelAlarm,
    this.consumePendingAlarm,
  }) : _store = store ?? UiTaskScheduleStore(),
       _clock = clock ?? DateTime.now;

  static final UiTaskScheduler instance = UiTaskScheduler();

  final UiTaskScheduleStore _store;
  final DateTime Function() _clock;

  /// OS wake-up hooks. Null on platforms/tests without a native channel; the
  /// in-process tick still works, only process-death reliability is lost.
  /// Mutable so the app can attach the device channel after the singleton is
  /// constructed (tests keep them null and stay offline).
  UiTaskAlarmArmer? armAlarm;
  UiTaskAlarmCanceller? cancelAlarm;
  UiTaskAlarmConsumer? consumePendingAlarm;

  UiTaskScheduleExecutor? executor;
  Timer? _timer;
  bool _ticking = false;
  bool _consumedPending = false;
  final Set<String> _armed = <String>{};

  bool get isRunning => _timer != null;

  void start({Duration interval = const Duration(seconds: 30)}) {
    if (_timer == null) {
      _timer = Timer.periodic(interval, (_) {
        unawaited(tick());
      });
    }
    // Re-arm on every start (idempotent) so a reboot or an app update does not
    // leave enabled schedules without an alarm, and run the one that woke us.
    unawaited(_syncAlarms());
    if (!_consumedPending) {
      _consumedPending = true;
      unawaited(consumePendingAlarmNow());
    }
  }

  void stop() {
    _timer?.cancel();
    _timer = null;
    // Deliberately keep OS alarms: they are what survives `stop()`/process
    // death. Cancelling here would silently turn off every schedule.
  }

  /// Runs every due schedule once. Returns what was attempted (empty when
  /// nothing was due or a tick was already in progress).
  Future<List<UiTaskScheduleTick>> tick({DateTime? now}) async {
    if (_ticking) return const <UiTaskScheduleTick>[];
    _ticking = true;
    try {
      final current = now ?? _clock();
      final schedules = await _store.load();
      if (schedules.isEmpty) {
        // The file may have lost its last schedule; cancel any stale alarm.
        await _syncAlarms();
        return const <UiTaskScheduleTick>[];
      }

      final processed = <UiTaskSchedule>[];
      final results = <UiTaskScheduleTick>[];
      for (final schedule in schedules) {
        if (!schedule.enabled || !schedule.isDue(current)) continue;
        final outcome = await _run(schedule);
        // `missed`/`busy` mean "not attempted": keep the due instant so the
        // next tick retries. Advancing would silently skip today's run.
        processed.add(
          outcome == 'missed' || outcome == 'busy'
              ? schedule.copyWith(lastOutcome: outcome)
              : schedule.advanced(current, outcome: outcome),
        );
        results.add(
          UiTaskScheduleTick(scheduleId: schedule.id, outcome: outcome),
        );
      }
      if (processed.isEmpty) {
        // Nothing due, but the file may have gained/removed schedules since the
        // last tick; keep OS alarms in step within one interval.
        await _syncAlarms();
        return results;
      }

      // Merge into the latest file so a schedule added or deleted while a long
      // task ran is not resurrected or dropped.
      final latest = await _store.load();
      final byId = <String, UiTaskSchedule>{
        for (final schedule in processed) schedule.id: schedule,
      };
      final merged = <UiTaskSchedule>[
        for (final schedule in latest)
          if (byId.containsKey(schedule.id)) byId[schedule.id]! else schedule,
      ];
      await _store.save(merged);
      await _syncAlarms();
      return results;
    } finally {
      _ticking = false;
    }
  }

  /// Runs one schedule now, regardless of `nextDueAtMs`.
  ///
  /// This is the path an OS alarm uses: the alarm already decided the moment is
  /// due. It still refuses disabled/missing schedules and still records the
  /// outcome on the schedule.
  Future<UiTaskScheduleTick?> runNow(String id, {DateTime? now}) async {
    final scheduleId = id.trim();
    if (scheduleId.isEmpty) return null;
    if (_ticking) return null;
    _ticking = true;
    try {
      final current = now ?? _clock();
      final schedules = await _store.load();
      final index = schedules.indexWhere((item) => item.id == scheduleId);
      if (index < 0) return null;
      final schedule = schedules[index];
      if (!schedule.enabled) {
        return UiTaskScheduleTick(scheduleId: schedule.id, outcome: 'disabled');
      }
      final outcome = await _run(schedule);
      final advanced = outcome == 'missed' || outcome == 'busy'
          ? schedule.copyWith(lastOutcome: outcome)
          : schedule.advanced(current, outcome: outcome);

      final latest = await _store.load();
      final merged = <UiTaskSchedule>[
        for (final item in latest)
          if (item.id == schedule.id) advanced else item,
      ];
      if (!merged.any((item) => item.id == schedule.id)) merged.add(advanced);
      await _store.save(merged);
      await _syncAlarms();
      return UiTaskScheduleTick(scheduleId: schedule.id, outcome: outcome);
    } finally {
      _ticking = false;
    }
  }

  /// Mirror enabled schedules to OS alarms and cancel alarms for removed or
  /// disabled ones. Fail-soft: a channel error must not break the tick.
  Future<void> _syncAlarms() async {
    final arm = armAlarm;
    final cancel = cancelAlarm;
    if (arm == null && cancel == null) return;
    try {
      final schedules = await _store.load();
      final desired = <String, UiTaskSchedule>{
        for (final schedule in schedules)
          if (schedule.enabled && schedule.nextDueAtMs > 0)
            schedule.id: schedule,
      };
      if (arm != null) {
        for (final schedule in desired.values) {
          try {
            await arm(
              id: schedule.id,
              atMs: schedule.nextDueAtMs,
              goal: schedule.goal,
            );
          } on Object {
            // Keep the in-process tick as the only reliability for this one.
          }
        }
      }
      if (cancel != null) {
        for (final id in _armed.toList(growable: false)) {
          if (desired.containsKey(id)) continue;
          try {
            await cancel(id);
          } on Object {
            // Ignore: the next sync retries.
          }
        }
      }
      _armed
        ..clear()
        ..addAll(desired.keys);
    } on Object {
      // Reading schedules failed; leave the current alarms untouched.
    }
  }

  /// Consumes one OS wake-up and runs its schedule. Public so the app (and
  /// tests) can await the whole path instead of racing the fire-and-forget
  /// `start()` hook.
  Future<String?> consumePendingAlarmNow() async {
    final consume = consumePendingAlarm;
    if (consume == null) return null;
    try {
      final id = await consume();
      if (id == null || id.trim().isEmpty) return null;
      await runNow(id);
      return id;
    } on Object {
      // A failed consume is not a reason to crash app start.
      return null;
    }
  }

  Future<String> _run(UiTaskSchedule schedule) async {
    final run = executor;
    if (run == null) return 'missed';
    try {
      final outcome = await run(schedule);
      return outcome.trim().isEmpty ? 'unknown' : outcome.trim();
    } catch (_) {
      return 'failed';
    }
  }
}
