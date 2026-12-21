'use strict';

/**
 * previewSidebar — pure adaptive sidebar layout for PreviewLayout.
 *
 * Width (user spec, replacement of the old fixed 28% ratio):
 *   contentW = max(display width of every sidebar row) + 4 columns padding
 *   minW     = 28  (content+padding; below this the sidebar should collapse)
 *   maxW     = min(48, floor(terminalCols * 0.3))
 *   sidebarW = clamp(contentW, minW, maxW)   (upper bound wins on narrow cols)
 *   outerW   = sidebarW + 1                  (the vertical border is separate)
 *   mainCols = terminalCols - sidebarW - 1   == terminalCols - outerW
 *
 * Terminal cols < 100 default to collapsed (Tab opens). Width changes only
 * when contentW moves by more than 4 columns (hysteresis, avoid jitter).
 * Every row is clipped by display-width (string-width; CJK=2) so Ink never
 * hard-wraps a row into fragments.
 */

const { cjkWidth, truncateCjk, padCjk } = require('./wrapCjk');

const MIN_W = 28;
const MAX_W = 48;
const MAX_RATIO = 0.3;
const PADDING_COLS = 4; // left padding 2 + right padding 2
const BORDER_COLS = 1; // vertical border line, counted separately in mainCols
const NARROW_DEFAULT_COLS = 100;
const MODEL_MAX_COLS = 24;
const PERM_MAX_COLS = 6;
const LABEL_WIDTH = 8;
const HYSTERESIS_COLS = 4;

// Legacy names kept as aliases for older imports/tests.
const MIN_COLS = MIN_W;
const CHROME_COLS = PADDING_COLS;

function _resolveOpts(contentArg, optsArg) {
  const opts = contentArg && typeof contentArg === 'object' ? contentArg : optsArg || {};
  const contentW =
    typeof contentArg === 'number'
      ? contentArg
      : Number.isFinite(Number(opts.contentW))
        ? Number(opts.contentW)
        : NaN;
  return { opts, contentW };
}

/**
 * Resolve sidebar width from terminal cols and measured content demand.
 * Backward compatible call shapes:
 *   resolveSidebarLayout(cols)
 *   resolveSidebarLayout(cols, contentW)
 *   resolveSidebarLayout(cols, { contentW, userCollapsed/expanded })
 */
function resolveSidebarLayout(cols, contentArg, optsArg) {
  const { opts, contentW: parsedContentW } = _resolveOpts(contentArg, optsArg);
  const total = Math.floor(Number(cols) || 0);
  const maxW = total > 0 ? Math.min(MAX_W, Math.floor(total * MAX_RATIO)) : 0;
  const contentW = Number.isFinite(parsedContentW) && parsedContentW > 0 ? parsedContentW : MIN_W;
  const clamped = Math.max(MIN_W, Math.min(contentW, maxW));
  // Narrow edge: maxW can be below minW (e.g. 80 cols -> maxW 24). The upper
  // bound wins so main stays >= 65% if the user explicitly opens the sidebar.
  const sidebarW = total > 0 ? Math.max(1, Math.min(Math.max(1, maxW), clamped)) : 0;
  const defaultCollapsed = total <= 0 || total < NARROW_DEFAULT_COLS;
  let collapsed;
  if (opts.userCollapsed != null) collapsed = !!opts.userCollapsed;
  else if (opts.expanded != null) collapsed = !opts.expanded;
  else collapsed = defaultCollapsed;
  const contentWidth = Math.max(0, sidebarW - PADDING_COLS);
  return {
    total,
    minW: MIN_W,
    maxW,
    contentW,
    appliedContentW: contentW,
    sidebarW,
    contentWidth,
    outerWidth: sidebarW > 0 ? sidebarW + BORDER_COLS : 0,
    borderCols: BORDER_COLS,
    paddingCols: PADDING_COLS,
    defaultCollapsed,
    collapsed,
    recomputed: true,
  };
}

/**
 * Apply the >4 column hysteresis: keep the previous width when contentW moves
 * by <=4 columns on the same terminal size; recompute on resize or larger
 * content changes.
 */
