'use strict';

/**
 * TUI error log + component error bus.
 *
 * Error details go to ~/.khyquant/logs/tui-error.log (one JSON-ish line per
 * event); the footer reads the bus snapshot to show the ⚠ indicator. Kept out
 * of App.js so the file-line ratchet does not move.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const listeners = new Set();
let snapshot = { count: 0, lastComponent: '', lastMessage: '', lastAt: 0 };

function errorLogPath() {
  const override = process.env && process.env.KHY_TUI_ERROR_LOG;
  if (override && String(override).trim()) return path.resolve(String(override).trim());
  return path.join(os.homedir(), '.khyquant', 'logs', 'tui-error.log');
}

function formatError(error) {
  if (!error) return { message: 'unknown error', stack: '' };
  if (typeof error === 'string') return { message: error, stack: '' };
  return {
    message: String(error.message || error),
    stack: String(error.stack || ''),
  };
}

/**
 * Append one error record to the TUI error log. Never throws.
 * @returns {string} resolved log path
 */
function logTuiError({ component = '界面', error, phase = 'render', meta } = {}) {
  const p = errorLogPath();
  try {
    const { message, stack } = formatError(error);
    const record = {
      ts: new Date().toISOString(),
      phase,
      component,
      message,
      stack,
      ...(meta && typeof meta === 'object' ? { meta } : {}),
    };
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.appendFileSync(p, JSON.stringify(record) + '\n', 'utf8');
  } catch {
    /* error logging must never make the error worse */
  }
  return p;
}

function getComponentErrorSnapshot() {
  return snapshot;
}

function subscribeComponentErrors(listener) {
  if (typeof listener !== 'function') return () => {};
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function reportComponentError(component, error, phase = 'render') {
  const { message } = formatError(error);
  const at = Date.now();
  snapshot = {
    count: snapshot.count + 1,
    lastComponent: String(component || '组件'),
    lastMessage: message,
    lastAt: at,
  };
  logTuiError({ component: snapshot.lastComponent, error, phase });
  for (const listener of listeners) {
    try {
      listener(snapshot);
    } catch {
      /* subscriber failure must not break error reporting */
    }
  }
  return snapshot;
}

function resetComponentErrors() {
  snapshot = { count: 0, lastComponent: '', lastMessage: '', lastAt: 0 };
  for (const listener of listeners) {
    try {
      listener(snapshot);
    } catch {
      /* ignore */
    }
  }
}

module.exports = {
  errorLogPath,
  logTuiError,
  reportComponentError,
  resetComponentErrors,
  getComponentErrorSnapshot,
  subscribeComponentErrors,
};
