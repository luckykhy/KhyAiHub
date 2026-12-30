'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const {
  shouldEnableIdleShutdown,
  isDeviceLinkAutostartEnabled,
} = require('../../src/utils/idleShutdownPolicy');
const { handleServerStart } = require('../../src/cli/handlers/service');

const BACKEND_ROOT = path.resolve(__dirname, '..', '..');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

test('shouldEnableIdleShutdown 矩阵：autostart 启用时关闭；IDLE_SHUTDOWN=false / DOCKER 关闭；AUTOSTART=0 恢复旧行为', () => {
  const off = { deviceLinkAutostartEnabled: false };
  const on = { deviceLinkAutostartEnabled: true };
  assert.equal(shouldEnableIdleShutdown({}, off), true);
  assert.equal(shouldEnableIdleShutdown({}, on), false);
  assert.equal(shouldEnableIdleShutdown({ IDLE_SHUTDOWN: 'false' }, off), false);
  assert.equal(shouldEnableIdleShutdown({ IDLE_SHUTDOWN: 'true' }, off), true);
  assert.equal(shouldEnableIdleShutdown({ IDLE_SHUTDOWN: 'true' }, on), false);
  assert.equal(shouldEnableIdleShutdown({ DOCKER: '1' }, off), false);
  assert.equal(shouldEnableIdleShutdown({ DOCKER: '1' }, on), false);
  assert.equal(shouldEnableIdleShutdown({}, {}), true);
});

test('isDeviceLinkAutostartEnabled：默认开，0/false/off/no 关', () => {
  assert.equal(isDeviceLinkAutostartEnabled({}), true);
  assert.equal(isDeviceLinkAutostartEnabled({ KHY_DEVICE_LINK_AUTOSTART: '1' }), true);
  assert.equal(isDeviceLinkAutostartEnabled({ KHY_DEVICE_LINK_AUTOSTART: 'true' }), true);
  for (const raw of ['0', 'false', 'off', 'no', ' FALSE ']) {
    assert.equal(isDeviceLinkAutostartEnabled({ KHY_DEVICE_LINK_AUTOSTART: raw }), false, raw);
  }
});

test('service.js handleServerStart：autostart 启用时 spawn env 显式 IDLE_SHUTDOWN=false；关闭时不强制', async () => {
  const cp = require('child_process');
  const originalSpawn = cp.spawn;
  const originalEnv = {
    KHY_DEVICE_LINK_AUTOSTART: process.env.KHY_DEVICE_LINK_AUTOSTART,
    IDLE_SHUTDOWN: process.env.IDLE_SHUTDOWN,
    KHY_SERVER_START_WAIT_MS: process.env.KHY_SERVER_START_WAIT_MS,
  };
  const captured = [];
  cp.spawn = (cmd, args, opts) => {
    captured.push({ cmd, args, opts });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.unref = () => {};
    setImmediate(() => child.emit('exit', 0));
    return child;
  };
  try {
    delete process.env.IDLE_SHUTDOWN;
    process.env.KHY_SERVER_START_WAIT_MS = '1';

    process.env.KHY_DEVICE_LINK_AUTOSTART = '1';
    const portA = await freePort();
    await handleServerStart({ port: portA });
    assert.equal(captured.length, 1);
    assert.equal(captured[0].opts.env.IDLE_SHUTDOWN, 'false');
    assert.equal(captured[0].opts.env.PORT, String(portA));

    process.env.KHY_DEVICE_LINK_AUTOSTART = '0';
    const portB = await freePort();
    await handleServerStart({ port: portB });
    assert.equal(captured.length, 2);
    assert.equal(captured[1].opts.env.IDLE_SHUTDOWN, undefined);
  } finally {
    cp.spawn = originalSpawn;
    for (const [k, v] of Object.entries(originalEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('server.js / bin/khy.js 接线：shouldEnableIdleShutdown、host 启停、共享登记表、spawn IDLE_SHUTDOWN', () => {
  const serverSrc = fs.readFileSync(path.join(BACKEND_ROOT, 'server.js'), 'utf8');
  assert.match(serverSrc, /function shouldEnableIdleShutdown\(/);
  assert.match(serverSrc, /prepareSharedRegistry\(\{ env: process\.env \}\)/);
  assert.match(serverSrc, /startDeviceLinkHost\(\{/);
  assert.match(serverSrc, /stopDeviceLinkHost\(\)/);
  assert.match(serverSrc, /getActiveWsClientCount/);

  const binSrc = fs.readFileSync(path.join(BACKEND_ROOT, 'bin', 'khy.js'), 'utf8');
  assert.match(binSrc, /spawnEnv\.IDLE_SHUTDOWN\s*=\s*'false'/);
  assert.match(binSrc, /isDeviceLinkAutostartEnabled/);

  const serviceSrc = fs.readFileSync(path.join(BACKEND_ROOT, 'src', 'cli', 'handlers', 'service.js'), 'utf8');
  assert.match(serviceSrc, /spawnEnv\.IDLE_SHUTDOWN\s*=\s*'false'/);
  assert.match(serviceSrc, /isDeviceLinkAutostartEnabled/);
});