function stabilizeSidebarLayout(prev, cols, contentW, opts = {}) {
  const total = Math.floor(Number(cols) || 0);
  const nextContentW = Math.max(0, Math.floor(Number(contentW) || 0));
  const prevValid =
    prev && typeof prev === 'object' && Number(prev.total) === total && Number.isFinite(Number(prev.contentW));
  const recomputed = !prevValid || Math.abs(nextContentW - Number(prev.contentW)) > HYSTERESIS_COLS;
  const appliedContentW = recomputed ? nextContentW : Number(prev.contentW);
  const layout = resolveSidebarLayout(cols, appliedContentW, opts);
  return { ...layout, contentW: nextContentW, appliedContentW, recomputed };
}

function _fmtTokens(n) {
  const v = Number(n) || 0;
  try {
    const f = require('../ccFormat').ccFormatTokens;
    if (typeof f === 'function') return f(v);
  } catch {
    /* fall through */
  }
  return v >= 1000 ? `${Math.round(v / 1000)}k` : String(v);
}

function _fmtDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 60000) return `${(n / 1000).toFixed(1)}s`;
  const total = Math.round(n / 1000);
  return `${Math.floor(total / 60)}m ${total % 60}s`;
}

function _leftTail(text, cap) {
  const s = String(text == null ? '' : text);
  const limit = Math.max(1, Math.floor(Number(cap) || 1));
  if (cjkWidth(s) <= limit) return s;
  const budget = Math.max(0, limit - 1);
  const cps = Array.from(s);
  let out = '';
  let w = 0;
  for (let i = cps.length - 1; i >= 0; i--) {
    const cw = cjkWidth(cps[i]);
    if (w + cw > budget) break;
    out = cps[i] + out;
    w += cw;
  }
  return '…' + out;
}

function _tailFit(text, maxCols) {
  return _leftTail(text, maxCols);
}

function _dropProvider(label) {
  const s = String(label || '');
  const slash = s.lastIndexOf('/');
  if (slash >= 0 && slash < s.length - 1) return s.slice(slash + 1);
  const colon = s.lastIndexOf(':');
  if (colon >= 0 && colon < s.length - 1) return s.slice(colon + 1);
  return s;
}

function _modelValue(model, effort) {
  const raw = String(model == null ? '' : model).trim();
  let label = raw || '—';
  try {
    const f = require('../ccModelName').formatModelLabel;
    if (typeof f === 'function') {
      const friendly = f(raw);
      if (friendly && friendly !== raw) label = friendly;
    }
  } catch {
    /* keep raw */
  }
  const effortLabels = { max: '最大', xhigh: '超高', high: '高', medium: '中', low: '低', minimal: '最小' };
  const e = effortLabels[String(effort || '').toLowerCase()] || String(effort || '');
  const suffix = e ? ` · ${e}` : '';
  const cap = MODEL_MAX_COLS;
  if (cjkWidth(label + suffix) <= cap) return label + suffix;
  // Over 24 cols: omit provider prefix first, keep the model-name tail.
  const tail = _dropProvider(label);
  if (tail !== label && cjkWidth(tail + suffix) <= cap) return tail + suffix;
  const suffixW = cjkWidth(suffix);
  const modelBudget = Math.max(1, cap - suffixW);
  return _leftTail(tail, modelBudget) + suffix;
}

function _modelLabel(model, effort) {
  return _modelValue(model, effort);
}

function _permLabel(mode, pendingPermission) {
  const m = String(mode || '').toLowerCase();
  if (m === 'bypass' || m === 'yolo') return 'YOLO';
  if (m === 'acceptedits') return '接受编辑';
  if (m === 'plan') return '规划';
  if (m === 'redpass') return '红队';
  if (m === 'default' || !m) return pendingPermission ? '询问中' : '询问';
  return pendingPermission ? '询问中' : '询问';
}

function _contextValue(data) {
  const used = Number(data.contextTokens) || 0;
  const limit = Number(data.contextLimit) || 0;
  if (!limit) return '—';
  // Fixed format per spec: "14.1k / 1m" (never wraps).
  return `${_fmtTokens(used)} / ${_fmtTokens(limit)}`;
}

function _turnValue(data) {
  const steps = Number(data.turnSteps) || 0;
  const dur = _fmtDuration(data.turnDurationMs);
  if (!steps && !dur) return '—';
  return [steps ? `${steps} 步` : '', dur].filter(Boolean).join(' · ');
}

