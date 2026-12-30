'use strict';
// Child-process reaper — kill CLI tool child trees when the host exits.
//
// Without this, a host restart/crash can leave orphaned `claude`/`opencode`
// processes behind. We only remember pids; on `process.exit` we ask
// platformUtils.safeKill (Windows: `taskkill /T /F`; POSIX: process-group
// SIGKILL) to take the whole tree down synchronously.
//
// Best effort by design: SIGKILL does not fire `exit`, and a hard exit can cut
// an execSync kill short. This narrows the leak; it cannot prove none remains.

const { safeKill } = require('../../../tools/platformUtils');

const DEFAULT_BUDGET_MS = 2000;
const _tracked = new Map(); // pid -> { label, at }
let _installed = false;
let _exitHandler = null;

function track(pid, label) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) {
    return false;
  }
  _tracked.set(n, { label: String(label == null ? '' : label), at: Date.now() });
  installExitReaper();
  return true;
}

function untrack(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n)) {
    return false;
  }
  return _tracked.delete(n);
}

function trackedCount() {
  return _tracked.size;
}

function trackedPids() {
  return Array.from(_tracked.keys());
}

/**
 * Kill every tracked pid synchronously, bounded by a wall-clock budget.
 * Clears the registry first so a failing kill cannot be retried forever.
 *
 * @param {{budgetMs?:number}} [options]
 * @returns {{tracked:number, killed:number, skipped:number}}
 */
function reapAllSync(options) {
  const opts = options || {};
  const budgetMs = Number.isFinite(opts.budgetMs) ? opts.budgetMs : DEFAULT_BUDGET_MS;
  const entries = Array.from(_tracked.entries());
  _tracked.clear();
  const started = Date.now();
  let killed = 0;
  let skipped = 0;
  for (const [pid] of entries) {
    if (Date.now() - started > budgetMs) {
      skipped += 1;
      continue;
    }
    try {
      safeKill(pid, 'SIGKILL', 0);
      killed += 1;
    } catch {
      skipped += 1;
    }
  }
  return { tracked: entries.length, killed, skipped };
}

function installExitReaper() {
  if (_installed) {
    return false;
  }
  _installed = true;
  _exitHandler = () => {
    try {
      reapAllSync();
    } catch {
      /* never block process exit */
    }
  };
  process.once('exit', _exitHandler);
  return true;
}

function _resetForTests() {
  _tracked.clear();
  if (_exitHandler) {
    try {
      process.removeListener('exit', _exitHandler);
    } catch {
      /* best effort */
    }
  }
  _exitHandler = null;
  _installed = false;
}

module.exports = {
  track,
  untrack,
  trackedCount,
  trackedPids,
  reapAllSync,
  installExitReaper,
  _resetForTests,
  DEFAULT_BUDGET_MS,
};
