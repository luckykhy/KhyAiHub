'use strict';

/**
 * tuiDriving.js — Drive another agent's interactive TUI via PTY (magpie parity).
 *
 * Thin driver over an injectable PTY factory:
 *   spawn(command, args, opts) -> { write(data), onData(cb), kill(signal), pid }
 * The driver owns line discipline: buffers output, exposes completed lines.
 */

function createTuiDriver(options) {
  const opts = options || {};
  const spawnFn = typeof opts.spawn === 'function' ? opts.spawn : null;
  let proc = null;
  let buffer = '';
  const lines = [];

  function start(command, args) {
    if (!spawnFn) throw new Error('no PTY spawn function injected');
    buffer = '';
    lines.length = 0;
    proc = spawnFn(command, args || [], {});
    if (proc && typeof proc.onData === 'function') {
      proc.onData((chunk) => {
        buffer += String(chunk || '');
        let idx;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          lines.push(buffer.slice(0, idx).replace(/\r$/, ''));
          buffer = buffer.slice(idx + 1);
        }
      });
    }
    return proc;
  }

  function write(data) {
    if (!proc || typeof proc.write !== 'function') return false;
    proc.write(String(data || ''));
    return true;
  }

  function readLines(fromStart) {
    return fromStart ? lines.slice() : lines.slice();
  }

  function kill(signal) {
    if (proc && typeof proc.kill === 'function') proc.kill(signal || 'SIGTERM');
    proc = null;
  }

  function isRunning() { return !!proc; }

  return { start, write, readLines, kill, isRunning };
}

module.exports = { createTuiDriver };