function _permValue(data) {
  const pending =
    data.pendingPermission === true || String(data.taskStatus || '') === 'waiting_permission';
  return truncateCjk(_permLabel(data.permissionMode, pending), PERM_MAX_COLS);
}

function _fieldValue(data, key) {
  if (key === 'model') return _modelValue(data.model, data.effort);
  if (key === 'context') return _contextValue(data);
  if (key === 'turn') return _turnValue(data);
  if (key === 'permission') return _permValue(data);
  return '';
}

function _labelPrefix(label) {
  return `${label}${' '.repeat(Math.max(1, LABEL_WIDTH - cjkWidth(label)))}`;
}

function _field(label, value, contentWidth) {
  const prefix = _labelPrefix(label);
  const budget = Math.max(1, contentWidth - cjkWidth(prefix));
  return truncateCjk(prefix + truncateCjk(value, budget), contentWidth);
}

function _buildRawLines(data, cap, includeWorkDir) {
  const lines = [];
  const push = (text, extra) => lines.push({ text: truncateCjk(text, cap), ...(extra || {}) });
  push(_field('模型', _modelValue(data.model, data.effort), cap), { color: '#c9d1d9' });
  push(_field('上下文', _contextValue(data), cap), { color: '#c9d1d9' });
  push(_field('本轮', _turnValue(data), cap), { color: '#c9d1d9' });
  const permColor = String(data.permissionMode || '').toLowerCase() === 'bypass' ? '#f85149' : '#d29922';
  push(_field('权限', _permValue(data), cap), {
    color: permColor,
    bold: String(data.permissionMode || '').toLowerCase() === 'bypass',
  });
  const todos = Array.isArray(data.todos) ? data.todos : [];
  if (todos.length > 0) {
    push('', {});
    push(`待办 (${todos.length})`, { color: '#9da7b3' });
    for (const todo of todos.slice(0, 8)) {
      const mark = todo.done ? '✓' : todo.running ? '→' : '○';
      push(`  ${mark} ${String(todo.text || todo)}`, {
        color: todo.done ? '#3fb950' : todo.running ? '#58a6ff' : '#9da7b3',
      });
    }
    if (todos.length > 8) push(`  …还有 ${todos.length - 8} 条待办`, { color: '#9da7b3' });
  }
  let notifications = Array.isArray(data.notifications) ? data.notifications : [];
  try {
    const policy = require('./notificationPolicy');
    notifications = notifications.filter((n) => policy.isUserActionableNotification(n));
  } catch {
    /* policy leaf missing -> keep list */
  }
  try {
    notifications = require('./notificationDisplay').arrangeNotifications(notifications);
  } catch {
    /* display ordering leaf missing -> keep insertion order */
  }
  if (notifications.length > 0) {
    push('', {});
    push(`通知 ${notifications.length} 条`, { color: '#9da7b3' });
    for (const n of notifications.slice(0, 6)) {
      const title = String((n && (n.title || n.type)) || '').trim();
      push(`• ${title}`, { color: '#c9d1d9' });
      const detail = String((n && n.detail) || '').replace(/\s+/g, ' ').trim();
      if (detail && detail !== title) push(`  ${detail}`, { color: '#9da7b3' });
    }
  }
  const tools = Array.isArray(data.tools) ? data.tools : [];
  if (tools.length > 0) {
    push('', {});
    push(`工具 ${tools.length}`, { color: '#9da7b3' });
    for (const tool of tools.slice(0, 6)) {
      const icon = tool.error ? '✗' : tool.running ? '●' : '✓';
      push(`  ${icon} ${String(tool.name || 'tool')}`, {
        color: tool.error ? '#f85149' : tool.running ? '#58a6ff' : '#3fb950',
      });
    }
  }
  if (Number(data.queueLen) > 0) push(`队列 ${Number(data.queueLen)} 条`, { color: '#c9d1d9' });
  const ledger = data.processLedger;
  if (ledger && Array.isArray(ledger.records) && ledger.records.length > 0) {
    const total = ledger.records.reduce((s, r) => s + (Number(r.count) || 1), 0);
    push(`过程 ${total} 步`, { color: '#9da7b3' });
  }
  if (includeWorkDir && data.workDir) {
    push('', {});
    const max = Math.max(1, cap - 3);
    push(_tailFit(String(data.workDir), max), { color: '#9da7b3' });
  }
  return lines;
}

