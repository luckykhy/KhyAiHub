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
  const state = { redrives: 0, signature: null, result: null };

  function partial(reason, note) {
    return {
      action: 'close_partial',
      reason,
      note: note || taskClosure.buildPartialDeliveryNote({ noEvidence: true }),
      redrives: state.redrives,
    };
  }

  function evaluate(input = {}) {
    const result = { action: 'bypass', reason: 'ineligible', redrives: state.redrives };
    state.result = result;
    try {
      if (!enabled(env)) return result;
      const log = Array.isArray(input.toolCallLog) ? input.toolCallLog : [];
      if (input.uphInfoRequestActive || input.circuitBrokenHandled) return result;
      if (input.totalToolCalls === 0 && !input.echo && (input.nudges === false || input.softRedriveSuppressed)) {
        return result;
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
        return result;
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
        return result; // fail-soft: an unavailable arbiter must not block delivery
      }
      if (!verdict) return result;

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
        if (signature !== null) state.signature = signature;
      }
      if (verdict.action === 'close_partial') {
        verdict = { ...verdict, redrives: state.redrives };
      } else {
        verdict = { ...verdict, redrives: state.redrives };
      }
      state.result = verdict;
      return verdict;
    } catch {
      return result; // fail-soft, including malformed plan/store shapes
    }
  }

  return { evaluate, state };
}

module.exports = { createTaskClosureGate, enabled };
