'use strict';

/**
 * Unified MessageRenderer — the single message → display-lines projection for
 * the Ink TUI, classic REPL and one-shot/plain output.
 *
 * render(msg, capabilities) -> string[]
 * capabilities has exactly three boolean bits: interactive, ansi, wide.
 * Colour is the only thing ansi changes here; layout decisions stay driven by
 * wide/interactive so the same message renders identically in both surfaces.
 */

const SGR = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  bold: '\x1b[1m',
  cyan: '\x1b[36m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  green: '\x1b[32m',
  gray: '\x1b[90m',
};

const MESSAGE_TYPES = Object.freeze([
  'user',
  'assistant',
  'system',
  'error',
  'tool-call',
  'failover',
]);

function _paint(text, code, caps) {
  if (!caps.ansi || !code) return text;
  return `${code}${text}${SGR.reset}`;
}

function _normalizeCaps(caps) {
  const c = caps && typeof caps === 'object' ? caps : {};
  return {
    interactive: !!c.interactive,
    ansi: !!c.ansi,
    wide: !!c.wide,
  };
}

function _lines(text) {
  const s = String(text == null ? '' : text);
  if (!s) return [''];

  return s.split('\n');
}

function _prefixLines(text, firstPrefix, restPrefix, caps, code) {
  const raw = _lines(text);
  return raw.map((line, i) => {
    const prefix = i === 0 ? firstPrefix : restPrefix;
    return _paint(prefix + line, code, caps);
  });
}

function _renderUser(msg, caps) {
  return _prefixLines(msg.content, '› ', '  ', caps, SGR.cyan);
}

function _renderAssistant(msg, caps) {
  let rendered = String(msg.content == null ? '' : msg.content);
  try {
    const { renderMarkdownLite } = require('./markdownRenderer');
    if (typeof renderMarkdownLite === 'function') {
      rendered = renderMarkdownLite(rendered, caps.wide ? 100 : 78);
    }
  } catch {
    /* markdown leaf unavailable → render raw text */
  }
  if (!caps.ansi) {
    try {
      rendered = require('../../../core/runtime/node/backend/src/utils/stripAnsi')(rendered);
    } catch {
      /* keep as-is when strip leaf is unavailable */
    }
  }
  const raw = _lines(rendered);
  const indent = caps.wide ? '  ' : '';
  return raw.map((line) => (indent && line ? indent + line : line));
}

function _renderSystem(msg, caps) {
  return _prefixLines(msg.content, '· ', '  ', caps, SGR.gray);
}

function _renderError(msg, caps) {
  // Errors are never truncated; every line stays visible.
  return _prefixLines(msg.content, '│ ', '│ ', caps, SGR.red);
}

function _statusMark(status) {
  const s = String(status == null ? '' : status).toLowerCase();
  if (s === 'failed' || s === 'error' || s === 'fail') return '✗';
  if (s === 'pending' || s === 'running' || s === 'in-progress' || s === 'active') return '◐';
  if (s === 'ok' || s === 'success' || s === 'done') return '✓';
  return '◐';
}

function _renderToolCall(msg, caps) {
  const action = String(msg.action || msg.name || msg.tool || '工具').trim();
  const target = String(msg.target || msg.params || '').trim();
  const status = msg.status || (msg.ok === false ? 'failed' : msg.ok === true ? 'success' : 'running');
  const mark = _statusMark(status);
  const code = msg.statusCode != null ? String(msg.statusCode) : '';
  const duration =
    msg.durationMs != null
      ? Number(msg.durationMs) >= 1000
        ? `${(Number(msg.durationMs) / 1000).toFixed(1)}s`
        : `${Math.max(0, Math.round(Number(msg.durationMs)))}ms`
      : '';
  const summary = String(msg.summary || '').replace(/\s+/g, ' ').trim();
  const parts = [action, target, code, duration, summary].filter(Boolean);
  const head = `▸ ${mark} ${parts.join(' · ')}${caps.interactive ? ' [Enter 展开]' : ''}`;
  const lines = [_paint(head, mark === '✗' ? SGR.red : SGR.gray, caps)];
  if (mark === '✗') {
    const reason = String(msg.reason || msg.error || msg.detail || '').replace(/\s+/g, ' ').trim();
    if (reason) lines.push(_paint(`  ${reason}`, SGR.red, caps));
  }
  if (msg.expanded && msg.detail) {
    for (const line of String(msg.detail).split('\n')) {
      lines.push(_paint(`  ${line}`, SGR.gray, caps));
    }
  }
  return lines;
}

function _renderFailover(msg, caps) {
  return _prefixLines(msg.content, '⟲ ', '  ', caps, SGR.yellow);
}

/**
 * Render one message to display lines.
 * @param {object} msg { type|role, content, ... }
 * @param {{interactive?: boolean, ansi?: boolean, wide?: boolean}} capabilities
 * @returns {string[]}
 */
function render(msg, capabilities) {
  const caps = _normalizeCaps(capabilities);
  if (!msg || typeof msg !== 'object') return [];
  const kind = String(msg.type || msg.role || '').toLowerCase();
  switch (kind) {
    case 'user':
    case 'human':
      return _renderUser(msg, caps);
    case 'assistant':
    case 'ai':
    case 'answer':
      return _renderAssistant(msg, caps);
    case 'system':
    case 'notice':
    case 'info':
      return _renderSystem(msg, caps);
    case 'error':
    case 'fatal':
      return _renderError(msg, caps);
    case 'tool':
    case 'tool-call':
    case 'tool_call':
    case 'toolcall':
      return _renderToolCall(msg, caps);
    case 'failover':
    case 'fallback':
    case 'model-switch':
      return _renderFailover(msg, caps);
    default:
      if (msg.tool || msg.action || msg.name) return _renderToolCall(msg, caps);
      return _lines(msg.content);
  }
}

class MessageRenderer {
  render(msg, capabilities) {
    return render(msg, capabilities);
  }
}

module.exports = {
  MESSAGE_TYPES,
  MessageRenderer,
  render,
  _statusMark,
};
