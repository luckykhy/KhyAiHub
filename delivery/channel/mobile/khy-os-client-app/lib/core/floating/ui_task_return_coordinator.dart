import 'dart:async';

import 'task_state.dart';
import 'terminal_handoff.dart';

/// Flutter-independent lifecycle projection. The composition root maps
/// AppLifecycleState to this enum before constructing the coordinator.
enum UiTaskReturnLifecycle { resumed, inactive, paused, hidden, detached }

/// Explicit return intent, including the two help states that TaskPhase does
/// not model. Both help states are stored as awaitingApproval in the handoff so
/// existing status-screen consumers continue to understand them.
enum UiTaskReturnOutcome {
  completed,
  error,
  cancelled,
  needsUser,
  paused,
  unknown;

  static UiTaskReturnOutcome fromPhase(TaskPhase phase) => switch (phase) {
    TaskPhase.done => completed,
    TaskPhase.error => error,
    TaskPhase.cancelled => cancelled,
    TaskPhase.awaitingApproval => needsUser,
    TaskPhase.unknown => unknown,
    _ => unknown,
  };

  TaskPhase get handoffPhase => switch (this) {
    completed => TaskPhase.done,
    error => TaskPhase.error,
    cancelled => TaskPhase.cancelled,
    needsUser || paused => TaskPhase.awaitingApproval,
    unknown => TaskPhase.unknown,
  };

  bool get needsHelp => this == needsUser || this == paused;

  String get helpMessage => switch (this) {
    needsUser => '任务需要你的确认或补充信息，请在任务详情中查看并回复。',
    paused => '任务已暂停，请在任务详情中查看原因并选择继续。',
    _ => '',
  };
}

enum UiTaskReturnStatus {
  opened,
  duplicate,
  invalidEvent,
  handoffFailed,
  bringRejected,
  foregroundTimedOut,
  foregroundCheckFailed,
  openRejected,
  openFailed,
}

/// The handoff is intentionally never consumed here. A failed return leaves it
/// available to the existing onResume/capsule path; a successful open is
/// consumed by the UI callback (normally main._openTaskStatus).
final class UiTaskReturnResult {
  const UiTaskReturnResult({
    required this.status,
    required this.source,
    this.handoff,
    this.helpMessage = '',
  });

  final UiTaskReturnStatus status;
  final String source;
  final TerminalHandoff? handoff;
  final String helpMessage;

  bool get opened => status == UiTaskReturnStatus.opened;
}

typedef UiTaskReturnHandoffSink = FutureOr<bool> Function(
  TerminalHandoff handoff,
);
typedef UiTaskReturnDelay = Future<void> Function(Duration duration);

/// Coordinates one cross-App return without owning any widget or Activity.
///
/// There is exactly one bringToForeground call per attempt. The only polling is
/// of isForeground, bounded by [timeout]; no call can relaunch the Activity.
final class UiTaskReturnCoordinator {
  UiTaskReturnCoordinator({
    required UiTaskReturnHandoffSink offerHandoff,
    required Future<bool> Function() bringToForeground,
    required Future<bool> Function() isForeground,
    required Stream<UiTaskReturnLifecycle> lifecycle,
    required Future<bool> Function(TaskSnapshot snapshot) openTask,
    DateTime Function()? clock,
    UiTaskReturnDelay? delay,
    this.timeout = const Duration(seconds: 5),
    this.pollInterval = const Duration(milliseconds: 100),
  }) : _offerHandoff = offerHandoff,
       _bringToForeground = bringToForeground,
       _isForeground = isForeground,
       _openTask = openTask,
       _clock = clock ?? DateTime.now,
       _delay = delay ?? _defaultDelay {
    if (timeout < Duration.zero) {
      throw ArgumentError.value(timeout, 'timeout', 'must not be negative');
    }
    if (pollInterval <= Duration.zero) {
      throw ArgumentError.value(
        pollInterval,
        'pollInterval',
        'must be positive',
      );
    }
    _lifecycleSub = lifecycle.listen(
      (state) => _resumed = state == UiTaskReturnLifecycle.resumed,
      onError: (Object _) => _resumed = false,
    );
  }

  final UiTaskReturnHandoffSink _offerHandoff;
  final Future<bool> Function() _bringToForeground;
  final Future<bool> Function() _isForeground;
  final Future<bool> Function(TaskSnapshot) _openTask;
  final DateTime Function() _clock;
  final UiTaskReturnDelay _delay;
  final Duration timeout;
  final Duration pollInterval;

