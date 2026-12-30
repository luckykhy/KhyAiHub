'use strict';

/**
 * frameEraseLedger — rewrite ink's erase preamble to the PREVIOUS frame's
 * actual visual rows (soft-wrap aware).
 *
 * ink's log-update erases `str.split('\n').length` LOGICAL lines. That count is
 * wrong on a real terminal in two ways:
 *   • a line wider than `columns` soft-wraps onto extra rows; the erase then
 *     under-clears by the wrapped-row count, so every redraw starts one row
 *     lower and old header rows stack up (the 2026-12-21 Topbar residue);
 *   • the fullscreen branch writes `output` WITHOUT the trailing '\n' that
 *     `log.sync(outputToRender)` later counts, so the next standard render
 *     over-erases one line above the live frame.
 * The old Topbar-only heuristic in scrollbackPreserve compensated with
 * `count - visible`, which conflates a genuine height shrink with that off-by-
 * one: an ordinary shrink then erases static content ABOVE the live frame
 * (verified: a 5-line <Static> banner lost its last row after one 20→18 shrink).
 *
 * This leaf keeps the actual visual rows of the last frame we wrote and rewrites
 * the preamble to exactly that many rows, plus one for the blank line a standard
 * frame leaves under the cursor. It is stateful by necessity: soft-wrap and the
 * fullscreen-sync mismatch can only be measured from the PREVIOUS payload,
 * never from the current erase count. Zero IO, never throws.
 *
 * Gate KHY_FRAME_ERASE_LEDGER (default on); off → the caller keeps its old
 * normalizeFrameErase path byte-for-byte.
 */

const OFF_VALUES = ['0', 'false', 'off', 'no'];
const ESC = '\x1b';
const ERASE_LINE = `${ESC}[2K`;
const CURSOR_UP = `${ESC}[1A`;
const ERASE_TAIL = `${ESC}[G`;
const ERASE_TAIL_1G = `${ESC}[1G`;
const TOPBAR_START = /^\s*Khy · /;

// ink clearTerminal forms the ledger may see after scrollbackPreserve normalized
// them: win32's in-place `H J`, modern `2J H` (3J stripped), old conhost
// `2J 0f`, and the native modern `2J 3J H` (when KHY_PRESERVE_SCROLLBACK is off).
const CLEAR_PREFIXES = [
  `${ESC}[H${ESC}[J`,
  `${ESC}[2J${ESC}[H`,
  `${ESC}[2J${ESC}[0f`,
  `${ESC}[2J${ESC}[3J${ESC}[H`,
];

function _plainForMatch(s) {
  return String(s == null ? '' : s)
    .replace(/\x1b\][^\x07]*\x07/g, '')
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
}

function _matchClearPrefix(text) {
  if (typeof text !== 'string') return 0;
  let hit = 0;
  for (const t of CLEAR_PREFIXES) {
    if (text.startsWith(t) && t.length > hit) hit = t.length;
  }
  return hit;
}

/**
 * Parse one ink erase preamble (`[2K ([1A [2K])* [G`).
 * Incomplete (no closing `[G`/`[1G`) → null: never touch a half block that a
 * stream wrapper may have split across writes.
 * @param {string} text
 * @returns {{start:number,end:number,count:number}|null}
 */
function _matchErasePreamble(text) {
  if (typeof text !== 'string') return null;
  const first = text.indexOf(ERASE_LINE);
  if (first < 0) return null;
  let i = first;
  let count = 0;
  while (text.startsWith(ERASE_LINE, i)) {
    count += 1;
    i += ERASE_LINE.length;
    if (!text.startsWith(CURSOR_UP, i)) break;
    i += CURSOR_UP.length;
  }
  if (text.startsWith(ERASE_TAIL, i)) i += ERASE_TAIL.length;
  else if (text.startsWith(ERASE_TAIL_1G, i)) i += ERASE_TAIL_1G.length;
  else return null;
  return { start: first, end: i, count };
}

/** Build the same shape ansi-escapes eraseLines(n) emits. */
function _buildEraseLines(count) {
  if (!Number.isFinite(count) || count < 1) return '';
  let out = '';
  for (let k = 0; k < count; k++) {
    out += ERASE_LINE;
    if (k < count - 1) out += CURSOR_UP;
  }
  return out + ERASE_TAIL;
}

/**
 * Visual rows of a payload (soft-wrap aware). The empty element created by the
 * trailing `\n` is NOT a content row — it is the blank line the cursor sits on,
 * accounted for by the caller's +1.
 * @param {string} payload
 * @param {number} cols
 * @param {(s:string)=>number} measureWidth
 * @returns {{rows:number,endedWithNewline:boolean}|null}
 */
