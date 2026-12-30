'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-phone-status-'));
process.env.KHY_PROJECT_DATA_HOME = path.join(TMP, 'project');
process.env.KHY_DATA_HOME = path.join(TMP, 'data');
const dataHome = require('../../src/utils/dataHome');
dataHome._resetStorageCaches();
const deviceLinkRuntime = require('../../src/utils/deviceLinkRuntime');
const { createPhoneBridgeClient } = require('../../src/services/domain/network/phone/phoneBridgeClient');
const plan = require('../../src/services/domain/network/phone/phoneCliPlan');
const { composePhoneStatusView } = require('../../src/cli/handlers/phone');
const { DEVICE_LINK_CERT_FINGERPRINT_PIN: PIN } = require('../../src/constants/serviceDefaults');

const ADMIN_PORT = 18793;
const ADMIN_TOKEN = 'tok-admin-status-1';
const CONFIG = Object.freeze({
  adbExecutable: 'adb.exe',
  serial: '192.168.2.46:33743',
  serialSource: 'env',
  httpPort: 8896,
  localPort: 8896,
  loopbackHost: '127.0.0.1',
  baseUrl: 'http://127.0.0.1:8896',
  openclawLocalPort: 8899,
  mailboxDir: '/sdcard/bridge-amoobridge',
  tokenRemotePath: '/sdcard/bridge-amoobridge/token.txt',
  statusRemotePath: '/sdcard/bridge-amoobridge/status.json',
  httpTimeoutMs: 10000,
  adbTimeoutMs: 10000,
  retryCount: 1,
  mailboxPollMs: 10,
  mailboxTimeoutMs: 200,
});

function fakeCredential(overrides = {}) {
  const base = {
    async ensure() { return { ok: true, cached: false, deviceId: 'aabbccdd11223344' }; },
    async renew() { return { ok: true, renewed: true, deviceId: 'aabbccdd11223344' }; },
    async renewIfDue() { return { ok: true, renewed: true, deviceId: 'aabbccdd11223344' }; },
    invalidate() {},
    signedHeaders() { return { ok: true, headers: { Authorization: 'Bearer x' } }; },
    describe() { return { paired: false, usable: false, deviceId: 'aabbccdd11223344' }; },
  };
  return { ...base, ...overrides };
}

function makeClient(httpTransport, adbTransport = null) {
  return createPhoneBridgeClient({
    env: {},
    config: CONFIG,
    adbTransport: adbTransport || {
      run() { return Promise.resolve({ ok: true, code: 0, stdout: '', stderr: '', aborted: false }); },
      push() { return Promise.resolve({ ok: true }); },
    },
    httpTransport,
    credential: fakeCredential(),
    sleep: () => Promise.resolve(),
    now: () => 1700000000000,
    signalFactory: () => new AbortController().signal,
  });
}

function adminStatePayload(overrides = {}) {
  return {
    ok: true,
    wssPort: 18792,
    adminPort: ADMIN_PORT,
    fingerprint: PIN,
    pin: PIN,
    pinMatch: true,
    auths: 1,
    authFailures: 0,
    lastPongAt: 1700000000000,
    registry: { used: 1, max: 8, devices: [{ deviceId: 'd1', regSource: 'manual', registeredAt: 1 }] },
    reg: { reg_state: 'registered', last_reg_ms: 1, registration_source: 'manual' },
    devices: [{ deviceId: 'd1', platform: 'android', lastPongAt: 1700000000000 }],
    link: { state: 'connected', auth: 'ok', lastPongAt: 1700000000000, lastPongAgeMs: 1500, pinMatch: true },
    features: { deviceLink: true },
    notifications: { count: 0, unread: 0 },
    ...overrides,
  };
}

test.after(() => {
  deviceLinkRuntime.clearDeviceLinkRuntime();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
});

test('linkStatus：读 admin /state 带 x-khy-admin-token，不依赖 adb/8896，返回体不含 token', async () => {
  deviceLinkRuntime.writeDeviceLinkRuntime({
    adminPort: ADMIN_PORT,
    wssPort: 18792,
    adminToken: ADMIN_TOKEN,
    fingerprint: PIN,
    pinMatch: true,
    pid: process.pid,
  });
  const calls = [];
  const client = makeClient({
    request(opts) {
      calls.push(opts);
      if (String(opts.url).endsWith('/state')) {
        return Promise.resolve({ status: 200, ok: true, body: JSON.stringify(adminStatePayload()) });
      }
      return Promise.resolve({ status: 404, ok: false, body: '' });
    },
  });
  const res = await client.linkStatus();
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.reachable, true);
  assert.equal(res.auth, 'ok');
  assert.equal(res.state, 'connected');
  assert.equal(res.pinMatch, true);
  assert.equal(res.lastPongAt, 1700000000000);
  assert.equal(res.adminPort, ADMIN_PORT);
  assert.equal(res.devices.length, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'GET');
  assert.match(String(calls[0].url), new RegExp(`127\\.0\\.0\\.1:${ADMIN_PORT}/state$`));
  assert.equal(calls[0].headers['x-khy-admin-token'], ADMIN_TOKEN);
  assert.equal(JSON.stringify(res).includes(ADMIN_TOKEN), false);
});

