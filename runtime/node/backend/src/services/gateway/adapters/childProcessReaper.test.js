'use strict';
// childProcessReaper.test.js — pid tracking + synchronous tree kill.
// Colocated per [RESEARCH-018] §3 P5 (entry-buffer promotion criterion).
// Run: node --test src/services/gateway/adapters/childProcessReaper.test.js

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');

const reaper = require('./childProcessReaper');

function spawnSleeper() {
  // Puny but real child process; process.execPath avoids depending on PATH.
  return spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitDead(pid, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

describe('childProcessReaper', () => {
  test('track → reapAllSync kills the tracked child', async () => {
    reaper._resetForTests();
    const child = spawnSleeper();
    await new Promise((r) => child.once('spawn', r));
    assert.equal(reaper.track(child.pid, 'test'), true);
    assert.equal(reaper.trackedCount(), 1);

    const res = reaper.reapAllSync({ budgetMs: 5000 });
    assert.equal(res.tracked, 1);
    assert.equal(res.killed, 1);
    assert.equal(await waitDead(child.pid), true, 'child must be dead after reap');
    assert.equal(reaper.trackedCount(), 0);
  });

  test('untrack prevents a kill', async () => {
    reaper._resetForTests();
    const child = spawnSleeper();
    await new Promise((r) => child.once('spawn', r));
    reaper.track(child.pid, 'test');
    assert.equal(reaper.untrack(child.pid), true);

    reaper.reapAllSync({ budgetMs: 1000 });
    assert.equal(alive(child.pid), true, 'untracked child must stay alive');
    try {
      process.kill(child.pid, 'SIGKILL');
    } catch {
      /* best effort */
    }
  });

  test('installExitReaper is idempotent; reset clears it', () => {
    reaper._resetForTests();
    assert.equal(reaper.installExitReaper(), true);
    assert.equal(reaper.installExitReaper(), false);
    reaper._resetForTests();
    assert.equal(reaper.installExitReaper(), true);
    reaper._resetForTests();
  });

  test('track rejects invalid pids', () => {
    reaper._resetForTests();
    assert.equal(reaper.track(0), false);
    assert.equal(reaper.track(-1), false);
    assert.equal(reaper.track('not-a-pid'), false);
    assert.equal(reaper.trackedCount(), 0);
  });
});
