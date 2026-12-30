'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createPhoneBridgeClient } = require('../../src/services/domain/network/phone/phoneBridgeClient');

function config(overrides = {}) {
  return {
    adbExecutable: 'adb.exe',
    serial: '192.168.2.46:36973',
    serialSource: 'env',
    httpPort: 8896,
    localPort: 8898,
    loopbackHost: '127.0.0.1',
    baseUrl: 'http://127.0.0.1:8898',
    mailboxDir: '/sdcard/bridge-amoobridge',
    tokenRemotePath: '/sdcard/bridge-amoobridge/token.txt',
    statusRemotePath: '/sdcard/khy/status.json',
    httpTimeoutMs: 1000,
    adbTimeoutMs: 2000,
    retryCount: 1,
    mailboxPollMs: 5,
    mailboxTimeoutMs: 50,
    ...overrides,
  };
}

function fakeAdb() {
  const calls = [];
  return {
    calls,
    async run(argv) {
      const args = (Array.isArray(argv) ? argv : []).map(String);
      calls.push(args);
      if (args.includes('devices')) {
        return { ok: true, code: 0, stdout: 'List of devices attached\n192.168.2.46:36973\tdevice\n', stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    },
    async push() {
      return { ok: true };
    },
  };
}

function fakeCredential(overrides = {}) {
  return {
    describe: () => ({ paired: true, usable: true, renewalDue: false, deviceId: 'dev-1', ...overrides.describe }),
    signedHeaders: overrides.signedHeaders || (() => ({ ok: true, headers: { Authorization: 'Bearer cert', 'X-Khy-Ts': '1', 'X-Khy-Sig': 'sig' } })),
    ensure: async () => ({ ok: true, deviceId: 'dev-1' }),
    invalidate: () => {},
    renewIfDue: async () => ({ ok: true }),
  };
}

function makeClient({ adb = fakeAdb(), http, credential = fakeCredential(), env = {} } = {}) {
  const requests = [];
  const httpTransport = {
    async request(req) {
      requests.push(req);
      if (http) return http(req);
      return { ok: true, status: 200, body: JSON.stringify({ ok: true, status: 'ok', treeQuality: 'full' }) };
    },
  };
  const client = createPhoneBridgeClient({
    env,
    config: config(),
    adbTransport: adb,
    httpTransport,
    credential,
    now: () => 1700000000000,
    sleep: async () => {},
    hasExecutable: () => false,
  });
  return { client, adb, requests };
}

test('screenApiRequest wakes via REVIVE broadcast, opens forward, signs and POSTs JSON', async () => {
  const { client, adb, requests } = makeClient();
  const res = await client.screenApiRequest('/screen_api/observe', { newSession: true });
  assert.equal(res.ok, true);
  assert.equal(res.status, 200);
  assert.equal(res.result.treeQuality, 'full');
  assert.ok(adb.calls.some((args) => args.includes('broadcast') && args.some((a) => a.includes('REVIVE'))));
  assert.ok(adb.calls.some((args) => args.includes('forward')));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].url, 'http://127.0.0.1:8898/screen_api/observe');
  assert.equal(requests[0].body, JSON.stringify({ newSession: true }));
  assert.equal(requests[0].headers.Authorization, 'Bearer cert');
  assert.equal(requests[0].headers['X-Khy-Sig'], 'sig');
});

test('screenApiRequest wake:false skips the revive broadcast', async () => {
  const { client, adb } = makeClient();
  const res = await client.screenApiRequest('/screen_api/act', { action: 'back' }, { wake: false });
  assert.equal(res.ok, true);
  assert.equal(adb.calls.some((args) => args.includes('broadcast')), false);
  assert.ok(adb.calls.some((args) => args.includes('forward')));
});

test('screenApiRequest returns pairing_required without HTTP when signedHeaders fails', async () => {
  const { client, requests } = makeClient({
    credential: fakeCredential({
      signedHeaders: () => ({ ok: false, code: 'pairing_required', error: 'no credential' }),
    }),
  });
  const res = await client.screenApiRequest('/screen_api/cancel', { reason: 'x' }, { wake: false });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'pairing_required');
  assert.equal(requests.length, 0);
});

test('screenApiRequest surfaces HTTP error code and message from the device', async () => {
  const { client } = makeClient({
    http: () => ({ ok: false, status: 401, body: '{"ok":false,"code":"bad_signature","error":"签名无效"}' }),
  });
  const res = await client.screenApiRequest('/screen_api/observe', {}, { wake: false });
  assert.equal(res.ok, false);
  assert.equal(res.status, 401);
  assert.equal(res.code, 'bad_signature');
  assert.match(res.error, /签名无效/);
});

test('screenApiRequest maps invalid JSON responses as failures with HTTP status', async () => {
  const { client } = makeClient({
    http: () => ({ ok: true, status: 200, body: 'not json' }),
  });
  const res = await client.screenApiRequest('/screen_api/observe', {}, { wake: false });
  assert.equal(res.ok, false);
  assert.equal(res.status, 200);
  assert.equal(res.code, 'screen_api_bad_json');
});
