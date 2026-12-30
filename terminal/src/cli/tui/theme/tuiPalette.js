'use strict';

/**
 * tuiPalette — Ink TUI 前景/对比度色板（tui.json `appearance.contrast` 的唯一消费点）。
 *
 * 旧组件大量硬编码 `#8b949e` / `#484f58` + dimColor，在深色终端下正文发灰。
 * 这里给出 normal / high 两档：normal 已把正文提到可读灰白，high 进一步拉满对比。
 * 纯读配置、fail-soft：配置不可用一律回 normal。
 */

const NORMAL = Object.freeze({
  fg: '#c9d1d9',
  muted: '#9da7b3',
  dim: '#8b949e',
  accent: '#58a6ff',
  success: '#3fb950',
  warn: '#d29922',
  error: '#f85149',
  border: '#30363d',
  sep: '#21262d',
});

const HIGH = Object.freeze({
  fg: '#ffffff',
  muted: '#d0d7de',
  dim: '#b1bac4',
  accent: '#79c0ff',
  success: '#56d364',
  warn: '#e3b341',
  error: '#ff7b72',
  border: '#484f58',
  sep: '#30363d',
});

function contrastOf(config) {
  try {
    const c = config || require('../tuiConfig').loadTuiConfig();
    const v = c && c.appearance && String(c.appearance.contrast || '').toLowerCase();
    return v === 'high' ? 'high' : 'normal';
  } catch {
    return 'normal';
  }
}

function resolveTuiPalette(config) {
  return contrastOf(config) === 'high' ? HIGH : NORMAL;
}

module.exports = { resolveTuiPalette, contrastOf, NORMAL, HIGH };
