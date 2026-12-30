'use strict';

/**
 * mouseMode — two ownership modes for terminal mouse input:
 *   terminal (default): no tracking bytes, no alternate screen; native drag
 *                        select / right-click / terminal scrollback stay usable.
 *   app               : tracking on; wheel scrolls the in-app history viewport
 *                        and Shift+drag is left to the terminal's native selection.
 *
 * Lives in utils/terminal (generic terminal capability, like mouseButtons); the
 * cli/tui/mouseMode.js path is a re-export facade.
 */

const MODES = Object.freeze({ TERMINAL: 'terminal', APP: 'app' });

function normalizeMouseMode(raw) {
  const v = String(raw == null ? '' : raw).trim().toLowerCase();
  if (!v) return null;
  if (v === 'app' || v === 'application' || v === '应用' || v === '鼠标应用') return MODES.APP;
  if (v === 'terminal' || v === 'native' || v === '终端' || v === '原生') return MODES.TERMINAL;
  return null;
}

// 2026-12-21 default = app: the in-app viewport owns the wheel, so a bare wheel
// scroll moves the transcript rather than the terminal's scrollback. Native
// drag-select stays one modifier away (Shift+drag); KHY_MOUSE_MODE=terminal /
// Alt+M restores the terminal-owned wheel.
function initialMouseMode(env = process.env) {
  const e = env || {};
  const explicit = normalizeMouseMode(e.KHY_MOUSE_MODE);
  if (explicit) return explicit;
  const tier = String(e.KHY_MOUSE || '').trim().toLowerCase();
  if (tier === 'off' || tier === '0' || tier === 'no') return MODES.TERMINAL;
  if (['click', 'full', '1', 'on', 'yes', 'true'].includes(tier)) return MODES.APP;
  const buttons = String(e.KHY_MOUSE_BUTTONS || '').trim().toLowerCase();
  if (['1', 'true', 'on', 'yes'].includes(buttons)) return MODES.APP;
  if (['0', 'false', 'off', 'no'].includes(buttons)) return MODES.TERMINAL;
  return MODES.APP;
}

function toggleMouseMode(mode) {
  return mode === MODES.APP ? MODES.TERMINAL : MODES.APP;
}

function mouseModeFooterLabel(mode) {
  return mode === MODES.APP ? '鼠标: 应用 · Shift+拖选可复制' : '鼠标: 终端';
}

module.exports = {
  MODES,
  normalizeMouseMode,
  initialMouseMode,
  toggleMouseMode,
  mouseModeFooterLabel,
};
