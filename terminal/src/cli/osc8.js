'use strict';

/**
 * osc8.js — OSC 8 terminal-hyperlink LEAF (v1).
 *
 * What this is: the write-side capability for the ONE existing link path in the
 * repo — `src/cli/markdownLink.js` (`planLinkDisplay`). v1 provides the ability
 * and has NO consumer yet; `markdownLink.js` is deliberately NOT modified.
 *
 * ⚠ This REVERSES a decision that was written down with reasons.
 * `markdownLink.js:22-24` states, verbatim in intent: CC uses OSC 8
 * (createHyperlink) to make a link clickable when text !== url, while khy's
 * design is the explicit `text (dim url)` form — "在任何终端都能看清真实目标,
 * 不依赖 OSC 8 能力,这是有意的渲染选择而非缺陷,故**不**引入 OSC 8(那是行为变更
 * 非显示对齐)". A human ruling on 2026-11-23 overrode that for this feature.
 * The rollback is therefore exactly: delete the consumer's call to `renderLink`
 * and the old `text (url)` rendering is back, byte for byte. This leaf itself
 * has no side effect — it returns strings and never touches a stream unless a
 * stream is explicitly injected into `writeLink` (see §0.9.7 below).
 *
 * Leaf contract:
 *   - pure: no IO, no business require, deterministic, NEVER throws.
 *   - capability is consumed, not re-detected: `supportsHyperlinks` from
 *     `src/utils/terminal/terminalCapabilities.js` had zero consumers before
 *     this leaf; it is the single source of truth for "can this terminal show a
 *     hyperlink". Absent/failed detection → false → degraded plain text.
 *   - exactly ONE env gate is read, and it is a PRE-EXISTING one:
 *     `KHY_MARKDOWN_LINK_DISPLAY` (markdownLink.js). No new `KHY_*` token.
 *     Explicit values win over detection: off-words force the degraded path,
 *     on-words force the frame even when detection says no.
 *   - width: the frame is zero-width to both meters that already exist.
 *     `src/utils/text/width.js` strips OSC via `_OSC_PATTERN`
 *     (`\x1b]…(BEL|ESC \)`) BEFORE `_ANSI_PATTERN`; `src/cli/tui/wrapCell.js`
 *     consumes the same shapes whole through `ESC_SEQ_RE`. So
 *     `displayWidth(frame) === displayWidth(text)` — asserted in the test.
 *     That invariant is also why `renderLink` never emits the tmux DCS
 *     passthrough (the wrapper's `tmux;` parameter is NOT meterable as
 *     zero-width by either meter — measured +5 columns); see `renderLink`.
 *   - single-writer (tui/AGENTS.md §0.9.7): the leaf RETURNS strings. Writing
 *     to the screen is the caller's job (an ink-tree component). `writeLink`
 *     is the optional convenience and writes ONLY to an injected `opts.stream`;
 *     it never defaults to `process.stdout`, so this file can never become a
 *     second writer that ink's frame ledger cannot erase.
 *
 * Scope limits (v1, deliberate):
 *   - serves markdownLink's link path only. No in-card link helper, no
 *     four-layer OSC stack, no second sink.
 *   - `renderLink` does NOT re-implement `planLinkDisplay`'s mailto / text===url
 *     rules. A caller composes them: `planLinkDisplay()` first (it owns the
 *     display decision), then `renderLink()` for the `text-url` kind. Duplicating
 *     those rules here would create a second truth for the same decision.
 *   - styling (the `dim` around the url in the degraded form) is the call-site's
 *     chalk job, mirroring markdownLink.js's "leaf stays unstyled" contract.
 *     What this leaf pins is the exact degraded STRING: `${text} (${url})`.
 */

const OFF_WORDS = ['0', 'false', 'off', 'no'];
const ON_WORDS = ['1', 'true', 'on', 'yes'];

// The only env key this file reads — reused, not invented (see header).
const GATE_KEY = 'KHY_MARKDOWN_LINK_DISPLAY';

