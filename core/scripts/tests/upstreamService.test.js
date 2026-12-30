'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  createUpstreamService,
  resolveRepoRoot,
  TARGETS,
  PHONE_BRIDGE_STATUS_PATH,
  STEPCLAW_GATEWAY_COMPONENT,
  STEPCLAW_STOP_ACTION,
} = require('../../runtime/node/backend/src/services/upstreamService');

const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-upstream-service-'));
process.on('exit', () => { try { fs.rmSync(tempHome, { recursive: true, force: true }); } catch { /* best-effort */ } });

function fixture(overrides = {}) {
  const calls = [];
  const localCalls = [];
  let phoneRunning = overrides.phoneRunning !== false;
  const xiaoyue = {
    resolveAdbPath: () => 'adb',
    parseAdbDevices: (stdout) => stdout.includes('test-phone') ? [{ serial: 'test-phone', state: 'device' }] : [],
    selectAdbSerial: () => 'test-phone',
  };
  const runAdb = async (args) => {
    calls.push(args);
    if (args.includes('broadcast')) phoneRunning = true;
    if (args[0] === 'devices') return { stdout: 'List of devices attached\ntest-phone device product:pandora model:PZ261A\n', stderr: '' };
    if (args.includes('cat')) {
      return {
        stdout: JSON.stringify({
          amoo_native: {
            running: phoneRunning,
            port: 8899,
            backend: 'test-agentbus',
            agentbus_local_port: 18794,
            agentbus_forward_error: '',
            last_error: '',
            last_success_at: 123,
            last_model: 'deepseek-v4.1-flash-adaptive',
            token: 'must-not-leak',
          },
        }),
        stderr: '',
      };
    }
    if (args.includes('ss')) return { stdout: 'LISTEN 0 0 127.0.0.1:18789 0.0.0.0:*\n', stderr: '' };
    if (args.includes('forward') && !args.includes('--remove')) return { stdout: '12345\n', stderr: '' };
    return { stdout: '', stderr: '' };
  };
  const service = createUpstreamService({
    env: { LOCALAPPDATA: tempHome },
    repoRoot: path.resolve(__dirname, '../../..'),
    xiaoyue,
    runAdb,
    probeHostPort: () => true,
    localProxyController: {
      ensure: async () => { localCalls.push('ensure'); return { alreadyRunning: false, running: true }; },
      stop: async () => { localCalls.push('stop'); return { ok: true, wasRunning: true }; },
    },
    modelUpstreamReader: async () => ({
      configuredUrl: 'http://127.0.0.1:8897/v1',
      reachable: true,
      httpStatus: 200,
      models: ['openclaw/default'],
      detail: 'Amoo 原生模型上游可达',
    }),
    now: () => new Date('2026-12-01T00:00:00.000Z'),
    ...overrides,
  });
  return { service, calls, localCalls };
}

test('upstream constants and repo root are stable', () => {
  assert.ok(resolveRepoRoot({}).endsWith('Khyaihub'));
  assert.deepEqual([...TARGETS], ['local', 'phone', 'gateway', 'all']);
  assert.equal(PHONE_BRIDGE_STATUS_PATH, '/sdcard/bridge-amoobridge/status.json');
  assert.equal(STEPCLAW_GATEWAY_COMPONENT, 'com.stepos.stepclaw/.GatewayForegroundService');
  assert.equal(STEPCLAW_STOP_ACTION, 'com.stepos.stepclaw.action.STOP');
});

test('status aggregates all layers without leaking credentials', async () => {
  const { service } = fixture();
  const status = await service.status();
  assert.equal(status.ok, true);
  assert.equal(status.checkedAt, '2026-12-01T00:00:00.000Z');
  assert.equal(status.localProxy.running, true);
  assert.equal(status.localProxy.forwardHealthy, true);
  assert.equal(status.phoneBridge.running, true);
  assert.equal(status.phoneBridge.lastModel, 'deepseek-v4.1-flash-adaptive');
  assert.equal(status.gateway.running, true);
  assert.equal(status.modelUpstream.reachable, true);
  assert.ok(!JSON.stringify(status).includes('must-not-leak'));
});

test('start local ensures the AgentBus adapter is running', async () => {
  const { service, localCalls } = fixture();
  const result = await service.start('local');
  assert.equal(result.ok, true);
  assert.equal(result.actions.localProxy.alreadyRunning, false);
  assert.deepEqual(localCalls, ['ensure']);
});

test('stop local stops the managed AgentBus adapter', async () => {
  const { service, localCalls } = fixture();
  const result = await service.stop('local');
  assert.equal(result.ok, true);
  assert.deepEqual(localCalls, ['stop']);
});

test('start phone uses the exported revive broadcast', async () => {
  const { service, calls } = fixture({ phoneRunning: false });
  await service.start('phone');
  assert.ok(calls.some((args) => args.includes('broadcast') && args.includes('com.khyos.khy_os_client.bridge.REVIVE')));
});

test('invalid targets fail closed', async () => {
  const { service } = fixture();
  await assert.rejects(() => service.start('bogus'), /未知上游目标/);
  await assert.rejects(() => service.stop('bogus'), /未知上游目标/);
});

test('stop all latches intentional stop and start all clears it', async () => {
  const { service } = fixture();
  await service.stop('all');
  assert.equal(service.isIntentionallyStopped(), true);
  await service.start('all');
  assert.equal(service.isIntentionallyStopped(), false);
});

test('mDNS reconnect is attempted when no device is online', async () => {
  const calls = [];
  let connected = false;
  const xiaoyue = {
    resolveAdbPath: () => 'adb',
    parseAdbDevices: (stdout) => connected && stdout.includes('test-phone') ? [{ serial: 'test-phone', state: 'device' }] : [],
    selectAdbSerial: () => 'test-phone',
  };
  const service = createUpstreamService({
    env: { LOCALAPPDATA: tempHome },
    repoRoot: path.resolve(__dirname, '../../..'),
    xiaoyue,
    runAdb: async (args) => {
      calls.push(args);
      if (args[0] === 'devices') return { stdout: connected ? 'test-phone device product:pandora model:PZ261A\n' : 'List of devices attached\n', stderr: '' };
      if (args[0] === 'mdns') return { stdout: 'adb-test _adb-tls-connect._tcp 192.168.1.2:35615\n', stderr: '' };
      if (args[0] === 'connect') { connected = true; return { stdout: 'connected\n', stderr: '' }; }
      return { stdout: '', stderr: '' };
    },
    probeHostPort: () => true,
    modelUpstreamReader: async () => ({ reachable: true }),
  });
  const status = await service.status();
  assert.equal(status.phoneBridge.serial, 'test-phone');
  assert.ok(calls.some((args) => args[0] === 'connect' && args[1] === '192.168.1.2:35615'));
});