/** Measure content demand: max row width (string-width) + 4 padding columns. */
function measureSidebarDemand(data = {}, cols = 160) {
  const total = Math.floor(Number(cols) || 160);
  const maxW = Math.min(MAX_W, Math.floor(total * MAX_RATIO));
  const cap = Math.max(1, maxW - PADDING_COLS);
  const raw = _buildRawLines(data, cap, false);
  let maxLineWidth = 0;
  for (const ln of raw) maxLineWidth = Math.max(maxLineWidth, cjkWidth(ln.text));
  return {
    maxLineWidth,
    contentW: maxLineWidth + PADDING_COLS,
    maxW,
  };
}

/**
 * Build fixed-order sidebar lines using the adaptive width.
 * Returns `{ lines, layout }` where `lines` are already clipped to the inner
 * content width (sidebarW - 4) and `layout` carries sidebarW/outerWidth etc.
 */
function buildPreviewSidebarLines(data = {}, opts = {}) {
  const totalCols = Number(data.totalCols || data.terminalCols) > 0
    ? Number(data.totalCols || data.terminalCols)
    : 160;
  let layout = data.layout && Number(data.layout.sidebarW) > 0 ? data.layout : null;
  if (!layout) {
    const demand = measureSidebarDemand(data, totalCols);
    layout = opts.prev
      ? stabilizeSidebarLayout(opts.prev, totalCols, demand.contentW, {
          userCollapsed: data.userCollapsed,
        })
      : resolveSidebarLayout(totalCols, demand.contentW, { userCollapsed: data.userCollapsed });
  }
  const contentWidth = Number(data.contentWidth) > 0
    ? Math.floor(Number(data.contentWidth))
    : Math.max(1, layout.contentWidth || layout.sidebarW - PADDING_COLS);
  const lines = _buildRawLines(data, contentWidth, false);
  if (data.workDir) {
    lines.push({ text: '' });
    lines.push({ text: _tailFit(String(data.workDir), Math.max(1, contentWidth - 3)), color: '#9da7b3' });
  }
  return { lines, layout };
}

/** Single-line top summary used when the sidebar is collapsed. */
function buildSidebarSummary(data = {}, maxCols = 120) {
  const parts = [
    `模型 ${_modelValue(data.model, data.effort)}`,
    `上下文 ${_contextValue(data)}`,
    `本轮 ${_turnValue(data)}`,
    `权限 ${_permValue(data)}`,
  ];
  return truncateCjk(parts.join(' │ '), maxCols);
}

/** Resolve PreviewLayout mode (same env override + capability bit as App). */
function resolvePreviewMode(cols, env = process.env) {
  const v = String((env && env.KHY_PREVIEW_LAYOUT) || '').trim().toLowerCase();
  if (v === '0' || v === 'false' || v === 'off' || v === 'no') return false;
  if (v === '1' || v === 'true' || v === 'on' || v === 'yes') return true;
  const n = Number(cols) > 0 ? Number(cols) : 80;
  try {
    const caps = require('../capabilities').detectCapabilities({
      env,
      stdout: { isTTY: true, columns: n },
      stdin: process.stdin,
    });
    return caps.wide || n >= 80;
  } catch {
    return n >= 80;
  }
}

module.exports = {
  MIN_W,
  MAX_W,
  MAX_RATIO,
  PADDING_COLS,
  BORDER_COLS,
  NARROW_DEFAULT_COLS,
  MODEL_MAX_COLS,
  PERM_MAX_COLS,
  HYSTERESIS_COLS,
  MIN_COLS,
  CHROME_COLS,
  resolveSidebarLayout,
  stabilizeSidebarLayout,
  measureSidebarDemand,
  resolvePreviewMode,
  buildPreviewSidebarLines,
  buildSidebarSummary,
  _tailFit,
  _fmtTokens,
  _fmtDuration,
  _modelValue,
  _contextValue,
  _permValue,
  padCjk,
};