// OSC 8 framing: `ESC ] 8 ; params ; URI <terminator>` … `ESC ] 8 ; ; <terminator>`.
const OSC8_PREFIX = '\x1b]8;;';
// BEL rather than ST (`ESC \`): the same call tui/utils/ccClipboard.js:41-43 makes
// for OSC 52 ("ST 用 BEL 兜底最广兼容"). NOT a width argument — measured, both
// terminators are zero-width bare, and both cost the same +5 once tmux-wrapped
// (that +5 is the DCS parameter `tmux;`, which is terminator-independent; see
// `renderLink`). BEL is purely the wider-compatibility choice.
const BEL = '\x07';
// tmux/screen DCS passthrough — same rule as tui/utils/ccClipboard.js:88-103:
// every inner ESC byte is doubled and the whole thing is wrapped.
const TMUX_HEAD = '\x1bPtmux;';
const TMUX_TAIL = '\x1b\\';

/**
 * Well-formed OSC 8 sequences: `ESC ] 8 ; ; <uri>` terminated by BEL or ST.
 * The optional second leading ESC covers the tmux form (every ESC doubled), so
 * a tmux-wrapped frame strips exactly like a bare one.
 * `[^\x1b\x07]*` is the URI class: an OSC 8 URI never legally contains ESC or
 * BEL, so the body cannot run past its own terminator.
 */
const OSC8_WELLFORMED_RE = /\x1b\x1b?\]8;;[^\x1b\x07]*(?:\x07|\x1b\x1b?\\)/g;

/**
 * Leftover unterminated openers. A real terminal swallows everything after an
 * unterminated OSC, so stripping to end-of-string matches what the user would
 * have seen — and keeps `stripOsc8`'s output metered as zero-width by both
 * width meters (an unterminated `\x1b]8;;url` would otherwise leave `8;;url`
 * counted as printable columns by ESC_SEQ_RE's two-byte ESC dispatch).
 */
const OSC8_UNTERMINATED_RE = /\x1b\x1b?\]8;;[^\x1b\x07]*(?:\x07|\x1b\x1b?\\)|(?:\x1b\x1b?\]8;;[^\x1b\x07]*$)/g;

/**
 * The DCS passthrough wrapper tokens, removed only AFTER the OSC bodies are
 * stripped (the doubled-ESC form must be consumed as a whole first, otherwise
 * the wrapper's own `ESC \` tail gets mistaken for half of a doubled pair).
 * Guarded on the head token so a bare `ESC \` in unrelated text is left alone.
 */
const TMUX_HEAD_RE = /\x1bPtmux;/g;
const TMUX_TAIL_RE = /\x1b\\/g;

// A frame must never span rows; an ESC inside the label would terminate the
// outer OSC early (leaking the rest of the label as literal text) and a BEL
// would terminate it early too (BEL is this leaf's chosen terminator).
const UNSAFE_TEXT_RE = /[\x1b\x07\r\n]/;
// A URI carrying any C0/DEL byte cannot be embedded in an OSC body at all.
const UNSAFE_URL_RE = /[\x00-\x1f\x7f]/;

/** Coerce to string without throwing on null/undefined/objects. */
function _s(v) {
  if (v == null) return '';
  try {
    return String(v);
  } catch {
    return '';
  }
}

/**
 * The degraded, always-displayable form. `dim` around the url is the call-site's.
 *
 * Empty label → the url alone (mirrors planLinkDisplay's url-only branch, and
 * avoids a leading-space artifact like ` (url)`); empty url → the text alone.
 */
function _degrade(text, url) {
  const t = _s(text);
  const u = _s(url);
  if (!u) return t;
  if (!t) return u;
  return t + ' (' + u + ')';
}

/** Lazy, fail-soft capability detection. Never throws; never cached here. */
function _detectCaps() {
  try {
    const mod = require('../../../core/runtime/node/backend/src/utils/terminal/terminalCapabilities');
    const fn = mod && (mod.detectCapabilities || (mod.default && mod.default.detectCapabilities));
    if (typeof fn !== 'function') return null;
    const caps = fn();
    return caps && typeof caps === 'object' ? caps : null;
  } catch {
    return null;
  }
}

