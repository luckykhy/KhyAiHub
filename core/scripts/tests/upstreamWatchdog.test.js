'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createWatchdog } = require('../upstream-watchdog.cjs');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-upstream-watchdog-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeUpstream(overrides = {}) {
  return {
    isIntentionallyStopped: () => false,
    keepalive: async () => ({ ok: true }),
    ...overrides,
  };
}

test('healthy tick does not restart anything', async (t) => {
  const stateDir = tempDir(t);
  let spawns = 0;
  const watchdog = createWatchdog({
    env: {},
    repoRoot: path.resolve(__dirname, '../../..'),
    stateDir,
    intervalMs: 5000,
    probe: async () => ({ ok: true, status: 200 }),
    spawnImpl: () => { spawns += 1; return { pid: 123, unref() {} }; },
    upstreamService: fakeUpstream(),
    lifecycle: { ensureStarted: async () => ({ state: 'running' }) },
    logger: () => {},
  });
  const result = await watchdog.tick();
  assert.equal(result.ok, true);
  assert.equal(spawns, 0);
  assert.equal(result.components.web.restartAttempts, 0);
});

test('missing external token skips Amoo probing instead of using a fixed token', async (t) => {
  const stateDir = tempDir(t);
  const probed = [];
  const watchdog = createWatchdog({
    env: {},
    repoRoot: path.resolve(__dirname, '../../..'),
    stateDir,
    intervalMs: 5000,
    probe: async (url) => { probed.push(url); return { ok: true, status: 200 }; },
    upstreamService: fakeUpstream(),
    lifecycle: { ensureStarted: async () => ({ state: 'running' }) },
    logger: () => {},
  });
  const result = await watchdog.tick();
  assert.equal(result.ok, true);
  assert.equal(probed.some((url) => url.includes('/v1/models')), false);
  assert.equal(result.components.amoo.healthy, true);
});

test('web backend is restarted after three failed probes', async (t) => {
  const stateDir = tempDir(t);
  let webProbes = 0;
  let spawns = 0;
  const watchdog = createWatchdog({
    env: {},
    repoRoot: path.resolve(__dirname, '../../..'),
    stateDir,
    intervalMs: 5000,
    probe: async (url) => {
      if (url.includes('3000')) {
        webProbes += 1;
        return { ok: webProbes > 3, status: webProbes > 3 ? 200 : 503 };
      }
      return { ok: true, status: 200 };
    },
    spawnImpl: () => { spawns += 1; return { pid: 4321, unref() {} }; },
    upstreamService: fakeUpstream(),
    lifecycle: { ensureStarted: async () => ({ state: 'running' }) },
    logger: () => {},
  });
  await watchdog.tick();
  await watchdog.tick();
  await watchdog.tick();
  assert.equal(spawns, 1);
  const result = await watchdog.tick();
  assert.equal(result.components.web.healthy, true);
  assert.equal(result.components.web.restartAttempts, 0);
});

test('intentional stop prevents automatic recovery', async (t) => {
  const stateDir = tempDir(t);
  let keepalives = 0;
  const watchdog = createWatchdog({
    env: {},
    repoRoot: path.resolve(__dirname, '../../..'),
    stateDir,
    probe: async () => ({ ok: false, status: 503 }),
    upstreamService: fakeUpstream({
      isIntentionallyStopped: () => true,
      keepalive: async () => { keepalives += 1; return { ok: true }; },
    }),
    lifecycle: { ensureStarted: async () => ({ state: 'running' }) },
    logger: () => {},
  });
  const result = await watchdog.tick();
  assert.equal(result.skipped, true);
  assert.equal(result.reason, 'intentional_stop');
  assert.equal(keepalives, 0);
});

test('Amoo failures invoke upstream keepalive', async (t) => {
  const stateDir = tempDir(t);
  let amooProbes = 0;
  let keepalives = 0;
  const watchdog = createWatchdog({
    env: { KHY_AMOO_API_TOKEN: 'test-token' },
    repoRoot: path.resolve(__dirname, '../../..'),
    stateDir,
    probe: async (url) => {
      if (url.includes('8897')) {
        amooProbes += 1;
        return { ok: amooProbes > 3, status: amooProbes > 3 ? 200 : 502 };
      }
      return { ok: true, status: 200 };
    },
    upstreamService: fakeUpstream({
      keepalive: async () => { keepalives += 1; return { ok: true }; },
    }),
    lifecycle: { ensureStarted: async () => ({ state: 'running' }) },
    logger: () => {},
  });
  await watchdog.tick();
  await watchdog.tick();
  await watchdog.tick();
  assert.equal(keepalives, 1);
});
