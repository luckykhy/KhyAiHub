'use strict';

// artifactArbiter.js — decide which channel a model turn's text belongs to
// (pure leaf · zero IO · deterministic · fail-soft).
//
// A model turn carries up to three text channels:
//   · content       — the model's answer (the product)
//   · thinking      — the model's reasoning trace (the process)
//   · toolUseBlocks — tool calls (neither)
//
// The defect this leaf pins down: a turn that produced ONLY a reasoning trace
// (content empty, no tool call — the model spent its output budget thinking and
// was cut off before writing the answer) used to be classified as an empty
// transport failure. The trace was then dropped at the pool layer, the caller
// delivered an error envelope in the ANSWER channel, and the trace — the only
// real output of that turn — survived only in the streaming UI's process box.
// Product and process ended up in the wrong channels, and mixed.
//
// The contract this leaf states:
//   1. content present        → 'product'       : the answer goes to the answer
//                                                  channel, the trace stays in the
//                                                  process channel. The two never
//                                                  merge.
//   2. tool call, no content  → 'tool-only'     : neither channel carries text.
//   3. trace only, no content → 'reasoning-only': NOT a transport failure. The
//                                                  stop reason is normalized to
//                                                  'length' — the same word
//                                                  gateway/adapters/relayApiAdapter.js
//                                                  already uses for exactly this
//                                                  situation — so the existing
//                                                  truncation-continuation recovery
//                                                  can ask the model to write the
//                                                  answer from its own reasoning.
//   4. nothing at all         → 'empty'        : the only genuine empty turn.
//
// Every function is total: a malformed turn degrades to 'empty', never throws.

const TRUNCATION_PATTERN = /length|max[_-]?tokens|max[_-]?output/;

/**
 * Coerce anything to a string without throwing.
 *
 * @param {unknown} value
 * @returns {string}
 */
function _text(value) {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  try {
    return String(value);
  } catch {
    return '';
  }
}

/**
 * Classify one model turn.
 *
 * @param {{content?: unknown, thinking?: unknown, toolUseBlocks?: unknown, finishReason?: unknown, stopReason?: unknown}} [turn]
 * @returns {{
 *   kind: 'product'|'tool-only'|'reasoning-only'|'empty',
 *   product: string,
 *   process: string,
 *   stopReason: string,
 *   truncated: boolean,
 *   hasTools: boolean,
 * }}
 */
function arbitrateTurn(turn) {
  const t = turn && typeof turn === 'object' ? turn : {};
  const content = _text(t.content).trim();
  const thinking = _text(t.thinking).trim();
  const blocks = Array.isArray(t.toolUseBlocks) ? t.toolUseBlocks : [];
  const hasTools = blocks.length > 0;
  const finishReason = _text(t.finishReason || t.stopReason).trim();

  if (content) {
    return {
      kind: 'product',
      product: content,
      process: thinking,
      stopReason: finishReason,
      truncated: TRUNCATION_PATTERN.test(finishReason.toLowerCase()),
      hasTools,
    };
  }
  if (hasTools) {
    return {
      kind: 'tool-only',
      product: '',
      process: thinking,
      stopReason: finishReason,
      truncated: false,
      hasTools,
    };
  }
  if (thinking) {
    // Reasoning-only turn: the trace IS the only output of this turn. It stays
    // in the process channel; the answer channel is filled by the truncation
    // recovery (or, failing that, by an honest delivery of the trace itself).
    return {
      kind: 'reasoning-only',
      product: '',
      process: thinking,
      stopReason: 'length',
      truncated: true,
      hasTools,
    };
  }
  return {
    kind: 'empty',
    product: '',
    process: '',
    stopReason: finishReason,
    truncated: false,
    hasTools,
  };
}

/**
 * True when the turn carried a reasoning trace but no answer and no tool call.
 *
 * @param {object} [turn]
 * @returns {boolean}
 */
function isReasoningOnlyTurn(turn) {
  return arbitrateTurn(turn).kind === 'reasoning-only';
}

/**
 * True for the stop reasons that mean "the model was cut off mid-output".
 *
 * @param {unknown} reason
 * @returns {boolean}
 */
function isTruncatedStopReason(reason) {
  return TRUNCATION_PATTERN.test(_text(reason).toLowerCase());
}

/**
 * Answer-boundary split: decide what the answer channel carries.
 *
 * When the turn produced no product but did produce a trace, the trace is
 * delivered as the answer (fail-open — an empty answer tells the user
 * nothing, the trace at least shows how far the model got). `shared` then
 * marks that both channels carry the SAME text, so a renderer shows it once
 * instead of twice.
 *
 * @param {{answer?: unknown, trace?: unknown}} [input]
 * @returns {{answer: string, trace: string, shared: boolean}}
 */
function splitDeliveryChannels(input) {
  const i = input && typeof input === 'object' ? input : {};
  const answer = _text(i.answer).trim();
  const trace = _text(i.trace).trim();
  if (answer) return { answer, trace, shared: false };
  if (!trace) return { answer: '', trace, shared: false };
  return { answer: trace, trace, shared: true };
}

module.exports = {
  arbitrateTurn,
  isReasoningOnlyTurn,
  isTruncatedStopReason,
  splitDeliveryChannels,
};
