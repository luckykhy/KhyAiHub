'use strict';

/**
 * wrapCjk — display-width-aware wrapping and clipping for CJK + Latin text.
 *
 * Rules (TUI card/sidebar spec):
 *   - width is measured by string-width (fullwidth = 2, halfwidth = 1); never
 *     by string length.
 *   - CJK / fullwidth characters may break after any character.
 *   - Latin words, numbers and URLs stay intact; they only split when a single
 *     token is wider than the whole line (forced fallback).
 *   - fullwidth punctuation is preserved verbatim (no folding to ASCII).
 */

let _stringWidth;
function _sw() {
  if (_stringWidth !== undefined) {
    return _stringWidth;
  }
  try {
    const mod = require('string-width');
    const fn =
      typeof mod === 'function'
        ? mod
        : mod && typeof mod.default === 'function'
          ? mod.default
          : null;
    _stringWidth = fn || null;
  } catch {
    _stringWidth = null;
  }
  return _stringWidth;
}

function _fallbackWidth(ch) {
  const cp = ch.codePointAt(0);
  const wide =
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0x33bf) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x20000 && cp <= 0x2fa1f) ||
    (cp >= 0x1f300 && cp <= 0x1f9ff);
  if (wide) return 2;
  if (cp >= 0x0300 && cp <= 0x036f) return 0;
  return 1;
}

/** Display width of a string by string-width (fallback: code-point table). */
function cjkWidth(text) {
  const s = String(text == null ? '' : text);
  if (!s) return 0;
  if (/^[\x20-\x7E]*$/.test(s)) return s.length;
  const fn = _sw();
  if (fn) {
    try {
      const w = fn(s);
      if (Number.isFinite(w)) return w;
    } catch {
      /* fall through */
    }
  }
  let w = 0;
  for (const ch of s) {
    w += _fallbackWidth(ch);
  }
  return w;
}

const ESC_RE = /^\x1b(?:\[[0-9:;<=>?]*[ -/]*[@-~]|\][\s\S]*?(?:\x07|\x1b\\)|[@-Z\\-_])/;
function isWideChar(ch) {
  return cjkWidth(ch) >= 2;
}

/**
 * Tokenize a logical line into `{ text, width, space, cjk }` units.
 * CJK/fullwidth characters are single-char tokens (breakable everywhere);
 * runs of ASCII non-space characters stay one token (words/numbers/URLs).
 */
function tokenizeLine(line) {
  const out = [];
  const s = String(line == null ? '' : line);
  let i = 0;
  let asciiRun = '';
  const flushAscii = () => {
    if (asciiRun) {
      out.push({ text: asciiRun, width: cjkWidth(asciiRun), space: false, cjk: false });
      asciiRun = '';
    }
  };
  while (i < s.length) {
    const rest = s.slice(i);
    const esc = rest.match(ESC_RE);
    if (esc) {
      // ANSI sequences are zero-width and stay attached to the current token.
      if (asciiRun) {
        asciiRun += esc[0];
      } else {
        out.push({ text: esc[0], width: 0, space: false, cjk: false });
      }
      i += esc[0].length;
      continue;
    }
    const cp = s.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    if (ch === ' ' || ch === '\t') {
      flushAscii();
      const prev = out[out.length - 1];
      if (prev && prev.space) {
        prev.text += ' ';
      } else {
        out.push({ text: ' ', width: 1, space: true, cjk: false });
      }
      i += 1;
      continue;
    }
    if (isWideChar(ch)) {
      flushAscii();
      out.push({ text: ch, width: cjkWidth(ch), space: false, cjk: true });
      i += ch.length;
      continue;
    }
    asciiRun += ch;
    i += ch.length;
  }
  flushAscii();
  return out;
}

/** Split a token wider than `cols` into chunks whose width is <= cols. */
function splitOversizeToken(token, cols) {
  const parts = [];
  let cur = '';
  let w = 0;
  for (const ch of token) {
    const cw = cjkWidth(ch);
    if (w > 0 && w + cw > cols) {
      parts.push(cur);
      cur = '';
      w = 0;
    }
    cur += ch;
    w += cw;
  }
  if (cur) parts.push(cur);
  return parts;
}

/**
 * Wrap one logical line to display columns <= cols.
 * @param {string} line
 * @param {number} cols
 * @returns {string[]}
 */
