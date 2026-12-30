'use strict';

/**
 * observationNudge.js — per-round "observe → reassess → act" nudge.
 *
 * Why this exists (2026-12-07 user report): the loop IS iterative on the wire
 * (chat → tools → results → chat), but the model's reasoning was not. Round 1
 * carried the planning injection ("outline 2-5 steps … then immediately begin")
 * and a large thinking budget; every later round fed tool results back with no
 * instruction to reconsider the plan, so models executed the round-1 plan
 * mechanically. The user experienced it as "一次想完" — think everything once,
 * then act — versus Claude Code's interleaved think/act cycle.
 *
 * The fix is a short, advisory system note appended to every follow-up turn's
 * tool-result message: state what the observation confirmed or contradicted,
 * revise the remaining steps when contradicted, then take the single next step.
 * It costs one line of context per round (no extra model call), and it is
 * fail-soft + env-gated: `KHY_LOOP_REASSESS=0` restores the prior bytes.
 *
 * Kept as a pure leaf (no IO, never throws) because toolUseLoopCore.js is a
 * god-file under R4 and this behavior needs its own regression tests.
 */

const OFF_VALUES = ['0', 'false', 'off', 'no'];

/**
 * Whether the per-round reassessment nudge is enabled (default on).
 * @param {Record<string,string|undefined>} [env]
 * @returns {boolean}
 */
function isEnabled(env = process.env) {
  const raw = String((env && env.KHY_LOOP_REASSESS) ?? 'true')
    .trim()
    .toLowerCase();
  return !OFF_VALUES.includes(raw);
}

/**
 * Build the follow-up-turn nudge. Returns '' when disabled.
 * English on purpose: model-facing instructions in this loop are English.
 * @param {Record<string,string|undefined>} [env]
 * @returns {string}
 */
function buildObservationNudge(env = process.env) {
  if (!isEnabled(env)) {
    return '';
  }
  return (
    '[SYSTEM: Observation check — read the tool results above before acting. ' +
    'In one short line, say what they confirmed or contradicted. If they contradict ' +
    'your plan, revise the remaining steps instead of continuing it. Then take exactly ' +
    'the next step; do not front-load later steps you have not observed yet.]'
  );
}

/**
 * Append the nudge to a follow-up turn's tool-result text. Returns the text
 * unchanged when disabled (byte-identical), never throws.
 * @param {string} text
 * @param {Record<string,string|undefined>} [env]
 * @returns {string}
 */
function appendNudge(text, env = process.env) {
  const nudge = buildObservationNudge(env);
  const base = String(text == null ? '' : text);
  return nudge ? `${base}\n\n${nudge}` : base;
}

module.exports = { buildObservationNudge, appendNudge, isEnabled };
