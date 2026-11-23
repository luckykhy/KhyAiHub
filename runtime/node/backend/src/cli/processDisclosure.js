'use strict';

/**
 * Process-disclosure ledger for the Ink TUI: fold the ritual-chain onStatus
 * events of one turn into a single expandable notice instead of letting each
 * one overwrite the spinner's detail line.
 *
 * Why a new leaf instead of reusing cli/repl/errorReporting.js directly:
 *   errorReporting owns module-level singletons (_foldedStatusRecords) whose
 *   lifetime is one REPL process. The TUI needs a per-turn ledger that resets
 *   on every submit, so it needs its own container — but every *rule* it
 *   applies is reused from the classic side's single sources of truth rather
 *   than re-invented:
 *
 *     - key normalization / reason label vocabulary / record cap
 *         cli/repl/foldedErrorHelpers.js
 *     - failure-signal, metric-only, low-value-gateway and dynamic-progress
 *       classifiers
 *         cli/repl/statusLabels.js
 *     - detail line format `[HH:MM:SS] [phase] [reason] text xN` and the
 *       30 s tail-merge window and the 280-char text cap
 *         cli/repl/errorReporting.js:69-113
 *
 * Rendering is NOT this leaf's job (tui/AGENTS.md §0.9.7 single-writer rule):
 * buildProcessNotice() only produces the {gateway:true, content, detail} shape
 * that transcriptLines.js `case 'notice'` already knows how to collapse and
 * expand, driven by the existing Ctrl+O `showAll` toggle.
 *
 * Contract: pure leaf — zero IO, reads only its arguments and process.env, and
 * never throws. If either dependency fails to load, every entry point degrades
 * to "nothing folded", which is byte-identical to today's behavior.
 */

const _RITUAL_PREFIX_RE =
  /^(?:步骤\s*\d+\s*\/\s*\d+|任务自检|意图保护|意图保护调试|代码库预取|轻量任务优化|初始化\s*AI\s*对话管线)/;

const _FOLD_WINDOW_MS = 30_000; // same merge window as errorReporting.js:69
const _MAX_TEXT = 280; // same cap as errorReporting.js:78

// Deliberately NOT ported: classic's start-silent window (replSession.js
// _statusStartSilentMs) and its exact-dedup window are *rendering-suppression*
// devices — they decide whether a line is printed at all. Every event that
// reaches this ledger is already unprinted, so re-deriving those reasons here
// would only relabel records without changing what the user sees. The one
// suppression rule that does carry over is the 30 s tail merge above.

let _foldHelpers = null;
let _statusLabels = null;
let _depsResolved = false;

/**
 * Lazily bind the two classic-side leaves. Any load failure leaves the ledger
 * inert (nothing folds), which is the documented fail-soft behavior.
 */
function _deps() {
  if (_depsResolved) {
    return _foldHelpers && _statusLabels ? { _foldHelpers, _statusLabels } : null;
  }
  _depsResolved = true;
  try {
    _foldHelpers = require('./repl/foldedErrorHelpers');
    _statusLabels = require('./repl/statusLabels');
  } catch {
    return null;
  }
  return _foldHelpers && _statusLabels ? { _foldHelpers, _statusLabels } : null;
}

