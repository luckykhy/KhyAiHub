'use strict';

/**
 * viewportMetrics — pure viewport/scrollbar math for the TUI history pane.
 *
 * The live state stays offset-from-top with a `null` sticky sentinel (Viewport
 * contract). This leaf derives the user-facing `scrollOffset` (0 = pinned to
 * the bottom) plus the scrollbar geometry from that single state so the
 * progress bar, the paused-follow hint and keyboard scrolling cannot drift.
 */

function _int(v, dflt = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : dflt;
}

function _clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

/** Visible content rows inside a box of `height` (indicator row included). */
function viewportContentRows(height, totalLines, showIndicator = true) {
  const h = Math.max(1, Math.floor(Number(height) || 1));
  const t = Math.max(0, Math.floor(Number(totalLines) || 0));
  if (showIndicator === false || t <= h) {
    return h;
  }
  return Math.max(1, h - 1);
}

/** Sticky-null aware offset-from-top resolution (mirrors Viewport.resolveViewportOffset). */
function resolveFromTop(scroll, visibleLines, totalLines) {
  const vh = Math.max(1, _int(visibleLines, 1));
  const total = Math.max(0, _int(totalLines, 0));
  const maxOffset = Math.max(0, total - vh);
  if (scroll === null || scroll === undefined) {
    return maxOffset;
  }
  const n = Number(scroll);
  if (!Number.isFinite(n) || n < 0) {
    return maxOffset;
  }
  return _clamp(Math.floor(n), 0, maxOffset);
}

/**
 * Metrics for a numeric `scrollOffset` (distance in lines from the bottom,
 * 0 = bottom). `percent` is the distance from the top, so 0% = top, 100% = bottom.
 */
function computeMetrics({ scrollOffset = 0, totalLines = 0, visibleLines = 1 } = {}) {
  const total = Math.max(0, _int(totalLines, 0));
  const visible = Math.max(1, _int(visibleLines, 1));
  const maxOffset = Math.max(0, total - visible);
  const offset = _clamp(_int(scrollOffset, 0), 0, maxOffset);
  const fromTop = maxOffset - offset;
  const canScroll = maxOffset > 0;
  const percent = canScroll ? Math.round((fromTop / maxOffset) * 100) : 100;
  return {
    totalLines: total,
    visibleLines: visible,
    maxOffset,
    scrollOffset: offset,
    fromTop,
    topLine: fromTop,
    endLine: Math.min(total, fromTop + visible),
    canScroll,
    pausedFollow: offset > 0,
    percent,
    label: `${percent}%`,
  };
}

/**
 * Derive the metrics from the live Viewport state (`scroll` = null sticky or
 * offset-from-top) and the box height.
 */
function metricsFromScroll({ scroll = null, height = 10, totalLines = 0, showIndicator = true } = {}) {
  const total = Math.max(0, _int(totalLines, 0));
  const visibleLines = viewportContentRows(height, total, showIndicator);
  const fromTop = resolveFromTop(scroll, visibleLines, total);
  const maxOffset = Math.max(0, total - visibleLines);
  const scrollOffset = maxOffset - fromTop;
  return computeMetrics({ scrollOffset, totalLines: total, visibleLines });
}

function _normalizeAction(action) {
  if (typeof action !== 'string') return null;
  const bare = action.startsWith('scroll:') ? action.slice(7) : action;
  return [
    'lineUp',
    'lineDown',
    'halfPageUp',
    'halfPageDown',
    'fullPageUp',
    'fullPageDown',
    'top',
    'bottom',
  ].includes(bare)
    ? bare
    : null;
}

/**
 * Apply a scroll action in `scrollOffset` (distance-from-bottom) space.
 * Keys follow less/scrollActions conventions: `lineUp` moves toward older lines
 * (offset grows), `bottom` returns to 0 (sticky follow resumes).
 */
function applyScrollOffsetAction(action, state = {}) {
  const m = computeMetrics(state);
  const name = _normalizeAction(action);
  if (!name) return m;
  const half = Math.max(1, Math.floor(m.visibleLines / 2));
  const full = Math.max(1, m.visibleLines);
  let next = m.scrollOffset;
  switch (name) {
    case 'lineUp':
      next = m.scrollOffset + 1;
      break;
    case 'lineDown':
      next = m.scrollOffset - 1;
      break;
    case 'halfPageUp':
      next = m.scrollOffset + half;
      break;
    case 'halfPageDown':
      next = m.scrollOffset - half;
      break;
    case 'fullPageUp':
      next = m.scrollOffset + full;
      break;
    case 'fullPageDown':
      next = m.scrollOffset - full;
      break;
    case 'top':
      next = m.maxOffset;
      break;
    case 'bottom':
      next = 0;
      break;
    default:
      next = m.scrollOffset;
  }
  return computeMetrics({
    scrollOffset: next,
    totalLines: m.totalLines,
    visibleLines: m.visibleLines,
  });
}

/** Keyboard key → viewport scroll action (pure; shared by App key dispatch). */
function resolveViewportKeyAction(key, input) {
  const k = key && typeof key === 'object' ? key : {};
  if (k.pageUp) return 'halfPageUp';
  if (k.pageDown) return 'halfPageDown';
  if (k.ctrl && input === 'u') return 'halfPageUp';
  if (k.ctrl && input === 'd') return 'halfPageDown';
  if (k.shift && k.upArrow) return 'lineUp';
  if (k.shift && k.downArrow) return 'lineDown';
  return null;
}

/**
 * Build the vertical scrollbar cells for a column of `height` rows.
 * - total <= visible: all gray track, no thumb
 * - otherwise: ▲/▼ endpoints, thumb length = max(1, round(height * visible / total)),
 *   anchored by the viewport's distance from the top.
 */
function buildScrollbarCells({ totalLines = 0, visibleLines = 1, scrollOffset = 0, height = 10 } = {}) {
  const m = computeMetrics({ scrollOffset, totalLines, visibleLines });
  const h = Math.max(1, _int(height, 1));
  const rows = [];
  if (!m.canScroll) {
    for (let i = 0; i < h; i++) rows.push({ char: '│', color: 'gray' });
    return { ...m, rows, thumbLen: 0, thumbStart: 0 };
  }
  const ratioFromTop = m.fromTop / m.maxOffset;
  // Reserve the top/bottom arrow rows so the thumb is never hidden by them.
  const hasArrows = h >= 3;
  const trackH = hasArrows ? h - 2 : h;
  const thumbLen = _clamp(
    Math.round((trackH * m.visibleLines) / Math.max(1, m.totalLines)),
    1,
    trackH
  );
  const thumbStart = _clamp(
    Math.round((trackH - thumbLen) * ratioFromTop),
    0,
    trackH - thumbLen
  );
  if (hasArrows) {
    rows.push({ char: '▲', color: '#58a6ff' });
  }
  for (let i = 0; i < trackH; i++) {
    const isThumb = i >= thumbStart && i < thumbStart + thumbLen;
    rows.push({ char: isThumb ? '█' : '│', color: isThumb ? '#58a6ff' : 'gray' });
  }
  if (hasArrows) {
    rows.push({ char: '▼', color: '#58a6ff' });
  }
  return { ...m, rows, thumbLen, thumbStart: thumbStart + (hasArrows ? 1 : 0), trackH };
}

module.exports = {
  viewportContentRows,
  resolveFromTop,
  computeMetrics,
  metricsFromScroll,
  applyScrollOffsetAction,
  resolveViewportKeyAction,
  buildScrollbarCells,
};
