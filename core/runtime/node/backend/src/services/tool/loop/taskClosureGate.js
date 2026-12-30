'use strict';

/**
 * Shared task-closure arbitration state for natural and answer-echo finalization.
 * Pure leaf: task-store IO and signatures are injected by the loop.
 */
const taskClosure = require('../../taskClosure');

function enabled(env = process.env) {
  return env.KHY_TASK_CLOSURE !== '0';
}

function createTaskClosureGate({ listTasks, env = process.env } = {}) {
  const state = {
    redrives: 0,
    signature: null,
    result: null,
    stats: { evaluations: 0, bypass: {}, close: 0, closePartial: 0, redrive: 0 },
  };

  function bypass(reason) {
    state.stats.bypass[reason] = (state.stats.bypass[reason] || 0) + 1;
    const result = { action: 'bypass', reason, redrives: state.redrives };
    state.result = result;
    return result;
  }

  function partial(reason, note) {
    return {
      action: 'close_partial',
      reason,
      note: note || taskClosure.buildPartialDeliveryNote({ noEvidence: true }),
      redrives: state.redrives,
    };
  }

  function evaluate(input = {}) {
    state.stats.evaluations += 1;
    state.result = null;
    try {
      if (!enabled(env)) return bypass('gate-off');
      const log = Array.isArray(input.toolCallLog) ? input.toolCallLog : [];
      if (input.uphInfoRequestActive) return bypass('uph-info-request');
      if (input.circuitBrokenHandled) return bypass('circuit-broken');
      if (input.totalToolCalls === 0 && !input.echo && (input.nudges === false || input.softRedriveSuppressed)) {
        return bypass('zero-tool-suppressed');
      }

      const steps = taskClosure.collectPlanSteps(input.executionPlan, log, listTasks);
      const incomplete = taskClosure.incompleteSteps(steps);
      const liveBoard = taskClosure.taskBoardLiveThisTurn(log);
      const successfulTool = log.some(
        (entry) => entry && (entry.success === true || entry.result?.success === true)
      );
      // Tool-assisted Q&A must not acquire a new completion challenge merely because
      // it used a tool. Real plan/board/action evidence is required.
      if (
        input.totalToolCalls > 0 &&
        incomplete.length === 0 &&
        !liveBoard &&
        !(input.actionTask && successfulTool)
      ) {
        return bypass('no-closure-signal');
      }

      const signature = input.signature || null;
      const repeated =
        signature !== null && state.signature !== null && signature === state.signature;
      let verdict;
      try {
        verdict = taskClosure.decideClosure({
          reply: input.reply,
          planSteps: steps,
          toolCallLog: log,
          redriveCount: state.redrives,
          maxRedrives: env.KHY_TASK_CLOSURE_REDRIVE_MAX,
          taskDescription: input.taskDescription,
          env,
        });
      } catch {
        return bypass('arbiter-error');
      }
      if (!verdict) return bypass('no-verdict');

      if (verdict.action === 'redrive' && (repeated || input.echo)) {
        verdict = partial(
          input.echo ? 'echo-no-redrive' : 'repeated-signature',
          taskClosure.buildPartialDeliveryNote({
            incompleteSteps: incomplete,
            unverified: verdict.reason === 'verification-missing',
            noEvidence: verdict.reason === 'not-concluded',
          })
        );
      }
      if (verdict.action === 'redrive') {
        state.redrives += 1;
        state.stats.redrive += 1;
        if (signature !== null) state.signature = signature;
      }
      if (verdict.action === 'close_partial') {
        state.stats.closePartial += 1;
        verdict = { ...verdict, redrives: state.redrives };
      } else {
        if (verdict.action === 'close') state.stats.close += 1;
        verdict = { ...verdict, redrives: state.redrives };
      }
      state.result = verdict;
      return verdict;
    } catch {
      return bypass('error');
    }
  }

  return { evaluate, state };
}

module.exports = { createTaskClosureGate, enabled };
