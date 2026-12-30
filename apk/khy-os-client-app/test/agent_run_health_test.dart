import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/agent/agent_step_budget.dart';

void main() {
  group('AgentRunHealth', () {
    test('dynamic total uses the zero wire sentinel', () {
      expect(AgentRunHealth.dynamicTotalSteps, 0);
    });

    test('verified progress clears failure history', () {
      final health = AgentRunHealth()
        ..recordRound(
          verifiedProgress: false,
          failedSignatures: const ['tool:{}'],
        );
      health.recordRound(verifiedProgress: true);
      expect(health.check(), isNull);
    });

    test('repeated identical failure stops early', () {
      final health = AgentRunHealth()
        ..recordRound(
          verifiedProgress: false,
          failedSignatures: const ['tool:{}'],
        )
        ..recordRound(
          verifiedProgress: false,
          failedSignatures: const ['tool:{}'],
        );
      expect(health.check(), AgentStopReason.repeatedFailure);
    });

    test('three failed rounds stop even with different tools', () {
      final health = AgentRunHealth()
        ..recordRound(verifiedProgress: false, failedSignatures: const ['a:{}'])
        ..recordRound(verifiedProgress: false, failedSignatures: const ['b:{}'])
        ..recordRound(
          verifiedProgress: false,
          failedSignatures: const ['c:{}'],
        );
      expect(health.check(), AgentStopReason.consecutiveFailures);
    });

    test('four no-progress rounds stop', () {
      final health = AgentRunHealth();
      for (var i = 0; i < 4; i++) {
        health.recordRound(verifiedProgress: false);
      }
      expect(health.check(), AgentStopReason.noProgress);
    });

    test('context pressure stops independently of failures', () {
      final health = AgentRunHealth();
      expect(
        health.check(promptTokens: 15000, contextWindowTokens: 16384),
        AgentStopReason.contextPressure,
      );
    });
  });
}