function wrapLine(line, cols) {
  const cap = Number.isFinite(Number(cols)) ? Math.floor(Number(cols)) : 0;
  if (cap <= 0) return [String(line == null ? '' : line)];
  const tokens = tokenizeLine(line);
  if (tokens.length === 0) return [''];
  const lines = [];
  let cur = '';
  let w = 0;
  let pendingSpace = false;
  const flush = () => {
    lines.push(cur.replace(/\s+$/, ''));
    cur = '';
    w = 0;
    pendingSpace = false;
  };
  for (const tok of tokens) {
    if (tok.space) {
      if (cur !== '') pendingSpace = true;
      continue;
    }
    const joinW = pendingSpace && cur !== '' ? 1 : 0;
    if (cur !== '' && w + joinW + tok.width > cap) {
      flush();
    }
    const joinW2 = pendingSpace && cur !== '' ? 1 : 0;
    pendingSpace = false;
    if (tok.width > cap) {
      // Only a token wider than the whole row is split (forced fallback).
      const parts = splitOversizeToken(tok.text, cap);
      for (let pi = 0; pi < parts.length; pi++) {
        const part = parts[pi];
        const pw = cjkWidth(part);
        if (cur !== '' && w + 1 + pw > cap) flush();
        if (cur !== '') cur += ' ';
        cur += part;
        w = cjkWidth(cur);
        if (pi < parts.length - 1) flush();
      }
      pendingSpace = false;
      continue;
    }
    if (cur === '') {
      cur = tok.text;
      w = tok.width;
    } else {
      const sep = joinW2 ? ' ' : '';
      cur += sep + tok.text;
      w += joinW2 + tok.width;
    }
  }
  if (cur !== '' || lines.length === 0) {
    lines.push(cur.replace(/\s+$/, ''));
  }
  return lines;
}

/**
 * Wrap text to display columns. Explicit '\n' lines are preserved; each
 * logical line is wrapped independently.
 *
 * @param {string} text
 * @param {number} cols
 * @returns {string[]}
 */
function wrapCjk(text, cols) {
  const s = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
  const cap = Number.isFinite(Number(cols)) ? Math.floor(Number(cols)) : 0;
  if (!s) return [''];
  const out = [];
  for (const logical of s.split('\n')) {
    out.push(...wrapLine(logical, cap));
  }
  return out;
}

/**
 * Clip one line to at most `cols` display columns, appending '…' when cut.
 * Fullwidth characters are kept as-is (never folded to ASCII).
 * @param {string} text
 * @param {number} cols
 * @returns {string}
 */
function truncateCjk(text, cols) {
  const s = String(text == null ? '' : text).replace(/\r\n?|\n/g, ' ');
  const cap = Math.floor(Number(cols));
  if (!Number.isFinite(cap) || cap <= 0) return '';
  if (cjkWidth(s) <= cap) return s;
  const budget = Math.max(0, cap - 1);
  let out = '';
  let w = 0;
  for (const ch of s) {
    const cw = cjkWidth(ch);
    if (w + cw > budget) break;
    out += ch;
    w += cw;
  }
  return out + '…';
}

/** Pad right with spaces to `cols` display columns (never truncates). */
function padCjk(text, cols) {
  const s = String(text == null ? '' : text);
  const gap = Math.max(0, Math.floor(Number(cols) || 0) - cjkWidth(s));
  return s + ' '.repeat(gap);
}

/** Fit left + right text into exactly `cols` columns (right hint kept if possible). */
function fitLineLeftRight(left, right, cols) {
  const cap = Math.max(1, Math.floor(Number(cols) || 0));
  const l = String(left == null ? '' : left);
  const r = String(right == null ? '' : right);
  if (!r) return padCjk(truncateCjk(l, cap), cap);
  const rw = cjkWidth(r);
  if (rw >= cap) return truncateCjk(r, cap);
  const lw = cap - rw - 1;
  const lfitted = lw > 0 ? truncateCjk(l, lw) : '';
  return padCjk(lfitted, Math.max(0, cap - rw)) + r;
}

module.exports = {
  cjkWidth,
  truncateCjk,
  padCjk,
  fitLineLeftRight,
  wrapCjk,
  wrapLine,
  tokenizeLine,
};
