'use strict';

/**
 * tuiConfig — user TUI preferences from `~/.khyquant/tui.json` (DESIGN-ARCH-102 H7 / P2).
 *
 * New user preferences MUST live here, not as new `KHY_*` env gates. The loader
 * is fail-soft: missing/corrupt file → all-defaults, so a bad config can never
 * break startup. Currently two groups:
 *   sidebar: { width: 'auto'|'narrow'|'wide', tab: 'tasks', minCols: 120 }
 * (the 3-param convergence of 102 §4.7 — the old 10+ `KHY_SIDEBAR_*` knobs).
 *   perf:    { tier: 'auto'|'full'|'lean'|'minimal' } — override the static
 * hardware tier ([DESIGN-PERF-007] T1; 'auto' = 静态定档). The tier names are
 * validated via services/perfTier.normalizeTier (single source).
 */

const os = require('os');
const path = require('path');
const fs = require('fs');

const DEFAULTS = Object.freeze({
  sidebar: Object.freeze({
    width: 'auto', // 'auto' | 'narrow' | 'wide'
    tab: 'tasks', // 默认落在任务段
    minCols: 120, // 唯一看板显隐阈值(死区由 R1-2 带宽模型内置)
  }),
  perf: Object.freeze({
    tier: 'auto', // 'auto' = 静态定档；其余为显式覆盖（见 services/perfTier）
  }),
  appearance: Object.freeze({
    // 'normal' | 'high' —— 深色终端下正文/次要文字对比度（见 theme/tuiPalette）。
    contrast: 'normal',
  }),
});

function configPath() {
  // Portable/standalone installs use ~/.khyquant; project-local would be .khy/
  // but user prefs are per-user, so home is the home.
  return path.join(os.homedir(), '.khyquant', 'tui.json');
}

/**
 * @returns {{sidebar: {width:string, tab:string, minCols:number}, perf: {tier:string}}}
 *   merged over DEFAULTS. Never throws.
 */
function loadTuiConfig() {
  const out = JSON.parse(JSON.stringify(DEFAULTS));
  try {
    const raw = fs.readFileSync(configPath(), 'utf8');
    const data = JSON.parse(raw);
    if (data && typeof data === 'object' && data.sidebar && typeof data.sidebar === 'object') {
      const s = data.sidebar;
      if (s.width === 'narrow' || s.width === 'wide' || s.width === 'auto') {
        out.sidebar.width = s.width;
      }
      if (typeof s.tab === 'string' && s.tab) {
        out.sidebar.tab = s.tab;
      }
      const mc = Number(s.minCols);
      if (Number.isFinite(mc) && mc > 0) {
        out.sidebar.minCols = Math.round(mc);
      }
    }
    if (data && typeof data === 'object' && data.perf && typeof data.perf === 'object') {
      try {
        // 档位名的合法集在 services/perfTier（唯一定档处），这里只做校验。
        const { normalizeTier } = require('../../../../core/runtime/node/backend/src/services/perfTier');
        const t = normalizeTier(data.perf.tier);
        if (t) out.perf.tier = t;
      } catch {
        /* 叶子不可用 → 保持 auto（fail-soft） */
      }
    }
    if (data && typeof data === 'object' && data.appearance && typeof data.appearance === 'object') {
      const c = String(data.appearance.contrast || '').trim().toLowerCase();
      if (c === 'normal' || c === 'high') {
        out.appearance.contrast = c;
      }
    }
  } catch {
    /* missing / corrupt → defaults (fail-soft by design) */
  }
  return out;
}

/**
 * Resolve the kanban width: 'auto' = `clamp(round(cols×0.16),24,36)` via
 * sidebarLayout.sidebarWidth (the single source, 102 §4.2); 'narrow'/'wide' pin
 * the min/max ends of that clamp.
 * @param {number} cols
 * @returns {number}
 */
function sidebarWidthFor(cols, config = loadTuiConfig()) {
  const c = config && config.sidebar ? config.sidebar : DEFAULTS.sidebar;
  const w = c.width;
  try {
    const sb = require('./sidebarLayout');
    const base = sb.sidebarWidth(cols);
    if (w === 'narrow') {
      return 24;
    }
    if (w === 'wide') {
      return 36;
    }
    return base;
  } catch {
    return Math.max(24, Math.min(36, Math.round((Number(cols) || 0) * 0.16)));
  }
}

/**
 * 持久化对比度设置（`/theme normal|high`）。保留文件里其它字段，只改 appearance.contrast。
 * @returns {boolean} 写入成功与否
 */
function setContrast(contrast) {
  const c = String(contrast || '').trim().toLowerCase();
  if (c !== 'normal' && c !== 'high') {
    return false;
  }
  try {
    const p = configPath();
    let data = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        data = parsed;
      }
    } catch {
      /* missing / corrupt → 重建 */
    }
    data.appearance = Object.assign(
      {},
      data.appearance && typeof data.appearance === 'object' ? data.appearance : {},
      { contrast: c }
    );
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(data, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}

module.exports = { loadTuiConfig, sidebarWidthFor, setContrast, DEFAULTS, configPath };