function _visualRowsFor(payload, cols, measureWidth) {
  if (typeof payload !== 'string' || payload.length === 0) return null;
  if (!Number.isFinite(cols) || cols <= 0) return null;
  const endedWithNewline = payload.endsWith('\n');
  const body = endedWithNewline ? payload.slice(0, -1) : payload;
  const lines = body.split('\n');
  let rows = 0;
  for (const line of lines) {
    let w = 0;
    try {
      w = Number(measureWidth(line));
    } catch {
      w = 0;
    }
    if (!Number.isFinite(w) || w < 0) w = 0;
    rows += Math.max(1, Math.ceil(w / cols));
  }
  return rows > 0 ? { rows, endedWithNewline } : null;
}

/**
 * Locate the live frame inside `clear + static + output` — the first line that
 * starts with the Topbar marker. Static content has no such line. Not found →
 * null (do not guess).
 * @param {string} content
 * @returns {number|null} offset
 */
function _findLiveStart(content) {
  if (typeof content !== 'string' || content.indexOf('Khy') < 0) return null;
  let offset = 0;
  while (offset <= content.length) {
    const nl = content.indexOf('\n', offset);
    const end = nl === -1 ? content.length : nl;
    if (TOPBAR_START.test(_plainForMatch(content.slice(offset, end)))) {
      return offset;
    }
    if (nl === -1) break;
    offset = nl + 1;
  }
  return null;
}

/** Default on; explicit 0/false/off/no → the caller keeps normalizeFrameErase. */
function isFrameEraseLedgerEnabled(env = process.env) {
  const raw = env && env.KHY_FRAME_ERASE_LEDGER;
  const v = String(raw === null || raw === undefined ? '' : raw)
    .trim()
    .toLowerCase();
  return !OFF_VALUES.includes(v);
}

/**
 * Stateful erase-count normalizer.
 *
 * Contract:
 *  - Only a COMPLETE erase preamble is rewritten; incomplete blocks pass through.
 *  - `prev` = visual rows + trailing newline state of the last live frame written.
 *  - erase-only blocks (ink log.clear / the clear before a <Static> commit) use
 *    `prev`; the static write that follows is not mistaken for a live frame.
 *  - standalone payloads (first frame / restoreLastOutput after log.clear) are
 *    recorded only when they start with the Topbar marker — static/command output
 *    is ignored.
 *  - on a column change the old row count no longer describes the reflowed
 *    screen; skip the rewrite and let resize's full repaint own it.
 *
 * @param {{env?:object, getColumns?:function, measureWidth?:function}} [options]
 * @returns {{write:function(string):string, reset:function(), _state:function()}}
 */
function createFrameEraseLedger(options = {}) {
  const env = options.env || process.env;
  const getColumns = typeof options.getColumns === 'function' ? options.getColumns : () => 0;
  const measureWidth =
    typeof options.measureWidth === 'function'
      ? options.measureWidth
      : (s) => String(s == null ? '' : s).length;
  const enabled = isFrameEraseLedgerEnabled(env);
  let prev = null;

  function _cols() {
    try {
      const n = Number(getColumns());
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    } catch {
      return 0;
    }
  }

  function _record(payload) {
    const cols = _cols();
    if (!cols) return;
    const stats = _visualRowsFor(payload, cols, measureWidth);
    if (stats) {
      prev = { rows: stats.rows, endedWithNewline: stats.endedWithNewline, cols };
    }
  }

  function write(chunk) {
    try {
      if (!enabled || typeof chunk !== 'string' || chunk.length === 0) return chunk;
      const pre = _matchErasePreamble(chunk);
      if (pre) {
        const cols = _cols();
        let out = chunk;
        let payloadStart = pre.end;
        const prevUsable = prev && cols > 0 && (!prev.cols || prev.cols === cols);
        if (prevUsable) {
          const want = Math.max(1, prev.rows + (prev.endedWithNewline ? 1 : 0));
          if (want !== pre.count) {
            const replacement = _buildEraseLines(want);
            out = chunk.slice(0, pre.start) + replacement + chunk.slice(pre.end);
            payloadStart = pre.start + replacement.length;
          }
        }
        const payload = out.slice(payloadStart);
        if (payload) {
          // Everything after an erase preamble is log-update's live frame,
          // whatever its first line (legacy layouts have no Topbar).
          _record(payload);
        }
        return out;
      }
      const clearLen = _matchClearPrefix(chunk);
      if (clearLen) {
        const liveAt = _findLiveStart(chunk.slice(clearLen));
        if (liveAt != null) _record(chunk.slice(clearLen + liveAt));
        return chunk;
      }
      if (TOPBAR_START.test(_plainForMatch(chunk))) _record(chunk);
      return chunk;
    } catch {
      return chunk;
    }
  }

  return {
    write,
    reset: () => {
      prev = null;
    },
    _state: () => prev,
  };
}

module.exports = {
  createFrameEraseLedger,
  isFrameEraseLedgerEnabled,
  _visualRowsFor,
  _matchErasePreamble,
  _buildEraseLines,
  OFF_VALUES,
};