/**
 * Whether OSC 8 hyperlinks may be emitted.
 *
 * Explicit env WINS over detection (reusing the pre-existing
 * KHY_MARKDOWN_LINK_DISPLAY gate — no new KHY_* token):
 *   off-word  ('0'/'false'/'off'/'no')  → false, always
 *   on-word   ('1'/'true'/'on'/'yes')   → true, even if detection says no
 *   unset / anything else               → `caps.supportsHyperlinks`
 *
 * @param {object} [env=process.env]
 * @param {{supportsHyperlinks?: boolean}} [caps] - pass to avoid re-detecting
 *   (the ink tree detects once and threads it down). Omitted → detected lazily.
 * @returns {boolean}
 */
/**
 * Can this terminal show an OSC 8 hyperlink?
 *
 * 能力是**探测出来的，不是门控开出来的**。`GATE_KEY`
 * (`KHY_MARKDOWN_LINK_DISPLAY`) 管的是「链接要不要走新展示形态」，
 * **不是**「这个终端能不能渲染 OSC 8」——后者只有 `terminalCapabilities` 知道。
 * 所以：
 *   - 门控的 off 词 → 一律 false（保留「显式关 ⇒ 逐字节回退」的既有语义）；
 *   - 门控的 on 词 → **不**据此返回 true，仍走探测。
 *
 * 2026-11-23 修：第一版在这里写了 `if (ON_WORDS.includes(gate)) return true`，
 * 于是 `KHY_MARKDOWN_LINK_DISPLAY=1` 会在探测说「不支持」时也强制成帧。
 * 被 markdownLinkOsc8Wiring.test.js 抓到：非 TTY + 门控开 ⇒ 帧照发，
 * 「不支持时逐字节回到今日行为」这条硬承诺当场失效。
 * 一个管展示形态的门不该有能力推翻终端能力探测。
 *
 * @param {object} [env]
 * @param {object} [caps] `terminalCapabilities.detectCapabilities()` 的结果；
 *        缺省时自行探测（仅测试用；生产应由调用方传入以避免重复探测）。
 * @returns {boolean}
 */
function supportsOsc8(env = process.env, caps) {
  let gate = '';
  try {
    gate = _s(env && env[GATE_KEY]).trim().toLowerCase();
  } catch {
    gate = '';
  }
  if (OFF_WORDS.includes(gate)) return false;
  const c = caps || _detectCaps();
  return !!(c && c.supportsHyperlinks);
}

/**
 * Build one OSC 8 hyperlink frame (pure).
 *
 * `ESC ] 8 ; ; <url> BEL <text> ESC ] 8 ; ; BEL`.
 *
 * ⚠ tmux/screen DCS passthrough is available here (`opts.tmux`, defaulting to
 * the `TMUX`/`STY` env sniff, same rule as ccClipboard.js:88-103) but
 * `renderLink` deliberately does NOT use it — see the note on `renderLink`.
 * Use this low-level builder only from a host that writes straight to the
 * stream and never meters the row (ccClipboard's OSC 52 path is the shape).
 *
 * Malformed input degrades to displayable plain text instead of throwing:
 *   - empty url            → the text alone (there is nothing to link to)
 *   - unsafe url (C0/DEL)  → the text alone (the target is not displayable)
 *   - unsafe text (ESC/BEL/CR/LF) → `text (url)` (a frame must not span rows)
 *   - empty text           → the url becomes the label (an empty label renders
 *                            nothing at all, which would silently hide the link)
 *
 * @param {string} url
 * @param {string} text
 * @param {{env?: object, tmux?: boolean}} [opts] - `tmux: false` forces the
 *   bare frame even under TMUX/STY.
 * @returns {string}
 */
function osc8Frame(url, text, opts = {}) {
  const env = opts && opts.env ? opts.env : process.env;
  const u = _s(url);
  let t = _s(text);
  if (!u) return t;
  if (UNSAFE_URL_RE.test(u)) return t;
  if (!t) t = u;
  if (UNSAFE_TEXT_RE.test(t)) return _degrade(t, u);

  let frame = OSC8_PREFIX + u + BEL + t + OSC8_PREFIX + BEL;
  let nested;
  try {
    nested =
      opts && opts.tmux === false ? false : !!(env && (env.TMUX || env.STY));
  } catch {
    nested = false;
  }
  if (nested) {
    // DCS passthrough: double every inner ESC, then wrap (tmux spec).
    frame = TMUX_HEAD + frame.replace(/\x1b/g, '\x1b\x1b') + TMUX_TAIL;
  }
  return frame;
}

