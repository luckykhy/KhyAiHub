import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/floating/task_state.dart';
import 'package:khy_os_client/core/floating/terminal_handoff.dart';
import 'package:khy_os_client/core/floating/ui_task_return_coordinator.dart';

const _snapshot = TaskSnapshot(
  phase: TaskPhase.done,
  taskId: 'task-1',
  runId: 'run-1',
  conversationId: 'conversation-1',
  messageId: 'message-1',
  terminalEventId: 'event-1',
  lastResultExcerpt: '已完成',
);

class _FakeClock {
  DateTime now = DateTime(2026, 12, 3, 12);
  final _waiters = <_PendingDelay>[];

  Future<void> delay(Duration duration) {
    final completer = Completer<void>();
    _waiters.add(_PendingDelay(now.add(duration), completer));
    return completer.future;
  }

  void advance(Duration duration) {
    now = now.add(duration);
    final ready = _waiters.where((w) => !w.at.isAfter(now)).toList();
    _waiters.removeWhere((w) => ready.contains(w));
    for (final waiter in ready) {
      waiter.completer.complete();
    }
  }
}

class _PendingDelay {
  _PendingDelay(this.at, this.completer);

  final DateTime at;
  final Completer<void> completer;
}

Future<void> _settle() async {
  // Drain the microtasks produced by async callbacks and fake delay completion.
  for (var i = 0; i < 8; i++) {
    await Future<void>.delayed(Duration.zero);
  }
}

class _Harness {
  _Harness({
    FutureOr<bool> Function(TerminalHandoff)? handoffSink,
    Future<bool> Function()? foregroundProbe,
    Future<bool> Function(TaskSnapshot)? openTaskCallback,
  }) {
    coordinator = UiTaskReturnCoordinator(
      offerHandoff: (handoff) async {
        offers.add(handoff);
        return handoffSink != null
            ? await handoffSink(handoff)
            : handoffBox.offer(handoff);
      },
      bringToForeground: () async {
        bringCalls++;
        return true;
      },
      isForeground: () async {
        foregroundChecks++;
        return foregroundProbe != null ? await foregroundProbe() : foreground;
      },
      lifecycle: lifecycleController.stream,
      openTask: (snapshot) async {
        opened.add(snapshot);
        return openTaskCallback != null
            ? await openTaskCallback(snapshot)
            : openResult;
      },
      clock: () => clock.now,
      delay: clock.delay,
    );
  }

  final handoffBox = TerminalHandoffBox();
  final lifecycleController = StreamController<UiTaskReturnLifecycle>();
  final clock = _FakeClock();
  final offers = <TerminalHandoff>[];
  final opened = <TaskSnapshot>[];
  late final UiTaskReturnCoordinator coordinator;
  int bringCalls = 0;
  int foregroundChecks = 0;
  bool foreground = true;
  bool openResult = true;

  void resume() => lifecycleController.add(UiTaskReturnLifecycle.resumed);

  Future<void> dispose() async {
    await coordinator.dispose();
    await lifecycleController.close();
  }
}