test('linkStatus：admin 不可达 / 401 / 错误应答如实报，不编在线', async () => {
  deviceLinkRuntime.writeDeviceLinkRuntime({
    adminPort: ADMIN_PORT, wssPort: 18792, adminToken: ADMIN_TOKEN, fingerprint: PIN, pinMatch: true, pid: process.pid,
  });
  const down = makeClient({ request() { return Promise.resolve({ status: 0, ok: false, error: 'connect ECONNREFUSED' }); } });
  const rDown = await down.linkStatus();
  assert.equal(rDown.ok, false);
  assert.equal(rDown.reachable, false);
  assert.equal(rDown.code, 'admin_unreachable');
  const textDown = plan.renderDeviceLinkText(rDown);
  assert.match(textDown, /出向链路：未运行/);
  assert.match(textDown, /khy server start/);

  const unauthorized = makeClient({
    request() { return Promise.resolve({ status: 401, ok: false, body: JSON.stringify({ ok: false, error: 'unauthorized' }) }); },
  });
  const r401 = await unauthorized.linkStatus();
  assert.equal(r401.ok, false);
  assert.equal(r401.reachable, true);
  assert.match(r401.error, /401/);
  assert.match(r401.error, /adminToken/);
});

test('renderDeviceLinkText：输出 link=wss / auth=ok / lastPong / pin=一致 与在线设备', () => {
  const text = plan.renderDeviceLinkText({
    ok: true,
    reachable: true,
    wssPort: 18792,
    fingerprint: PIN,
    pin: PIN,
    pinMatch: true,
    auth: 'ok',
    state: 'connected',
    lastPongAt: 1700000000000,
    lastPongAgeMs: 1500,
    devices: [{ deviceId: 'd1', platform: 'android' }],
    registry: { used: 1, max: 8, devices: [] },
    authFailures: 0,
  });
  assert.match(text, /link=wss/);
  assert.match(text, /auth=ok/);
  assert.match(text, /lastPong=/);
  assert.match(text, /pin=一致/);
  assert.match(text, /在线设备：d1\(android\)/);
  assert.match(text, /最近 pong：2s 前/);

  const mismatch = plan.renderDeviceLinkText({
    ok: true, reachable: true, auth: 'ok', pinMatch: false, fingerprint: 'x', pin: PIN, devices: [],
  });
  assert.match(mismatch, /pin=不一致/);
  const disabled = plan.renderDeviceLinkText({ skipped: true });
  assert.match(disabled, /未启用/);
});

test('composePhoneStatusView：手机 status 失败仍显示出向链路，并单标手机状态未上报', () => {
  const link = {
    ok: true,
    reachable: true,
    auth: 'ok',
    state: 'connected',
    lastPongAt: 1700000000000,
    fingerprint: PIN,
    pin: PIN,
    pinMatch: true,
    devices: [{ deviceId: 'd1', platform: 'android' }],
    registry: { used: 1, max: 8, devices: [] },
  };
  const text = composePhoneStatusView({
    link,
    phone: { ok: false, code: 'device_not_found', error: '未发现手机：adb 设备表为空' },
    config: CONFIG,
    state: {},
    tokenReady: false,
  });
  assert.match(text, /link=wss/);
  assert.match(text, /auth=ok/);
  assert.match(text, /lastPong=/);
  assert.match(text, /pin=一致/);
  assert.match(text, /手机状态：未上报/);
  assert.match(text, /device_not_found/);
  assert.equal((text.match(/手机状态：未上报/g) || []).length, 1, '只标记一次未上报');

  const online = composePhoneStatusView({
    link,
    phone: { ok: true, status: { tools: 65, mode: 'lite', mailbox: null } },
    config: CONFIG,
    state: { totalCalls: 1, lastChannel: 'http', registration: null },
    tokenReady: true,
  });
  assert.match(online, /手机桥接|设备：192\.168\.2\.46:33743/);
  assert.match(online, /工具 65 个/);
  assert.doesNotMatch(online, /手机状态：未上报/);
});

test('登记请求发 userId 0 并带 admin token；admin 有 runtime 时用 runtime 端口', async () => {
  deviceLinkRuntime.writeDeviceLinkRuntime({
    adminPort: ADMIN_PORT, wssPort: 18792, adminToken: ADMIN_TOKEN, fingerprint: PIN, pinMatch: true, pid: process.pid,
  });
  const httpCalls = [];
  const client = makeClient({
    request(opts) {
      httpCalls.push(opts);
      if (String(opts.url).includes('/devices/register')) {
        return Promise.resolve({
          status: 200,
          ok: true,
          body: JSON.stringify({ ok: true, deviceId: 'aabbccdd11223344', alreadyEnrolled: false, regSource: 'auto', registeredAt: 42 }),
        });
      }
      return Promise.resolve({ status: 404, ok: false, body: '' });
    },
  }, {
    run(argv) {
      if (argv.includes('cat')) {
        return Promise.resolve({
          ok: true, code: 0, stderr: '', aborted: false,
          stdout: JSON.stringify({ identity: { device_id: 'aabbccdd11223344', public_key_b64: 'PUBKEY' } }),
        });
      }
      return Promise.resolve({ ok: true, code: 0, stdout: '', stderr: '', aborted: false });
    },
    push() { return Promise.resolve({ ok: true }); },
  });

  const res = await client.readToken();
  assert.equal(res.ok, true, JSON.stringify(res));
  const registerCall = httpCalls.find((c) => String(c.url).includes('/devices/register'));
  assert.ok(registerCall, '应发起 admin 登记');
  assert.equal(registerCall.url, `http://127.0.0.1:${ADMIN_PORT}/devices/register`);
  assert.equal(registerCall.headers['x-khy-admin-token'], ADMIN_TOKEN);
  const body = JSON.parse(registerCall.body);
  assert.equal(body.userId, 0);
  assert.equal(body.deviceId, 'aabbccdd11223344');
  assert.equal(body.publicKey, 'PUBKEY');
  assert.equal(body.source, 'auto');
  assert.equal(res.enroll.ok, true);
  assert.equal(res.enroll.regSource, 'auto');
});
