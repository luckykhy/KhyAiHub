import 'dart:async';

import 'floating_task_hub.dart';
import 'task_state.dart';
import 'terminal_handoff.dart';

/// Foreground-only auto-return policy with a short grace period. Expanding the
/// overlay or focusing its composer defers return; background completion never
/// launches an Activity and waits for an explicit tap.
final class TerminalNavigationCoordinator {
  TerminalNavigationCoordinator({
    required this.hub,
    required this.isForeground,
    required this.navigate,
    this.gracePeriod = const Duration(milliseconds: 1500),
  });

  final FloatingTaskHub hub;
  final Future<bool> Function() isForeground;
  final Future<bool> Function(OpenStatusRequest request) navigate;
  final Duration gracePeriod;

  StreamSubscription<TaskSnapshot>? _terminalSub;
  StreamSubscription<void>? _deferredSub;
  StreamSubscription<void>? _resumedSub;
  Timer? _graceTimer;
  TerminalHandoff? _pending;
  bool _navigating = false;
  bool _autoAttempted = false;

  void start() {
    _terminalSub ??= hub.terminalStream?.listen(_onTerminal);
    _deferredSub ??= hub.autoReturnDeferred.listen(
      (_) => _graceTimer?.cancel(),
    );
    _resumedSub ??= hub.autoReturnResumed.listen((_) => _startGrace());
  }

  Future<void> dispose() async {
    _graceTimer?.cancel();
    _graceTimer = null;
    await _terminalSub?.cancel();
    await _deferredSub?.cancel();
    await _resumedSub?.cancel();
    _terminalSub = null;
    _deferredSub = null;
    _resumedSub = null;
  }

  Future<void> _onTerminal(TaskSnapshot snapshot) async {
    if (!snapshot.isAutoReturnTerminal) return;
    _graceTimer?.cancel();
    final handoff = TerminalHandoff(
      snapshot: snapshot,
      outcome: snapshot.phase,
    );
    hub.handoffs.offer(handoff);
    _pending = handoff;
    _autoAttempted = false;
    if (!await isForeground()) return;
    _startGrace();
  }

  void _startGrace() {
    _graceTimer?.cancel();
    final handoff = _pending;
    if (handoff == null || _navigating || _autoAttempted) return;
    final identity = TaskRunIdentity(handoff.taskId, handoff.runId);
    if (hub.shouldDeferAutoReturn(identity)) return;
    _graceTimer = Timer(gracePeriod, () {
      unawaited(_tryAutoReturn(handoff));
    });
  }

  Future<void> _tryAutoReturn(TerminalHandoff handoff) async {
    if (_navigating || _autoAttempted) return;
    final identity = TaskRunIdentity(handoff.taskId, handoff.runId);
    if (hub.shouldDeferAutoReturn(identity)) return;
    final current = hub.controller?.current;
    if (current != null &&
        current.isActive &&
        current.taskId != handoff.taskId) {
      return;
    }
    if (!await isForeground()) return;
    final consumed = hub.handoffs.consume(eventId: handoff.terminalEventId);
    if (consumed == null) return;
    _navigating = true;
    _autoAttempted = true;
    var ok = false;
    try {
      ok = await navigate(
        OpenStatusRequest(
          source: 'auto',
          taskId: consumed.taskId,
          runId: consumed.runId,
          terminalEventId: consumed.terminalEventId,
          handoff: consumed,
        ),
      );
    } catch (_) {
      ok = false;
    } finally {
      _navigating = false;
    }
    if (!ok) hub.handoffs.offer(consumed);
  }
}
