import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/ui_agent/ui_graph_builder.dart';
import 'package:khy_os_client/core/ui_agent/ui_models.dart';
import 'package:khy_os_client/core/ui_agent/ui_safety_policy.dart';

import 'test_support.dart';

void main() {
  final task = uiTask();
  final authorization = uiAuthorization(task);
  final graph = buildUiGraph(
    uiObservation(
      rawNodes: [uiNode(nodeId: 'button', text: '打开', clickable: true)],
    ),
  );
  final plan = uiAction();
  final now = DateTime.utc(2026, 12, 3);

  group('UiSafetyPolicy', () {
    test('allows an action inside the task and authorization envelope', () {
      final result = evaluate(
        task,
        authorization,
        graph,
        plan,
        state: UiSafetyState(now: now),
      );
      expect(result.outcome, UiSafetyOutcome.allowed);
    });

    test(
      'hard-stops cancelled, locked, and unknown-effect external states',
      () {
        const states = [
          UiSafetyState(cancelled: true),
          UiSafetyState(keyguardLocked: true),
          UiSafetyState(screenLocked: true),
          UiSafetyState(unknownEffect: true),
        ];
        for (final state in states) {
          final result = evaluate(
            task,
            authorization,
            graph,
            plan,
            state: UiSafetyState(
              now: now,
              cancelled: state.cancelled,
              keyguardLocked: state.keyguardLocked,
              screenLocked: state.screenLocked,
              unknownEffect: state.unknownEffect,
            ),
          );
          expect(result.outcome, UiSafetyOutcome.hardStop);
        }
      },
    );

    test('hard-stops inactive or unfocused windows', () {
      for (final observation in [
        uiObservation(
          windowActive: false,
          rawNodes: graph.observation.rawNodes,
        ),
        uiObservation(
          windowFocused: false,
          rawNodes: graph.observation.rawNodes,
        ),
      ]) {
        final inactiveGraph = buildUiGraph(observation);
        final result = evaluate(
          task,
          authorization,
          inactiveGraph,
          plan,
          state: UiSafetyState(now: now),
        );
        expect(result.outcome, UiSafetyOutcome.hardStop);
      }
    });

    test('hard-stops package and display escapes', () {
      final otherPackage = buildUiGraph(
        uiObservation(
          packageName: 'com.example.other',
          rawNodes: graph.observation.rawNodes,
        ),
      );
      expect(
        evaluate(
          task,
          authorization,
          otherPackage,
          plan,
          state: UiSafetyState(now: now),
        ).outcome,
        UiSafetyOutcome.hardStop,
      );

      final otherDisplay = buildUiGraph(
        uiObservation(displayId: 1, rawNodes: graph.observation.rawNodes),
      );
      expect(
        evaluate(
          task,
          authorization,
          otherDisplay,
          plan,
          state: UiSafetyState(now: now),
        ).outcome,
        UiSafetyOutcome.hardStop,
      );
    });

    test('hard-stops password, OTP, and system-window targets', () {
      final sensitiveGraphs = [
        buildUiGraph(
          uiObservation(
            rawNodes: [
              uiNode(nodeId: 'password', editable: true, password: true),
            ],
          ),
        ),
        buildUiGraph(
          uiObservation(
            rawNodes: [uiNode(nodeId: 'otp', editable: true, otp: true)],
          ),
        ),
        buildUiGraph(
          uiObservation(
            rawNodes: [uiNode(nodeId: 'system', systemWindow: true)],
          ),
        ),
      ];
      for (final sensitiveGraph in sensitiveGraphs) {
        final result = evaluate(
          task,
          authorization,
          sensitiveGraph,
          plan,
          state: UiSafetyState(now: now),
        );
        expect(result.outcome, UiSafetyOutcome.hardStop);
      }
    });

    test('requires approval for payment, login, and send-class actions', () {
      for (final label in ['支付', '登录', '发送']) {
        final riskyGraph = buildUiGraph(
          uiObservation(
            rawNodes: [uiNode(nodeId: 'risky', text: label, clickable: true)],
          ),
        );
        final result = evaluate(
          task,
          authorization,
          riskyGraph,
          plan,
          state: UiSafetyState(now: now),
        );
        expect(result.outcome, UiSafetyOutcome.requiresApproval);
      }
    });

    test('requests re-observation for stale or truncated graphs', () {
      final stale = evaluate(
        task,
        authorization,
        graph,
        uiAction(observationId: 'old'),
        state: UiSafetyState(now: now),
      );
      expect(stale.outcome, UiSafetyOutcome.reobserve);

      final truncated = buildUiGraph(graph.observation, maxCandidates: 0);
      final incomplete = evaluate(
        task,
        authorization,
        truncated,
        plan,
        state: UiSafetyState(now: now),
      );
      expect(incomplete.outcome, UiSafetyOutcome.reobserve);
    });

    test('fails closed on expired or mismatched authorization', () {
      final expired = evaluate(
        task,
        uiAuthorization(task, expiresAt: DateTime.utc(2020)),
        graph,
        plan,
        state: UiSafetyState(now: now),
      );
      expect(expired.outcome, UiSafetyOutcome.hardStop);

      final wrongGoal = evaluate(
        task,
        uiAuthorization(task, goalDigest: 'wrong'),
        graph,
        plan,
        state: UiSafetyState(now: now),
      );
      expect(wrongGoal.outcome, UiSafetyOutcome.hardStop);

      final wrongKind = evaluate(
        task,
        uiAuthorization(task, allowedActionKinds: {UiActionKind.wait}),
        graph,
        plan,
        state: UiSafetyState(now: now),
      );
      expect(wrongKind.outcome, UiSafetyOutcome.hardStop);
    });

    test('enforces step and write budgets', () {
      final noSteps = evaluate(
        task,
        authorization,
        graph,
        plan,
        state: UiSafetyState(now: now, stepsUsed: task.maxSteps),
      );
      expect(noSteps.outcome, UiSafetyOutcome.hardStop);

      final inputGraph = buildUiGraph(
        uiObservation(rawNodes: [uiNode(nodeId: 'input', editable: true)]),
      );
      final noWrites = evaluate(
        task,
        authorization,
        inputGraph,
        uiAction(kind: UiActionKind.setText, text: 'Dart'),
        state: UiSafetyState(now: now, writesUsed: task.maxWrites),
      );
      expect(noWrites.outcome, UiSafetyOutcome.hardStop);
    });
  });
}