  late final StreamSubscription<UiTaskReturnLifecycle> _lifecycleSub;
  final Set<String> _attemptedEventIds = <String>{};
  final Set<String> _inFlightEventIds = <String>{};
  bool _resumed = false;
  bool _disposed = false;

  static Future<void> _defaultDelay(Duration duration) =>
      Future<void>.delayed(duration);

  /// Returns a result instead of throwing. An event is claimed synchronously,
  /// before the first await, so concurrent terminal notifications cannot both
  /// bring the app to the foreground. Failed claims remain deduplicated until
  /// an explicit [retry] is requested.
  Future<UiTaskReturnResult> returnFor(
    TaskSnapshot snapshot, {
    required UiTaskReturnOutcome outcome,
    required String source,
    bool retry = false,
  }) async {
    final eventId = snapshot.terminalEventId;
    if (eventId.isEmpty) {
      return UiTaskReturnResult(
        status: UiTaskReturnStatus.invalidEvent,
        source: source,
      );
    }
    if (_disposed) {
      return UiTaskReturnResult(
        status: UiTaskReturnStatus.invalidEvent,
        source: source,
      );
    }
    if ((!retry && _attemptedEventIds.contains(eventId)) ||
        _inFlightEventIds.contains(eventId)) {
      return UiTaskReturnResult(
        status: UiTaskReturnStatus.duplicate,
        source: source,
      );
    }

    _attemptedEventIds.add(eventId);
    _inFlightEventIds.add(eventId);
    final handoff = TerminalHandoff(
      snapshot: snapshot,
      outcome: outcome.handoffPhase,
    );
    final help = outcome.needsHelp ? outcome.helpMessage : '';
    UiTaskReturnResult failure(UiTaskReturnStatus status) => UiTaskReturnResult(
      status: status,
      source: source,
      handoff: handoff,
      helpMessage: help,
    );

    try {
      var offered = false;
      try {
        offered = await _offerHandoff(handoff);
      } catch (_) {
        return failure(UiTaskReturnStatus.handoffFailed);
      }
      if (!offered) return failure(UiTaskReturnStatus.handoffFailed);

      final deadline = _clock().add(timeout);
      var brought = false;
      try {
        brought = await _bringToForeground().timeout(_remaining(deadline));
      } on TimeoutException {
        return failure(UiTaskReturnStatus.foregroundTimedOut);
      } catch (_) {
        return failure(UiTaskReturnStatus.bringRejected);
      }
      if (!brought) return failure(UiTaskReturnStatus.bringRejected);

      final foreground = await _waitForForeground(deadline);
      if (foreground != UiTaskReturnStatus.opened) return failure(foreground);

      var opened = false;
      try {
        opened = await _openTask(snapshot);
      } catch (_) {
        return failure(UiTaskReturnStatus.openFailed);
      }
      if (!opened) return failure(UiTaskReturnStatus.openRejected);
      return UiTaskReturnResult(
        status: UiTaskReturnStatus.opened,
        source: source,
        handoff: handoff,
        helpMessage: help,
      );
    } finally {
      _inFlightEventIds.remove(eventId);
    }
  }

  Duration _remaining(DateTime deadline) {
    final remaining = deadline.difference(_clock());
    return remaining > Duration.zero ? remaining : Duration.zero;
  }

  Future<UiTaskReturnStatus> _waitForForeground(DateTime deadline) async {
    while (true) {
      if (_resumed) {
        var foreground = false;
        try {
          foreground = await _isForeground().timeout(_remaining(deadline));
        } on TimeoutException {
          return UiTaskReturnStatus.foregroundTimedOut;
        } catch (_) {
          // A broken platform probe must not turn into an Activity relaunch
          // loop. The persisted handoff remains the recovery path.
          return UiTaskReturnStatus.foregroundCheckFailed;
        }
        if (foreground) return UiTaskReturnStatus.opened;
      }
      final remaining = _remaining(deadline);
      if (remaining <= Duration.zero) {
        return UiTaskReturnStatus.foregroundTimedOut;
      }
      await _delay(remaining < pollInterval ? remaining : pollInterval);
    }
  }

  Future<void> dispose() async {
    _disposed = true;
    await _lifecycleSub.cancel();
  }
}