/**
 * Silently strip OSC 8 sequences, keeping the visible label text.
 * Never throws; any input yields displayable plain text.
 *
 * @param {*} s
 * @returns {string}
 */
function stripOsc8(s) {
  let t = _s(s);
  if (!t || t.indexOf('\x1b') === -1) return t;
  try {
    // 1. Strip the OSC 8 sequences, KEEPING the visible label. Handles both the
    //    bare and the tmux-doubled form (`\x1b\x1b?`).
    t = t.replace(OSC8_WELLFORMED_RE, '');
    // 2. Unterminated openers: swallow to end of string (terminal semantics).
    t = t.replace(OSC8_UNTERMINATED_RE, '');
    // 3. Only now remove the DCS passthrough wrapper tokens — the doubled-ESC
    //    bodies are already gone, so the wrapper's own `ESC \` tail cannot be
    //    mistaken for half of a doubled pair. Guarded on the head token so a
    //    bare `ESC \` in unrelated text survives.
    if (t.indexOf('\x1bPtmux;') !== -1) {
      t = t.replace(TMUX_HEAD_RE, '').replace(TMUX_TAIL_RE, '');
    }
  } catch {
    return _s(s);
  }
  return t;
}

/**
 * Render an inline link for display.
 *
 * Supported → an OSC 8 frame (zero display width, clickable).
 * Not supported (or the gate is off) → the exact degraded string
 * `${text} (${url})`; the call-site applies `dim` to the parenthesised url,
 * mirroring markdownLink.js's unstyled-leaf contract.
 *
 * ⚠ This renderer NEVER emits the tmux/screen DCS passthrough, even when
 * `TMUX`/`STY` is set. Measured reason: the wrapper is `ESC P tmux ; … ESC \`,
 * and neither width SSOT has a DCS branch — `_OSC_PATTERN` (utils/text/width.js)
 * and `ESC_SEQ_RE` (tui/wrapCell.js) both stop after `ESC P`, so the five
 * characters `tmux;` are metered as printable. A 4-column link would bill 9
 * columns, and every wrapped row after it shifts — exactly the row-budget drift
 * §0.9.2 exists to prevent. Fixing the meters is out of this task's scope, so
 * the row-safe path drops the wrapper: under tmux the bare OSC 8 is emitted
 * (still zero-width; whether the outer terminal sees it is tmux's business) and
 * the user still gets a correct, non-shifting row. `osc8Frame` keeps the
 * wrapper for stream-only hosts that never meter a row.
 *
 * NOTE: does not apply planLinkDisplay's mailto / text===url rules — compose
 * them at the call-site (see header §Scope limits).
 *
 * @param {string} url
 * @param {string} text
 * @param {{caps?: object, env?: object}} [opts]
 * @returns {string}
 */
function renderLink(url, text, opts = {}) {
  const o = opts || {};
  const env = o.env || process.env;
  const u = _s(url);
  const t = _s(text);
  if (!supportsOsc8(env, o.caps)) return _degrade(t, u);
  return osc8Frame(u, t, { env, tmux: false });
}

/**
 * Optional writer. Writes ONLY to an explicitly injected `opts.stream` — there
 * is no default, so this leaf can never become a second writer on stdout
 * (tui/AGENTS.md §0.9.7). Returns the same string `renderLink` returns, so a
 * caller that prefers to hand the string to ink gets identical bytes.
 *
 * @param {string} url
 * @param {string} text
 * @param {{caps?: object, env?: object, stream?: {write: Function}}} [opts]
 * @returns {string}
 */
function writeLink(url, text, opts = {}) {
  const o = opts || {};
  const frame = renderLink(url, text, o);
  const stream = o.stream;
  if (stream && typeof stream.write === 'function') {
    try {
      stream.write(frame);
    } catch {
      /* never throw: a dead stream must not break rendering */
    }
  }
  return frame;
}

module.exports = {
  supportsOsc8,
  osc8Frame,
  stripOsc8,
  renderLink,
  writeLink,
  GATE_KEY,
  OSC8_PREFIX,
};
