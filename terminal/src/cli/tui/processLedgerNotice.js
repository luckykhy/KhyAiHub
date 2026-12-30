'use strict';

/**
 * processLedgerNotice — bridge between the per-turn process-disclosure ledger
 * (src/cli/processDisclosure.js) and the Ink transcript's notice slot.
 *
 * Three jobs, all fail-soft. Any failure degrades to "nothing disclosed",
 * which is byte-identical to today's behavior where every ritual-chain
 * onStatus event merely overwrote the spinner's single detail line:
 *
 *   ensureProcessLedger(ref, env)      create-once / reset-per-turn
 *   noteProcessEvent(ledger, evt)      true when the event was folded
 *   withProcessLedgerNotice(msgs, led) append the end-of-turn collapsed notice
 *
 * This module writes no pixels itself (tui/AGENTS.md §0.9.7 single-writer
 * rule). Rendering stays in transcriptLines.js `case 'notice'`, which already
 * understands the {gateway:true, content, detail} shape and drives it off the
 * existing Ctrl+O / Ctrl+E `showAll` toggle — no new key, no new env gate.
 */

function _leaf() {
  try {
    return require('../processDisclosure');
  } catch {
    return null;
  }
}

/**
 * Create the ledger on first use, then reset it at the head of every turn so
 * records never accumulate across turns. Returns the ledger (or null).
 */
function ensureProcessLedger(ref, env = process.env) {
  const leaf = _leaf();
  if (!leaf || !ref || typeof ref !== 'object') {
    return null;
  }
  try {
    if (ref.current === null || ref.current === undefined) {
      ref.current = leaf.createProcessLedger(env);
    } else if (typeof ref.current.reset === 'function') {
      ref.current.reset();
    }
  } catch {
    ref.current = null;
  }
  return ref.current;
}

/**
 * Feed one onStatus event to the ledger. True means "already folded, stop" —
 * that is what lets the caller swallow the event in a single line instead of
 * growing its own onStatus block. False means "keep rendering as before".
 */
function noteProcessEvent(ledger, evt) {
  const leaf = _leaf();
  if (!leaf) {
    return false;
  }
  try {
    return leaf.noteProcessEvent(ledger, evt) === true;
  } catch {
    return false;
  }
}

/**
 * Append the collapsed end-of-turn notice, or return the array untouched when
 * there is nothing to disclose. Mirrors _withCascadeNotice's contract exactly
 * so the two compose at one call site.
 */
function withProcessLedgerNotice(messages, ledger) {
  const list = Array.isArray(messages) ? messages : [];
  if (!ledger || !Array.isArray(ledger.records) || ledger.records.length === 0) {
    return list;
  }
  const leaf = _leaf();
  if (!leaf) {
    return list;
  }
  try {
    const notice = leaf.buildProcessNotice(ledger, ledger.env);
    if (!notice) {
      return list;
    }
    return [
      ...list,
      {
        role: 'notice',
        content: notice,
        processSteps: Number(notice.steps) || 0,
        processDurationMs: Number(notice.durationMs) || 0,
        timestamp: Date.now(),
      },
    ];
  } catch {
    return list;
  }
}

module.exports = { ensureProcessLedger, noteProcessEvent, withProcessLedgerNotice };
