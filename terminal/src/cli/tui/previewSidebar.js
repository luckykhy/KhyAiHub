'use strict';

/**
 * previewSidebar — pure line builder + fixed-width layout for the PreviewLayout
 * process sidebar.
 *
 * Layout (user spec): fixed ~28–32 cols (30 here); outer width adds the single
 * left border column. Narrow terminals default-collapse to the one-line summary
 * shown in Topbar. Every row is display-width clipped (CJK=2) so Ink never
 * wraps a row into fragments / horizontal scroll.
 *
 * Content = process steps + notification count + work directory. Global state
 * (model / context / permission / turn elapsed) lives only in FooterBar.
 */

const { cjkWidth, truncateCjk, fitLineLeftRight, wrapCjk } = require('./wrapCjk');
const { spinnerFrame, formatDuration } = require('./processSteps');

const MIN_W = 28;
const MAX_W = 32;
const SIDEBAR_W = 30;
const PADDING_COLS = 4; // left padding 2 + right padding 2
const BORDER_COLS = 1; // vertical border line, counted separately
const NARROW_DEFAULT_COLS = 100;
const NARROW_FORCE_COLLAPSE_COLS = 80;
const HYSTERESIS_COLS = 4;
// Legacy aliases kept for older imports/tests.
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

function resolveSidebarLayout(cols, contentArg, optsArg) {
  const { opts, contentW: parsedContentW } = _resolveOpts(contentArg, optsArg);
  const total = Math.floor(Number(cols) || 0);
  const contentW = Number.isFinite(parsedContentW) && parsedContentW > 0 ? parsedContentW : MIN_W;
  const defaultCollapsed = total <= 0 || total < NARROW_DEFAULT_COLS;
  const forceNarrow = total > 0 && total < NARROW_FORCE_COLLAPSE_COLS;
  let collapsed;
  if (forceNarrow) collapsed = true;
  else if (opts.userCollapsed != null) collapsed = !!opts.userCollapsed;
  else if (opts.expanded != null) collapsed = !opts.expanded;
  else collapsed = defaultCollapsed;
  const sidebarW = total > 0 ? Math.max(1, Math.min(SIDEBAR_W, Math.max(1, total - 20))) : 0;
  const contentWidth = Math.max(0, sidebarW - PADDING_COLS);
  return {
    total,
    minW: MIN_W,
    maxW: MAX_W,
    fixedWidth: SIDEBAR_W,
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

function stabilizeSidebarLayout(prev, cols, contentW, opts = {}) {
  const total = Math.floor(Number(cols) || 0);
  const nextContentW = Math.max(0, Math.floor(Number(contentW) || 0));
  const prevValid =
    prev && typeof prev === 'object' && Number(prev.total) === total && Number.isFinite(Number(prev.contentW));
  const recomputed = !prevValid || total !== Number(prev && prev.total);
  const layout = resolveSidebarLayout(cols, nextContentW, opts);
  return { ...layout, contentW: nextContentW, appliedContentW: nextContentW, recomputed };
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
  return formatDuration(ms);
}

function _tailFit(text, maxCols) {
  const s = String(text == null ? '' : text);
  const limit = Math.max(1, Math.floor(Number(maxCols) || 1));
  if (cjkWidth(s) <= limit) return s;
  const budget = Math.max(0, limit - 1);
  const cps = Array.from(s);
  let out = '';
  let w = 0;
  for (let i = cps.length - 1; i >= 0; i -= 1) {
    const cw = cjkWidth(cps[i]);
    if (w + cw > budget) break;
    out = cps[i] + out;
    w += cw;
  }
  return '…' + out;
}

function _processOf(data = {}) {
  const p = data.process && typeof data.process === 'object' ? data.process : null;
  if (p) {
    return {
      steps: Array.isArray(p.steps) ? p.steps : [],
      stages: Array.isArray(p.stages) ? p.stages : null,
      running: !!p.running,
      statusLabel: p.statusLabel || (p.running ? '进行中' : '已完成'),
      statusIcon: p.statusIcon || '',
      totalMs: Number(p.totalMs) || 0,
    };
  }
  return {
    steps: Array.isArray(data.processSteps) ? data.processSteps : [],
    running: !!data.processRunning,
    statusLabel:
      data.turnStatusLabel || (data.processRunning ? '进行中' : data.processSteps ? '已完成' : '待命中'),
    statusIcon: '',
    totalMs: Number(data.turnDurationMs) || 0,
  };
}

function _notificationCount(data = {}) {
  let notifications = Array.isArray(data.notifications) ? data.notifications : [];
  try {
    notifications = notifications.filter((n) =>
      require('./notificationPolicy').isUserActionableNotification(n)
    );
  } catch {
    /* policy leaf missing -> keep list */
  }
  return notifications.length;
}

function _fitHeader(left, right, contentWidth) {
  return fitLineLeftRight(left, right || '', contentWidth).replace(/\s+$/, '');
}

function _wrapTitleLines(title, width) {
  const cap = Math.max(4, Math.floor(Number(width) || 4));
  const flat = String(title == null ? '' : title).replace(/\s+/g, ' ').trim();
  if (!flat) return [];
  const wrapped = wrapCjk(flat, cap);
  if (wrapped.length <= 2) return wrapped;
  return [wrapped[0], truncateCjk(`${wrapped[1]}…`, cap)];
}

function _stepTitleLines(title, contentWidth) {
  const prefix = '  ';
  const width = Math.max(4, contentWidth - cjkWidth(prefix));
  return _wrapTitleLines(title, width).map((line) => prefix + line);
}

function _buildProcessLines(data = {}, contentWidth, now) {
  const proc = _processOf(data);
  const steps = Array.isArray(proc.steps) ? proc.steps : [];
  const lines = [];
  const label = proc.statusLabel || (proc.running ? '进行中' : steps.length ? '已完成' : '待命中');
  const left = `过程 ${steps.length} 步 · ${label}`;
  const right = _fmtDuration(proc.totalMs) || (steps.length ? '—' : '');
  lines.push({
    text: _fitHeader(left, right, contentWidth),
    color: proc.running ? '#58a6ff' : '#9da7b3',
    bold: true,
    section: 'process-header',
  });
  if (steps.length === 0) {
    lines.push({
      text: truncateCjk('· 暂无步骤', contentWidth),
      color: '#8b949e',
      dim: true,
      section: 'process',
    });
    return lines;
  }
  // 右栏按阶段聚合（Clarifying / Thinking / Tool / Answering），不再逐步复述
  // 主视图的步骤清单；主视图保留可折叠详情。
  let stages = Array.isArray(proc.stages) ? proc.stages : null;
  if (!stages) {
    try {
      stages = require('./processSteps').summarizeStages(steps);
    } catch {
      stages = [];
    }
  }
  if (!Array.isArray(stages) || stages.length === 0) {
    stages = [{ type: 'Thinking', status: proc.running ? 'running' : 'done', running: !!proc.running, durationMs: 0, count: steps.length }];
  }
  for (const stage of stages) {
    const type = String(stage.type || 'Thinking');
    const active = !!stage.running;
    const error = String(stage.status || '').toLowerCase() === 'error';
    const glyph = error ? '✗' : active ? spinnerFrame(now) : '✓';
    const count = Number(stage.count) > 1 ? ` ×${stage.count}` : '';
    const headLeft = `${glyph} ${type}${count}`;
    const dur = _fmtDuration(stage.durationMs) || '—';
    const headColor = error ? '#f85149' : active ? '#58a6ff' : '#8b949e';
    lines.push({
      text: _fitHeader(headLeft, dur, contentWidth),
      color: headColor,
      bold: active,
      dim: !active && !error,
      section: 'process',
    });
  }
  return lines;
}

function _buildFooterLines(data = {}, contentWidth) {
  const lines = [];
  const count = _notificationCount(data);
  lines.push({
    text: '─'.repeat(contentWidth),
    color: '#3b434d',
    dim: true,
    section: 'footer',
  });
  lines.push({
    text: truncateCjk(`通知 ${count} 条`, contentWidth),
    color: '#9da7b3',
    dim: count === 0,
    section: 'footer',
  });
  const workDir = typeof data.workDir === 'string' ? data.workDir.trim() : '';
  if (workDir) {
    const label = '目录 ';
    const budget = Math.max(1, contentWidth - cjkWidth(label));
    lines.push({
      text: truncateCjk(label + _tailFit(workDir, budget), contentWidth),
      color: '#8b949e',
      dim: true,
      section: 'footer',
    });
  }
  return lines;
}

function measureSidebarDemand(data = {}, cols = 160) {
  const total = Math.floor(Number(cols) || 160);
  const cap = Math.max(1, MAX_W - PADDING_COLS);
  const processLines = _buildProcessLines(data, cap, Number(data.now) || 0);
  const footerLines = _buildFooterLines(data, cap);
  let maxLineWidth = 0;
  for (const ln of [...processLines, ...footerLines]) {
    maxLineWidth = Math.max(maxLineWidth, cjkWidth(ln.text));
  }
  return {
    maxLineWidth,
    contentW: maxLineWidth + PADDING_COLS,
    maxW: Math.min(MAX_W, Math.max(MIN_W, Math.floor(total * 0.3))),
  };
}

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
  const now = Number(data.now) || 0;
  const processLines = _buildProcessLines(data, contentWidth, now);
  const footerLines = _buildFooterLines(data, contentWidth);
  const headerLineCount = processLines.filter((l) => l.section === 'process-header').length;
  return {
    lines: [...processLines, ...footerLines],
    layout,
    processLineCount: processLines.length,
    headerLineCount,
    stepLineCount: processLines.length - headerLineCount,
    footerLineCount: footerLines.length,
  };
}

/** Single-line top summary used when the sidebar is collapsed. */
function buildSidebarSummary(data = {}, maxCols = 120) {
  const proc = _processOf(data);
  const steps = Array.isArray(proc.steps) ? proc.steps : [];
  const label = proc.statusLabel || (proc.running ? '进行中' : steps.length ? '已完成' : '待命中');
  const dur = _fmtDuration(proc.totalMs) || (steps.length ? '—' : '');
  const state = dur ? `${label} ${dur}` : label;
  const count = _notificationCount(data);
  return truncateCjk(`过程 ${steps.length} 步 · ${state} │ 通知 ${count} 条`, maxCols);
}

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
  SIDEBAR_W,
  PADDING_COLS,
  BORDER_COLS,
  NARROW_DEFAULT_COLS,
  NARROW_COLLAPSE_COLS: NARROW_DEFAULT_COLS,
  NARROW_FORCE_COLLAPSE_COLS,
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
  _processOf,
  _notificationCount,
};