function _eventText(evt) {
  if (!evt || typeof evt !== 'object') {
    return '';
  }
  return String(evt.message || evt.detail || evt.text || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function _eventPhase(evt) {
  if (!evt || typeof evt !== 'object') {
    return '';
  }
  return String(evt.phase || '')
    .trim()
    .toLowerCase();
}

/**
 * True for the ritual-chain narration emitted by aiChatCore's
 * _makeRitualStatusEmitter (and its direct onStatus twins): step counters,
 * task self-check, intent assurance, codebase prefetch, lightweight-task
 * optimization. These describe work the model is doing *around* the request
 * rather than the request itself, which is what makes them foldable.
 */
function isRitualProcessText(text) {
  return _RITUAL_PREFIX_RE.test(
    String(text || '')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

/**
 * Short human label for one ritual event, e.g.
 *   '步骤 3/5: RAG 检索 — 正在召回知识库' -> 'RAG 检索'
 *   '任务自检: 已注入能力边界与执行策略'   -> '任务自检'
 *   '代码库预取：找到 3 个相关文件'        -> '代码库预取'
 */
function ritualLabel(text) {
  const flat = String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
  const noStep = flat.replace(/^步骤\s*\d+\s*\/\s*\d+\s*[:：]\s*/, '');
  const colon = noStep.split(/[:：]/)[0].trim();
  const dash = noStep.split(/\s+[—–-]\s+/)[0].trim();
  const label = colon.length > 0 && colon.length <= dash.length ? colon : dash;
  return (label || noStep).slice(0, 24);
}

/**
 * Classify one onStatus event as 'key' (must keep flowing through the existing
 * renderer) or 'detail' (fold into the ledger).
 *
 * Deliberately conservative: only ritual narration folds. Failure signals,
 * metric-only lines and the elapsed-time heartbeats that ARE the spinner's
 * content all stay on the 'key' path, so folding can never hide a problem.
 */
function processEventTier(evt, env) {
  const deps = _deps();
  if (!deps || !evt || typeof evt !== 'object') {
    return 'key';
  }
  const phase = _eventPhase(evt);
  const text = _eventText(evt);
  if (!text) {
    return 'key';
  }
  if (deps._statusLabels.isFailureSignalStatus(phase, text, evt)) {
    return 'key';
  }
  if (deps._statusLabels.isDynamicProgressStatus(phase, text)) {
    return 'key';
  }
  if (deps._statusLabels.isFailureMetricOnlyStatus(text)) {
    return 'key';
  }
  if (phase === 'intent_assurance_debug' || isRitualProcessText(text)) {
    return 'detail';
  }
  return 'key';
}

/**
 * Create a per-turn ledger. `env` is captured once so a test (or a caller that
 * wants a frozen configuration) can pin the gates.
 */
function createProcessLedger(env = process.env) {
  return {
    env,
    createdAt: Date.now(),
    records: [],
    reset() {
      this.records = [];
      this.createdAt = Date.now();
    },
  };
}

function _note(ledger, evt, deps) {
  const text = _eventText(evt).slice(0, _MAX_TEXT);
  if (!text) {
    return false;
  }
  const phase = _eventPhase(evt) || 'status';
  const now = Date.now();
  const key = deps._foldHelpers._normalizeFoldedStatusKey('init-brief', phase, text);
  const tail = ledger.records.length > 0 ? ledger.records[ledger.records.length - 1] : null;
  if (tail && tail.key === key && now - Number(tail.lastAt || 0) < _FOLD_WINDOW_MS) {
    tail.count = Number(tail.count || 1) + 1;
    tail.lastAt = now;
    return true;
  }
  ledger.records.push({
    key,
    reason: 'init-brief',
    phase,
    text,
    count: 1,
    firstAt: now,
    lastAt: now,
  });  const cap = deps._foldHelpers._MAX_FOLDED_STATUS_RECORDS;
  if (ledger.records.length > cap) {
    ledger.records = ledger.records.slice(-cap);
  }
  return true;
}

/**
 * Feed one onStatus event to the ledger.
 *
 * Returns true when the event has been folded and the caller should therefore
 * stop — that is what lets useQueryBridge swallow the event in a single line
 * instead of growing its own onStatus block. Returns false (and touches
 * nothing) for 'key' events, which keep flowing through the existing path.
 */
function noteProcessEvent(ledger, evt) {
  if (!ledger || typeof ledger !== 'object' || !Array.isArray(ledger.records)) {
    return false;
  }
  const deps = _deps();
  if (!deps) {
    return false;
  }
  if (processEventTier(evt, ledger.env) !== 'detail') {
    return false;
  }
  try {
    return _note(ledger, evt, deps);
  } catch {
    return false;
  }
}

/**
 * One-line collapsed summary, e.g.
 *   '本轮过程 5 条 · RAG 检索 ×2 · 任务自检 · 意图保护'
 * Empty string when nothing was folded.
 */
function foldSummary(ledger, env) {
  const records = ledger && Array.isArray(ledger.records) ? ledger.records : [];
  if (records.length === 0) {
    return '';
  }
  const total = records.reduce((sum, r) => sum + (Number(r.count) || 1), 0);
  const byLabel = new Map();
  for (const rec of records) {
    const label = ritualLabel(rec.text);
    byLabel.set(label, (byLabel.get(label) || 0) + (Number(rec.count) || 1));
  }
  const top = [...byLabel.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([label, count]) => (count > 1 ? `${label} ×${count}` : label));
  return `本轮过程 ${total} 条 · ${top.join(' · ')}`;
}

/**
 * Expanded body lines. Format is byte-for-byte the one classic users already
 * read in errorReporting.js:107-112.
 */
function foldDetailLines(ledger, env) {
  const deps = _deps();
  if (!deps) {
    return [];
  }
  const records = ledger && Array.isArray(ledger.records) ? ledger.records : [];
  return records.map((rec) => {
    const clock = new Date(rec.lastAt || Date.now()).toTimeString().slice(0, 8);
    const phase = String(rec.phase || 'status');
    const reason = deps._foldHelpers._formatFoldedReasonLabel(rec.reason || '');
    const repeat = (Number(rec.count) || 1) > 1 ? ` ×${Number(rec.count)}` : '';
    return `[${clock}] [${phase}] [${reason}] ${rec.text}${repeat}`;
  });
}

/**
 * Build the transcript notice for one folded turn, or null when there is
 * nothing to disclose.
 *
 * The returned shape is exactly what transcriptLines.js `case 'notice'`
 * consumes: `detail` is newline-joined, `detail[0]` repeats the summary (the
 * expanded view renders `content` as the head line and skips detail[0]), and
 * the renderer appends its own `(+N 行)` suffix when collapsed.
 */
function buildProcessNotice(ledger, env) {
  const summary = foldSummary(ledger, env);
  if (!summary) {
    return null;
  }
  const detail = foldDetailLines(ledger, env);
  if (detail.length === 0) {
    return null;
  }
  return {
    gateway: true,
    content: summary,
    detail: [summary, ...detail].join('\n'),
  };
}

module.exports = {
  isRitualProcessText,
  ritualLabel,
  processEventTier,
  createProcessLedger,
  noteProcessEvent,
  foldSummary,
  foldDetailLines,
  buildProcessNotice,
};
