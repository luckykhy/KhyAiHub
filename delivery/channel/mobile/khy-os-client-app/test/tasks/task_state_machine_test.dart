import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/tasks/task_models.dart';
import 'package:khy_os_client/core/tasks/task_state_machine.dart';

import 'task_fixture.dart';

void main() {
  const machine = TaskStateMachine();

  group('task execution transitions', () {
    test('normal lifecycle is legal and terminal is immutable', () {
      expect(
        machine.isLegalTaskTransition(
          TaskExecutionState.queued,
          TaskExecutionState.preparing,
        ),
        isTrue,
      );
      expect(
        machine.isLegalTaskTransition(
          TaskExecutionState.preparing,
          TaskExecutionState.running,
        ),
        isTrue,
      );
      expect(
        machine.isLegalTaskTransition(
          TaskExecutionState.running,
          TaskExecutionState.waitingApproval,
        ),
        isTrue,
      );
      expect(
        machine.isLegalTaskTransition(
          TaskExecutionState.waitingApproval,
          TaskExecutionState.running,
        ),
        isTrue,
      );
      expect(
        machine.isLegalTaskTransition(
          TaskExecutionState.running,
          TaskExecutionState.settled,
        ),
        isTrue,
      );
      expect(
        machine.isLegalTaskTransition(
          TaskExecutionState.settled,
          TaskExecutionState.running,
        ),
        isFalse,
      );
      expect(
        machine.isLegalTaskTransition(
          TaskExecutionState.unknown,
          TaskExecutionState.running,
        ),
        isFalse,
      );
      expect(
        machine.isLegalTaskTransition(
          TaskExecutionState.unknown,
          TaskExecutionState.reconciling,
        ),
        isTrue,
      );
    });

    test('max-step and stream exhaustion cannot produce done', () {
      for (final reason in <TaskEndReason>[
        TaskEndReason.maxSteps,
        TaskEndReason.streamExhausted,
        TaskEndReason.userCancelled,
      ]) {
        final refusal = machine.checkTaskTransition(
          task: sampleTask(),
          to: TaskExecutionState.settled,
          verdict: TaskVerdict.done,
          endReason: reason,
          reason: 'executor stopped',
          nextAction: 'report partial or unknown',
          hasUnresolvedEffects: false,
          hasUnresolvedCalls: false,
        );
        expect(refusal, isNotNull, reason: reason.name);
        expect(refusal!.reason, TaskTransitionDenial.invalidSettlement);
      }
    });

    test('exhaustion can settle partial only with explicit verdict', () {
      final refusal = machine.checkTaskTransition(
        task: sampleTask(),
        to: TaskExecutionState.settled,
        verdict: TaskVerdict.partial,
        endReason: TaskEndReason.streamExhausted,
        reason: 'stream closed without completion',
        nextAction: 'show partial result',
        hasUnresolvedEffects: false,
        hasUnresolvedCalls: false,
      );
      expect(refusal, isNull);
    });

    test('settlement requires a verdict and nonterminal forbids one', () {
      expect(
        machine
            .checkTaskTransition(
              task: sampleTask(),
              to: TaskExecutionState.settled,
              hasUnresolvedEffects: false,
              hasUnresolvedCalls: false,
            )!
            .reason,
        TaskTransitionDenial.missingVerdict,
      );
      expect(
        machine
            .checkTaskTransition(
              task: sampleTask(),
              to: TaskExecutionState.running,
              hasUnresolvedEffects: false,
              hasUnresolvedCalls: false,
            )!
            .reason,
        TaskTransitionDenial.illegalTransition,
      );
      expect(
        machine
            .checkTaskTransition(
              task: sampleTask(),
              to: TaskExecutionState.cancelling,
              verdict: TaskVerdict.done,
              hasUnresolvedEffects: false,
              hasUnresolvedCalls: false,
            )!
            .reason,
        TaskTransitionDenial.executionVerdictConflict,
      );
    });

    test('done/partial fail closed with unresolved calls or effects', () {
      for (final verdict in <TaskVerdict>[
        TaskVerdict.done,
        TaskVerdict.partial,
      ]) {
        expect(
          machine
              .checkTaskTransition(
                task: sampleTask(),
                to: TaskExecutionState.settled,
                verdict: verdict,
                hasUnresolvedEffects: true,
                hasUnresolvedCalls: false,
              )!
              .reason,
          TaskTransitionDenial.unresolvedEffects,
        );
        expect(
          machine
              .checkTaskTransition(
                task: sampleTask(),
                to: TaskExecutionState.settled,
                verdict: verdict,
                hasUnresolvedEffects: false,
                hasUnresolvedCalls: true,
              )!
              .reason,
          TaskTransitionDenial.unresolvedEffects,
        );
      }
    });

    test('reconciling cannot resume with unresolved external work', () {
      final task = sampleTask(execution: TaskExecutionState.reconciling);
      expect(
        machine
            .checkTaskTransition(
              task: task,
              to: TaskExecutionState.running,
              hasUnresolvedEffects: true,
              hasUnresolvedCalls: false,
            )!
            .reason,
        TaskTransitionDenial.unresolvedEffects,
      );
    });
  });

  group('call/effect transitions', () {
    test('call uncertainty requires reconciliation before verification', () {
      expect(
        machine.isLegalCallTransition(
          CallExecutionState.executing,
          CallExecutionState.outcomeUncertain,
        ),
        isTrue,
      );
      expect(
        machine.isLegalCallTransition(
          CallExecutionState.outcomeUncertain,
          CallExecutionState.verified,
        ),
        isFalse,
      );
      expect(
        machine.isLegalCallTransition(
          CallExecutionState.reconciling,
          CallExecutionState.verified,
        ),
        isTrue,
      );
      expect(
        machine.isLegalCallTransition(
          CallExecutionState.reconciling,
          CallExecutionState.resultKnown,
        ),
        isTrue,
      );
      expect(
        machine.isLegalCallTransition(
          CallExecutionState.rejected,
          CallExecutionState.executing,
        ),
        isFalse,
      );
    });

    test('effect observed requires a prior dispatch boundary', () {
      expect(
        machine.isLegalEffectTransition(
          EffectExecutionState.declared,
          EffectExecutionState.observed,
        ),
        isFalse,
      );
      expect(
        machine.isLegalEffectTransition(
          EffectExecutionState.mayHaveOccurred,
          EffectExecutionState.observed,
        ),
        isTrue,
      );
      expect(
        machine.isLegalEffectTransition(
          EffectExecutionState.mayHaveOccurred,
          EffectExecutionState.compensated,
        ),
        isTrue,
      );
      expect(
        machine.isLegalEffectTransition(
          EffectExecutionState.observed,
          EffectExecutionState.unknown,
        ),
        isFalse,
      );
    });
  });
}