void main() {
  test(
    'successful return offers first, brings once, then opens the snapshot',
    () async {
      final h = _Harness();
      addTearDown(h.dispose);
      h.resume();

      final result = await h.coordinator.returnFor(
        _snapshot,
        outcome: UiTaskReturnOutcome.completed,
        source: 'cross-app',
      );

      expect(result.status, UiTaskReturnStatus.opened);
      expect(result.opened, isTrue);
      expect(result.source, 'cross-app');
      expect(result.helpMessage, isEmpty);
      expect(h.offers, hasLength(1));
      expect(h.offers.single.snapshot, same(_snapshot));
      expect(h.offers.single.outcome, TaskPhase.done);
      expect(h.handoffBox.current?.terminalEventId, 'event-1');
      expect(h.bringCalls, 1);
      expect(h.foregroundChecks, 1);
      expect(h.opened, [_snapshot]);
    },
  );

  test(
    'Intent success without resumed times out and never opens or relaunches',
    () async {
      final h = _Harness();
      addTearDown(h.dispose);

      final pending = h.coordinator.returnFor(
        _snapshot,
        outcome: UiTaskReturnOutcome.completed,
        source: 'cross-app',
      );
      await _settle();
      h.clock.advance(const Duration(seconds: 5));
      final result = await pending;

      expect(result.status, UiTaskReturnStatus.foregroundTimedOut);
      expect(result.handoff?.terminalEventId, 'event-1');
      expect(h.handoffBox.current, isNotNull);
      expect(h.bringCalls, 1);
      expect(h.foregroundChecks, 0);
      expect(h.opened, isEmpty);
    },
  );

  test(
    'foreground callback failure is contained and is not polled in a loop',
    () async {
      final h = _Harness(
        foregroundProbe: () async => throw StateError('probe unavailable'),
      );
      addTearDown(h.dispose);
      h.resume();

      final result = await h.coordinator.returnFor(
        _snapshot,
        outcome: UiTaskReturnOutcome.completed,
        source: 'cross-app',
      );

      expect(result.status, UiTaskReturnStatus.foregroundCheckFailed);
      expect(h.bringCalls, 1);
      expect(h.foregroundChecks, 1);
      expect(h.handoffBox.current, isNotNull);
      expect(h.opened, isEmpty);
    },
  );

  test('same terminal event is deduplicated before any side effect', () async {
    final h = _Harness();
    addTearDown(h.dispose);
    h.resume();

    final first = await h.coordinator.returnFor(
      _snapshot,
      outcome: UiTaskReturnOutcome.completed,
      source: 'first',
    );
    final second = await h.coordinator.returnFor(
      _snapshot,
      outcome: UiTaskReturnOutcome.completed,
      source: 'second',
    );

    expect(first.status, UiTaskReturnStatus.opened);
    expect(second.status, UiTaskReturnStatus.duplicate);
    expect(h.offers, hasLength(1));
    expect(h.bringCalls, 1);
    expect(h.opened, hasLength(1));
  });

  test('concurrent duplicate events only bring the app once', () async {
    final h = _Harness();
    addTearDown(h.dispose);
    h.resume();

    final results = await Future.wait([
      h.coordinator.returnFor(
        _snapshot,
        outcome: UiTaskReturnOutcome.completed,
        source: 'a',
      ),
      h.coordinator.returnFor(
        _snapshot,
        outcome: UiTaskReturnOutcome.completed,
        source: 'b',
      ),
    ]);

    expect(
      results.map((r) => r.status),
      containsAllInOrder([
        UiTaskReturnStatus.opened,
        UiTaskReturnStatus.duplicate,
      ]),
    );
    expect(h.bringCalls, 1);
    expect(h.opened, hasLength(1));
  });

  for (final outcome in [
    UiTaskReturnOutcome.needsUser,
    UiTaskReturnOutcome.paused,
  ]) {
    test(
      '$outcome uses the same return path and returns explicit help',
      () async {
        final h = _Harness();
        addTearDown(h.dispose);
        h.resume();

        final result = await h.coordinator.returnFor(
          _snapshot,
          outcome: outcome,
          source: 'cross-app',
        );

        expect(result.status, UiTaskReturnStatus.opened);
        expect(h.offers.single.outcome, TaskPhase.awaitingApproval);
        expect(result.helpMessage, isNotEmpty);
        expect(h.opened, [_snapshot]);
        expect(h.bringCalls, 1);
      },
    );
  }

  test('explicit retry after a timeout offers and returns again', () async {
    final h = _Harness();
    addTearDown(h.dispose);

    final firstPending = h.coordinator.returnFor(
      _snapshot,
      outcome: UiTaskReturnOutcome.completed,
      source: 'first',
    );
    await _settle();
    h.clock.advance(const Duration(seconds: 5));
    expect((await firstPending).status, UiTaskReturnStatus.foregroundTimedOut);

    h.resume();
    final retried = await h.coordinator.returnFor(
      _snapshot,
      outcome: UiTaskReturnOutcome.completed,
      source: 'retry',
      retry: true,
    );

    expect(retried.status, UiTaskReturnStatus.opened);
    expect(h.offers, hasLength(2));
    expect(h.bringCalls, 2);
    expect(h.opened, hasLength(1));
  });

  test('a retry already in flight is still deduplicated', () async {
    final h = _Harness();
    addTearDown(h.dispose);
    h.resume();

    final first = h.coordinator.returnFor(
      _snapshot,
      outcome: UiTaskReturnOutcome.completed,
      source: 'first',
    );
    final second = h.coordinator.returnFor(
      _snapshot,
      outcome: UiTaskReturnOutcome.completed,
      source: 'second',
      retry: true,
    );
    final results = await Future.wait([first, second]);

    expect(results[1].status, UiTaskReturnStatus.duplicate);
    expect(h.bringCalls, 1);
  });

  test('handoff sink rejection never brings the Activity forward', () async {
    final h = _Harness(handoffSink: (_) async => false);
    addTearDown(h.dispose);

    final result = await h.coordinator.returnFor(
      _snapshot,
      outcome: UiTaskReturnOutcome.completed,
      source: 'cross-app',
    );

    expect(result.status, UiTaskReturnStatus.handoffFailed);
    expect(h.bringCalls, 0);
  });

  test(
    'open callback failure leaves the handoff available and does not throw',
    () async {
      final h = _Harness(
        openTaskCallback: (_) async => throw StateError('navigator not ready'),
      );
      addTearDown(h.dispose);
      h.resume();

      final result = await h.coordinator.returnFor(
        _snapshot,
        outcome: UiTaskReturnOutcome.completed,
        source: 'cross-app',
      );

      expect(result.status, UiTaskReturnStatus.openFailed);
      expect(h.handoffBox.current?.terminalEventId, 'event-1');
    },
  );

  test('empty terminal event is rejected without side effects', () async {
    final h = _Harness();
    addTearDown(h.dispose);

    final result = await h.coordinator.returnFor(
      const TaskSnapshot(phase: TaskPhase.done),
      outcome: UiTaskReturnOutcome.completed,
      source: 'cross-app',
    );

    expect(result.status, UiTaskReturnStatus.invalidEvent);
    expect(h.offers, isEmpty);
    expect(h.bringCalls, 0);
  });
}
