'use strict';

/**
 * phoneBridgeClient.coverage.test.js — jest coverage for the phone bridge IO
 * shell (src/services/domain/network/phone/phoneBridgeClient.js).
 *
 * The colocated `phoneBridgeClient.test.js` is a `node:test` suite and is
 * therefore excluded from jest by jest.config.js. Here every IO boundary the
 * shell exposes is injected (adb transport, HTTP transport, credential, fs, os,
 * clock, spawn), so the shell's own decisions — channel order, the confirm
 * gate, the auth-failure taxonomy, the discovery ladder and the transfer
 * budgets — are asserted against real behaviour with no device and no network.
 */

const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PHONE_DIR = '../../../../../src/services/domain/network/phone';

// Hoisted above the requires below; the path must be a literal because the
// jest.mock factory runs before PHONE_DIR is initialised.
jest.mock('../../../../../src/services/domain/network/phone/phoneAdbPortScan', () => ({
  scanHostPorts: jest.fn(async () => ({
    ok: true,
    openPorts: [36973],
    elapsedMs: 11,
    refused: 0,
    unreachable: 0,
    timedOutCount: 0,
  })),
}));

const scanModule = require(`${PHONE_DIR}/phoneAdbPortScan`);

const {
  createPhoneBridgeClient,
  createAdbTransport,
  createHttpTransport,
  parseDeviceList,
  parseMdnsConnectServices,
} = require(`${PHONE_DIR}/phoneBridgeClient`);

let tmpRoot;
let discoveryCounter = 0;

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-phone-client-'));
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  // Deterministic LAN address: _localIPv4() decides whether a remembered host
  // is worth scanning, and the real machine's adapter list is not stable.
  jest.spyOn(os, 'networkInterfaces').mockReturnValue({
    eth0: [{ family: 'IPv4', internal: false, address: '192.168.2.10' }],
  });
  scanModule.scanHostPorts.mockClear();
  scanModule.scanHostPorts.mockImplementation(async () => ({
    ok: true,
    openPorts: [36973],
    elapsedMs: 11,
    refused: 0,
    unreachable: 0,
    timedOutCount: 0,
  }));
});

afterEach(() => {
  jest.restoreAllMocks();
});

// ── fixtures ────────────────────────────────────────────────────────────────

const SERIAL = '192.168.2.46:36973';
const STATUS_REMOTE = '/sdcard/khy/status.json';

function baseConfig(over = {}) {
  return {
    adbExecutable: 'adb.exe',
    serial: SERIAL,
    serialSource: 'env',
    httpPort: 8896,
    localPort: 8898,
    loopbackHost: '127.0.0.1',
    baseUrl: 'http://127.0.0.1:8898',
    mailboxDir: '/sdcard/bridge-amoobridge',
    tokenRemotePath: '/sdcard/bridge-amoobridge/token.txt',
    statusRemotePath: STATUS_REMOTE,
    httpTimeoutMs: 1000,
    adbTimeoutMs: 2000,
    retryCount: 1,
    mailboxPollMs: 5,
    mailboxTimeoutMs: 50,
    ...over,
  };
}

function makeAdb(handler) {
  const calls = [];
  const run = jest.fn(async (argv, opts) => {
    const args = (Array.isArray(argv) ? argv : []).map(String);
    calls.push({ args, opts });
    const out = handler ? handler(args, opts) : null;
    return out || { ok: true, code: 0, stdout: '', stderr: '' };
  });
  const push = jest.fn(async () => ({ ok: true }));
  return { calls, run, push };
}

function defaultAdb(over = {}) {
  return makeAdb((args) => {
    if (args.includes('devices')) {
      return { ok: true, code: 0, stdout: `List of devices attached\n${SERIAL}\tdevice\n`, stderr: '' };
    }
    if (args.includes('cat') && args.includes(STATUS_REMOTE)) {
      return {
        ok: true,
        code: 0,
        stdout: JSON.stringify({
          ts: 1700000000000,
          running: true,
          mode: 'v2',
          tools: ['battery', 'exec'],
          ui: true,
          canWrite: true,
          http_port: 8896,
          identity: { ok: true, device_id: 'dev-1', public_key_b64: 'PUBKEY', key_private_location: true, key_path: '/data/k' },
          mailbox: { pending: 0, processing: 0, results: 0, tmp: 0, oldest_result_age_ms: 0, dropped: 0 },
        }),
        stderr: '',
      };
    }
    if (args.includes('stat')) return { ok: true, code: 0, stdout: '1234 1700000000', stderr: '' };
    if (args.includes('wc')) return { ok: true, code: 0, stdout: '1234', stderr: '' };
    if (over[args[args.length - 1]] !== undefined) return over[args[args.length - 1]];
    return { ok: true, code: 0, stdout: '', stderr: '' };
  });
}

/** No device attached and no direct connect possible → forces the scan tier. */
function unreachableAdb() {
  return makeAdb((args) => {
    if (args.includes('devices')) return { ok: true, code: 0, stdout: 'List of devices attached\n', stderr: '' };
    if (args.includes('connect')) return { ok: false, code: 1, stdout: '', stderr: 'unable to connect' };
    return { ok: true, code: 0, stdout: '', stderr: '' };
  });
}

function makeHttp(handler) {
  const calls = [];
  const request = jest.fn(async (req) => {
    calls.push(req);
    const out = handler ? handler(req) : null;
    return out || { status: 200, body: '{"ok":true}', ok: true };
  });
  return { calls, request };
}

function defaultHttp(over = {}) {
  return makeHttp((req) => {
    if (req.url.includes(':8793')) {
      return { status: 0, body: '', ok: false, error: 'connect ECONNREFUSED 127.0.0.1:8793' };
    }
    if (over[req.url]) return over[req.url];
    if (req.url.endsWith('/status')) {
      return { status: 200, body: JSON.stringify({ ok: true, running: true, mode: 'v2', tools: ['battery'], ui: true }), ok: true };
    }
    return { status: 200, body: '{"ok":true,"out":"hi"}', ok: true };
  });
}

function makeCredential(over = {}) {
  return {
    describe: jest.fn(() => ({
      paired: true,
      usable: true,
      deviceId: 'dev-1',
      expiresInMs: 3600000,
      storePath: path.join(tmpRoot, 'cred.json'),
      ...over.describe,
    })),
    ensure: jest.fn(async () => ({ ok: true, deviceId: 'dev-1', cached: false, ...over.ensure })),
    invalidate: jest.fn(),
    signedHeaders: jest.fn(() => ({ ok: true, headers: { Authorization: 'Bearer cert' }, ...over.signedHeaders })),
  };
}

function setup(over = {}) {
  discoveryCounter += 1;
  const env = {
    KHY_PHONE_DISCOVERY_FILE: path.join(tmpRoot, `disc-${discoveryCounter}.json`),
    ...(over.env || {}),
  };
  const config = over.config || baseConfig();
  const adb = over.adb || defaultAdb();
  const http = over.http || defaultHttp();
  const credential = over.credential || makeCredential();
  const client = createPhoneBridgeClient({
    env,
    config,
    adbTransport: adb,
    httpTransport: http,
    credential,
    fs,
    os,
    path,
    now: over.now || (() => 1700000000000),
    sleep: over.sleep || (async () => {}),
    createId: over.createId || (() => 'khyfixedid'),
    promptCode: over.promptCode || (async () => '123456'),
    hasExecutable: over.hasExecutable || (() => false),
  });
  return { client, env, config, adb, http, credential };
}

// ── createAdbTransport ──────────────────────────────────────────────────────

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  return child;
}

describe('createAdbTransport', () => {
  it('resolves a zero exit with the accumulated output', async () => {
    const child = fakeChild();
    const spawn = jest.fn(() => child);
    const t = createAdbTransport({ adbExecutable: 'adb.exe', spawn });
    const p = t.run(['-s', SERIAL, 'shell', 'ls']);
    child.stdout.emit('data', 'a\n');
    child.stderr.emit('data', 'warn\n');
    child.emit('close', 0);
    await expect(p).resolves.toEqual({
      ok: true,
      code: 0,
      stdout: 'a\n',
      stderr: 'warn\n',
      aborted: false,
      truncated: false,
    });
    expect(spawn).toHaveBeenCalledWith('adb.exe', ['-s', SERIAL, 'shell', 'ls'], expect.objectContaining({ windowsHide: true }));
  });

  it('marks a non-zero exit as a failure', async () => {
    const child = fakeChild();
    const t = createAdbTransport({ spawn: () => child });
    const p = t.run(['devices']);
    child.emit('close', 3);
    const res = await p;
    expect(res).toMatchObject({ ok: false, code: 3 });
  });

  it('treats a missing close code as -1', async () => {
    const child = fakeChild();
    const t = createAdbTransport({ spawn: () => child });
    const p = t.run(['devices']);
    child.emit('close', undefined);
    await expect(p).resolves.toMatchObject({ ok: false, code: -1 });
  });

  it('reports an abort as aborted with code -1', async () => {
    const child = fakeChild();
    const t = createAdbTransport({ spawn: () => child, signalFactory: () => ({}) });
    const p = t.run(['devices']);
    const err = new Error('aborted');
    err.name = 'AbortError';
    child.emit('error', err);
    await expect(p).resolves.toMatchObject({ ok: false, code: -1, aborted: true });
  });

  it('reports a plain spawn error on stderr', async () => {
    const child = fakeChild();
    const t = createAdbTransport({ spawn: () => child });
    const p = t.run(['devices']);
    child.emit('error', new Error('ENOENT adb.exe'));
    await expect(p).resolves.toMatchObject({ ok: false, code: -1, aborted: false });
  });

  it('reports a spawn that throws synchronously', async () => {
    const t = createAdbTransport({
      spawn: () => {
        throw new Error('spawn boom');
      },
    });
    await expect(t.run(['devices'])).resolves.toEqual({
      ok: false,
      code: -1,
      stdout: '',
      stderr: 'spawn boom',
    });
  });

  it('truncates oversized output and says so', async () => {
    const child = fakeChild();
    const t = createAdbTransport({ spawn: () => child, maxOutputChars: 10 });
    const p = t.run(['shell', 'dumpsys']);
    child.stdout.emit('data', 'x'.repeat(50));
    child.emit('close', 0);
    const res = await p;
    expect(res.truncated).toBe(true);
    expect(res.stdout).toContain('...[adb 输出已截断]');
    expect(res.stdout.startsWith('x'.repeat(10))).toBe(true);
  });

  it('coerces a non-array argv into an empty argument list', async () => {
    const child = fakeChild();
    const spawn = jest.fn(() => child);
    const t = createAdbTransport({ spawn });
    const p = t.run('not-an-array');
    child.emit('close', 0);
    await p;
    expect(spawn.mock.calls[0][1]).toEqual([]);
  });

  it('kills the child when the guard timer fires', async () => {
    jest.useFakeTimers();
    try {
      const child = fakeChild();
      const safeKill = jest.fn();
      const t = createAdbTransport({
        spawn: () => child,
        safeKill,
        signalFactory: () => ({}),
        timeoutMs: 100,
      });
      const p = t.run(['shell', 'sleep', '300']);
      jest.advanceTimersByTime(600);
      const res = await p;
      expect(safeKill).toHaveBeenCalledWith(child, 'SIGTERM', 1000);
      expect(res).toMatchObject({ ok: false, code: -1, aborted: true });
    } finally {
      jest.useRealTimers();
    }
  });

  it('push maps a zero exit to {ok:true} and redacts a failure', async () => {
    const child = fakeChild();
    const t = createAdbTransport({ spawn: () => child });
    const okPush = t.push('C:/tmp/cmd.json', '/sdcard/cmd.json');
    child.emit('close', 0);
    await expect(okPush).resolves.toEqual({ ok: true });

    const secret = 'a'.repeat(32);
    const child2 = fakeChild();
    const t2 = createAdbTransport({ spawn: () => child2 });
    const badPush = t2.push('a', 'b');
    child2.stderr.emit('data', `Bearer ${secret}`);
    child2.emit('close', 1);
    const res = await badPush;
    expect(res.ok).toBe(false);
    expect(res.error).not.toContain(secret);
    expect(res.error).toContain('[redacted-token]');
  });

  it('uses the injected default timeout for a call without one', async () => {
    const child = fakeChild();
    const signalFactory = jest.fn(() => ({}));
    const t = createAdbTransport({ spawn: () => child, signalFactory, timeoutMs: 4242 });
    const p = t.run(['devices']);
    expect(signalFactory).toHaveBeenCalledWith(4242);
    child.emit('close', 0);
    await p;
  });
});

// ── createHttpTransport ─────────────────────────────────────────────────────

function fakeReq() {
  const req = new EventEmitter();
  req.write = jest.fn();
  req.end = jest.fn();
  return req;
}

function fakeRes(statusCode) {
  const res = new EventEmitter();
  res.setEncoding = jest.fn();
  res.statusCode = statusCode;
  return res;
}

describe('createHttpTransport', () => {
  it('reads a 200 response to completion', async () => {
    let req;
    const request = jest.fn((url, opts, cb) => {
      req = fakeReq();
      const res = fakeRes(200);
      setImmediate(() => {
        cb(res);
        res.emit('data', '{"ok":');
        res.emit('data', 'true}');
        res.emit('end');
      });
      return req;
    });
    const t = createHttpTransport({ request });
    const res = await t.request({ method: 'POST', url: 'http://127.0.0.1:8898/ping', body: '{}', timeoutMs: 500 });
    expect(res).toEqual({ status: 200, body: '{"ok":true}', ok: true });
    expect(req.write).toHaveBeenCalledWith('{}');
    expect(req.end).toHaveBeenCalled();
  });

  it('sends one-shot headers and a byte-accurate content length', async () => {
    let opts;
    const request = jest.fn((url, o, cb) => {
      opts = o;
      const res = fakeRes(200);
      setImmediate(() => {
        cb(res);
        res.emit('end');
      });
      return fakeReq();
    });
    const t = createHttpTransport({ request, timeoutMs: 700 });
    await t.request({ url: 'http://127.0.0.1:8898/call', body: { a: 1 } });
    expect(opts.method).toBe('POST');
    expect(opts.headers['Content-Type']).toBe('application/json');
    expect(opts.headers.Connection).toBe('close');
    expect(opts.headers['Content-Length']).toBe(Buffer.byteLength(JSON.stringify({ a: 1 }), 'utf8'));
  });

  it('marks a non-200 response as not ok', async () => {
    const request = jest.fn((url, o, cb) => {
      const res = fakeRes(500);
      setImmediate(() => {
        cb(res);
        res.emit('data', 'boom');
        res.emit('end');
      });
      return fakeReq();
    });
    const res = await createHttpTransport({ request }).request({ url: 'http://x/ping' });
    expect(res).toEqual({ status: 500, body: 'boom', ok: false });
  });

  it('reports a synchronous request failure without throwing', async () => {
    const request = jest.fn(() => {
      throw new Error('bad url');
    });
    const res = await createHttpTransport({ request }).request({ url: 'nope' });
    expect(res).toEqual({ status: 0, body: '', ok: false, error: 'bad url' });
  });

  it('labels an abort as a timeout and anything else verbatim', async () => {
    const reqs = [];
    const request = jest.fn(() => {
      const req = fakeReq();
      reqs.push(req);
      return req;
    });
    const t = createHttpTransport({ request, timeoutMs: 321 });
    const p = t.request({ url: 'http://x/ping' });
    const abort = new Error('The operation was aborted');
    abort.name = 'AbortError';
    reqs[0].emit('error', abort);
    await expect(p).resolves.toEqual({ status: 0, body: '', ok: false, error: 'HTTP 请求 321ms 超时' });

    const p2 = t.request({ url: 'http://x/ping' });
    reqs[1].emit('error', new Error('ECONNREFUSED'));
    await expect(p2).resolves.toMatchObject({ status: 0, ok: false, error: 'ECONNREFUSED' });
  });
});

// ── parsers ─────────────────────────────────────────────────────────────────

describe('parseDeviceList', () => {
  it('parses serial/state pairs and skips the banner lines', () => {
    const out = parseDeviceList(
      'List of devices attached\n* daemon not running\nABC123\tdevice\nXYZ\tunauthorized\n'
    );
    expect(out.get('ABC123')).toBe('device');
    expect(out.get('XYZ')).toBe('unauthorized');
    expect(out.size).toBe(2);
  });

  it('keeps an mDNS instance name that contains spaces', () => {
    const out = parseDeviceList('adb-Pixel (2)._adb-tls-connect._tcp\tdevice\n');
    expect([...out.entries()]).toEqual([['adb-Pixel (2)._adb-tls-connect._tcp', 'device']]);
  });

  it('marks a bare serial as unknown and ignores blank lines', () => {
    const out = parseDeviceList('\n\nLONESERIAL\n');
    expect(out.get('LONESERIAL')).toBe('unknown');
  });

  it('tolerates empty output', () => {
    expect(parseDeviceList('').size).toBe(0);
    expect(parseDeviceList(undefined).size).toBe(0);
  });
});

describe('parseMdnsConnectServices', () => {
  it('parses the three-column real-device form (no trailing dot)', () => {
    expect(
      parseMdnsConnectServices('adb-Pixel\t_adb-tls-connect._tcp\t192.168.2.46:36973')
    ).toEqual([{ instance: 'adb-Pixel', address: '192.168.2.46:36973' }]);
  });

  it('parses the two-column form where the service suffix is glued to the name', () => {
    // The trailing dot is not part of the service name, so it survives the split.
    expect(parseMdnsConnectServices('adb-Pixel._adb-tls-connect._tcp.\t192.168.2.46:36973')).toEqual([
      { instance: 'adb-Pixel.', address: '192.168.2.46:36973' },
    ]);
  });

  it('skips the pairing service entirely', () => {
    expect(parseMdnsConnectServices('adb-Pixel\t_adb-tls-pairing._tcp\t192.168.2.46:37123')).toEqual([]);
  });

  it('skips lines whose last column is not IPv4:port', () => {
    expect(parseMdnsConnectServices('adb-Pixel\t_adb-tls-connect._tcp\tfe80::1')).toEqual([]);
  });

  it('skips lines that are not connect services', () => {
    expect(parseMdnsConnectServices('adb-Pixel\t_something-else._tcp\t192.168.2.46:36973')).toEqual([]);
  });

  it('skips blank lines and tolerates empty output', () => {
    expect(parseMdnsConnectServices('\n\n  \n')).toEqual([]);
    expect(parseMdnsConnectServices('').length).toBe(0);
  });
});

// ── gates ───────────────────────────────────────────────────────────────────

describe('parent / mailbox gates', () => {
  it('blocks every entry point when KHY_PHONE_BRIDGE is off', async () => {
    const { client } = setup({ env: { KHY_PHONE_BRIDGE: '0', KHY_PHONE_DISCOVERY_FILE: path.join(tmpRoot, 'g.json') } });
    const blocked = { ok: false, code: 'bridge_disabled' };
    expect(blocked.error).toBeUndefined();
    await expect(client.ping()).resolves.toMatchObject(blocked);
    await expect(client.status()).resolves.toMatchObject(blocked);
    await expect(client.probe()).resolves.toMatchObject(blocked);
    await expect(client.revive()).resolves.toMatchObject(blocked);
    await expect(client.detectSerial()).resolves.toMatchObject(blocked);
    await expect(client.ensureConnected()).resolves.toMatchObject(blocked);
    await expect(client.pair()).resolves.toMatchObject(blocked);
    await expect(client.call('battery')).resolves.toMatchObject(blocked);
    expect(client.getState().enabled).toBe(false);
  });

  it('honours the off-words the flag registry accepts', () => {
    for (const value of ['0', 'false', 'OFF', 'no']) {
      const { client } = setup({ env: { KHY_PHONE_BRIDGE: value } });
      expect(client.getState().enabled).toBe(false);
    }
  });

  it('reports the mailbox fallback gate in getState', () => {
    expect(setup().client.getState().mailboxFallbackEnabled).toBe(true);
    expect(
      setup({ env: { KHY_PHONE_BRIDGE_MAILBOX: 'off' } }).client.getState().mailboxFallbackEnabled
    ).toBe(false);
  });
});

// ── device discovery ────────────────────────────────────────────────────────

describe('listDevices / detectSerial', () => {
  it('returns the parsed device list', async () => {
    const { client, adb } = setup();
    const res = await client.listDevices();
    expect(res).toEqual({ ok: true, devices: [{ serial: SERIAL, state: 'device' }] });
    expect(adb.calls[0].args).toEqual(['devices']);
  });

  it('redacts the adb failure', async () => {
    const secret = 'b'.repeat(32);
    const adb = defaultAdb();
    adb.run.mockImplementation(async () => ({ ok: false, code: 1, stdout: '', stderr: `Bearer ${secret}` }));
    const { client } = setup({ adb });
    const res = await client.listDevices();
    expect(res.ok).toBe(false);
    expect(res.error).not.toContain(secret);
    expect(res.error).toContain('[redacted-token]');
  });

  it('detectSerial short-circuits when the serial is not the stale default', async () => {
    const { client } = setup();
    const res = await client.detectSerial();
    expect(res).toEqual({ ok: true, serial: SERIAL, serialSource: 'env', autoSerial: null });
  });

  it('detectSerial adopts a device-table hit and writes the serial back', async () => {
    const { client, config, env, adb } = setup({
      config: baseConfig({ serial: '', serialSource: 'default' }),
    });
    const res = await client.detectSerial();
    expect(res).toMatchObject({ ok: true, serial: SERIAL, serialSource: 'auto' });
    expect(config.serial).toBe(SERIAL);
    expect(env.KHY_PHONE_BRIDGE_SERIAL).toBe(SERIAL);
    expect(adb.calls[0].args).toEqual(['devices']);
  });

  it('does not re-probe once auto detection has run', async () => {
    const { client, adb } = setup({ config: baseConfig({ serial: '', serialSource: 'default' }) });
    await client.detectSerial();
    const before = adb.calls.length;
    await client.detectSerial();
    expect(adb.calls.length).toBe(before);
  });

  it('falls back to mDNS when the device table has no device entry', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('devices')) return { ok: true, code: 0, stdout: 'List of devices attached\n', stderr: '' };
      if (args.includes('mdns')) {
        return { ok: true, code: 0, stdout: 'adb-Pixel\t_adb-tls-connect._tcp\t10.9.9.9:41000\n', stderr: '' };
      }
      if (args.includes('connect')) return { ok: true, code: 0, stdout: 'connected to 10.9.9.9:41000\n', stderr: '' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client, config } = setup({ config: baseConfig({ serial: '', serialSource: 'default' }), adb });
    await client.detectSerial();
    expect(config.serial).toBe('10.9.9.9:41000');
    expect(config.serialSource).toBe('auto');
  });

  it('gives up when mDNS is unreachable', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('devices')) return { ok: true, code: 0, stdout: '', stderr: '' };
      if (args.includes('mdns')) return { ok: false, code: 1, stdout: '', stderr: 'error: service not found' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client, config } = setup({ config: baseConfig({ serial: '', serialSource: 'default' }), adb });
    const res = await client.detectSerial();
    expect(res).toMatchObject({ ok: true, serial: '', serialSource: 'default' });
    expect(config.serial).toBe('');
  });

  it('refuses to guess between two phones', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('devices')) {
        return { ok: true, code: 0, stdout: 'A\tdevice\nB\tdevice\n', stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client, config } = setup({ config: baseConfig({ serial: '', serialSource: 'default' }), adb });
    await client.detectSerial();
    expect(config.serial).toBe('');
    expect(config.serialSource).toBe('default');
  });

  it('tries each same-host mDNS candidate and keeps the live one', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('devices')) return { ok: true, code: 0, stdout: '', stderr: '' };
      if (args.includes('mdns')) {
        return {
          ok: true,
          code: 0,
          stdout: 'adb-P\t_adb-tls-connect._tcp\t10.4.4.4:36973\nadb-P\t_adb-tls-connect._tcp\t10.4.4.4:42359\n',
          stderr: '',
        };
      }
      if (args.includes('connect')) {
        return args[args.length - 1].endsWith('36973')
          ? { ok: true, code: 0, stdout: 'cannot connect to 10.4.4.4:36973', stderr: '' }
          : { ok: true, code: 0, stdout: 'connected', stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client, config } = setup({ config: baseConfig({ serial: '', serialSource: 'default' }), adb });
    await client.detectSerial();
    expect(config.serial).toBe('10.4.4.4:42359');
  });

  it('writes back the first candidate when none of them connect', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('devices')) return { ok: true, code: 0, stdout: '', stderr: '' };
      if (args.includes('mdns')) {
        return {
          ok: true,
          code: 0,
          stdout: 'adb-P\t_adb-tls-connect._tcp\t10.4.4.4:36973\nadb-P\t_adb-tls-connect._tcp\t10.4.4.4:42359\n',
          stderr: '',
        };
      }
      if (args.includes('connect')) return { ok: true, code: 0, stdout: 'failed to connect', stderr: '' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client, config } = setup({ config: baseConfig({ serial: '', serialSource: 'default' }), adb });
    await client.detectSerial();
    expect(config.serial).toBe('10.4.4.4:36973');
  });
});

// ── connect / forward ───────────────────────────────────────────────────────

describe('ensureConnected', () => {
  it('reuses an established connection', async () => {
    const { client, adb } = setup();
    await expect(client.ensureConnected()).resolves.toEqual({ ok: true, connected: true, reused: true });
    const calls = adb.calls.length;
    await expect(client.ensureConnected()).resolves.toEqual({ ok: true, connected: true, reused: true });
    expect(adb.calls.length).toBe(calls);
  });

  it('re-runs the attempt when forced', async () => {
    const { client, adb } = setup();
    await client.ensureConnected();
    const calls = adb.calls.length;
    await client.ensureConnected({ force: true });
    expect(adb.calls.length).toBeGreaterThan(calls);
  });

  it('dedupes concurrent connects onto one in-flight promise', async () => {
    const { client, adb } = setup();
    const [a, b] = await Promise.all([client.ensureConnected(), client.ensureConnected()]);
    expect(a).toEqual(b);
    expect(adb.calls.filter((c) => c.args.includes('devices'))).toHaveLength(1);
  });

  it('reports a direct connect failure for an env-specified serial', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('devices')) return { ok: true, code: 0, stdout: '', stderr: '' };
      if (args.includes('connect')) return { ok: true, code: 0, stdout: 'cannot connect to host', stderr: '' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ adb });
    const res = await client.ensureConnected();
    expect(res.ok).toBe(false);
    expect(res.code).toBe('adb_connect_failed');
    expect(res.error).toContain(`无法连接手机 ${SERIAL}`);
  });

  it('says device_not_found (not a stale address) for the default serial', async () => {
    // The scan tier runs (the remembered host is on the local subnet) and finds
    // nothing, so the diagnosis falls through to the plain "no phone" message
    // rather than naming the stale placeholder address.
    scanModule.scanHostPorts.mockResolvedValue({
      ok: false,
      openPorts: [],
      elapsedMs: 5,
      refused: 0,
      unreachable: 0,
      timedOutCount: 0,
    });
    const adb = makeAdb((args) => {
      if (args.includes('devices')) return { ok: true, code: 0, stdout: '', stderr: '' };
      if (args.includes('connect')) return { ok: false, code: 1, stdout: '', stderr: 'x' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ config: baseConfig({ serial: '192.168.2.99:5555', serialSource: 'default' }), adb });
    const res = await client.ensureConnected();
    expect(res).toMatchObject({ ok: false, code: 'device_not_found' });
    expect(res.error).toContain('未发现手机');
    expect(res.error).not.toContain('192.168.2.99');
  });

  it('refuses to run `adb connect ""` when no serial was resolved', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('devices')) return { ok: true, code: 0, stdout: '', stderr: '' };
      if (args.includes('connect')) return { ok: true, code: 0, stdout: '', stderr: '' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client, adb: a } = setup({ config: baseConfig({ serial: '', serialSource: 'env' }), adb });
    const res = await client.ensureConnected();
    expect(res).toMatchObject({ ok: false, code: 'device_not_found' });
    expect(a.calls.some((c) => c.args.includes('connect'))).toBe(false);
  });

  it('skips the scan tier for an env-specified serial', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('devices')) return { ok: true, code: 0, stdout: '', stderr: '' };
      if (args.includes('connect')) return { ok: false, code: 1, stdout: '', stderr: 'x' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ adb });
    await client.ensureConnected();
    expect(scanModule.scanHostPorts).not.toHaveBeenCalled();
  });

  it('falls through to the port-scan tier for an auto serial', async () => {
    // The direct connect against the remembered endpoint fails; the scan finds a
    // live adb port, and `adb connect` confirms it.
    let devicesCalls = 0;
    const adb = makeAdb((args) => {
      if (args.includes('devices')) {
        devicesCalls += 1;
        return devicesCalls === 1
          ? { ok: true, code: 0, stdout: 'List of devices attached\n', stderr: '' }
          : { ok: true, code: 0, stdout: 'List of devices attached\n192.168.2.46:36973\tdevice\n', stderr: '' };
      }
      if (args.includes('connect')) {
        return args[args.length - 1] === '192.168.2.46:9999'
          ? { ok: false, code: 1, stdout: '', stderr: 'unable to connect' }
          : { ok: true, code: 0, stdout: 'connected to 192.168.2.46:36973', stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client, config } = setup({
      config: baseConfig({ serialSource: 'auto', serial: '192.168.2.46:9999' }),
      adb,
    });
    const res = await client.ensureConnected();
    expect(scanModule.scanHostPorts).toHaveBeenCalledWith(expect.objectContaining({ host: '192.168.2.46' }));
    expect(res).toMatchObject({ ok: true, connected: true, serial: '192.168.2.46:36973', source: 'adb-scan' });
    expect(config.serial).toBe('192.168.2.46:36973');
    expect(config.serialSource).toBe('auto');
    expect(client.getState().autoSerial).toMatchObject({ serial: '192.168.2.46:36973', source: 'adb-scan' });
  });

  it('reports a scanned port that adb does not recognise', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('devices')) return { ok: true, code: 0, stdout: '', stderr: '' };
      if (args.includes('connect')) return { ok: true, code: 0, stdout: 'cannot connect to 192.168.2.46:36973', stderr: '' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ config: baseConfig({ serialSource: 'auto', serial: '192.168.2.46:9999' }), adb });
    const res = await client.ensureConnected();
    expect(res).toMatchObject({ ok: false, code: 'scanned_port_not_adb' });
    expect(res.error).toContain('adb 不认');
  });

  it('reports a scanned port that opens but is not in device state', async () => {
    let devicesCalls = 0;
    const adb = makeAdb((args) => {
      if (args.includes('devices')) {
        devicesCalls += 1;
        return devicesCalls === 1
          ? { ok: true, code: 0, stdout: 'List of devices attached\n', stderr: '' }
          : { ok: true, code: 0, stdout: `List of devices attached\n${SERIAL}\tunauthorized\n`, stderr: '' };
      }
      if (args.includes('connect')) {
        return args[args.length - 1] === '192.168.2.46:9999'
          ? { ok: false, code: 1, stdout: '', stderr: 'unable to connect' }
          : { ok: true, code: 0, stdout: 'connected', stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ config: baseConfig({ serialSource: 'auto', serial: '192.168.2.46:9999' }), adb });
    const res = await client.ensureConnected();
    expect(res).toMatchObject({ ok: false, code: 'scanned_port_not_adb' });
    expect(res.error).toContain('不在 device 态');
  });

  it('surfaces a scan miss with the right diagnosis', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('devices')) return { ok: true, code: 0, stdout: 'List of devices attached\n', stderr: '' };
      if (args.includes('connect')) return { ok: false, code: 1, stdout: '', stderr: 'unable to connect' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    scanModule.scanHostPorts.mockResolvedValue({
      ok: false,
      openPorts: [],
      elapsedMs: 900,
      refused: 3,
      unreachable: 0,
      timedOutCount: 0,
    });
    const { client } = setup({ config: baseConfig({ serialSource: 'auto', serial: '192.168.2.46:9999' }), adb });
    const res = await client.ensureConnected();
    expect(res).toMatchObject({ ok: false, code: 'device_not_found' });
    expect(res.error).toContain('3 个端口拒绝连接');
  });

  it('diagnoses an unreachable host separately from a refused one', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('devices')) return { ok: true, code: 0, stdout: 'List of devices attached\n', stderr: '' };
      if (args.includes('connect')) return { ok: false, code: 1, stdout: '', stderr: 'unable to connect' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    scanModule.scanHostPorts.mockResolvedValue({
      ok: false,
      openPorts: [],
      elapsedMs: 900,
      refused: 0,
      unreachable: 4,
      timedOutCount: 0,
    });
    const { client } = setup({ config: baseConfig({ serialSource: 'auto', serial: '192.168.2.46:9999' }), adb });
    const res = await client.ensureConnected();
    expect(res.error).toContain('现在不在网络上');
  });
});

describe('ensureForward', () => {
  it('propagates a connect failure', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('devices')) return { ok: true, code: 0, stdout: '', stderr: '' };
      if (args.includes('connect')) return { ok: false, code: 1, stdout: '', stderr: 'x' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ adb });
    const res = await client.ensureForward();
    expect(res.ok).toBe(false);
    expect(res.code).toBe('adb_connect_failed');
  });

  it('binds the pair once and reuses it afterwards', async () => {
    const { client, adb } = setup();
    const first = await client.ensureForward();
    expect(first).toEqual({ ok: true, localPort: 8898, remotePort: 8896 });
    expect(adb.calls.some((c) => c.args.includes('forward'))).toBe(true);

    const before = adb.calls.length;
    await expect(client.ensureForward()).resolves.toEqual({
      ok: true,
      localPort: 8898,
      remotePort: 8896,
      reused: true,
    });
    expect(adb.calls.length).toBe(before);
  });

  it('reports a forward failure with both ports', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('devices')) return { ok: true, code: 0, stdout: `List of devices attached\n${SERIAL}\tdevice\n`, stderr: '' };
      if (args.includes('forward')) return { ok: false, code: 1, stdout: '', stderr: 'cannot bind' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ adb });
    const res = await client.ensureForward();
    expect(res).toMatchObject({ ok: false, code: 'adb_forward_failed' });
    expect(res.error).toContain('tcp:8898 -> tcp:8896');
    expect(res.error).toContain('cannot bind');
  });
});

// ── discovery file broadcast ────────────────────────────────────────────────

describe('_publishDiscovery / _lastKnownHost', () => {
  it('writes the discovery file next to a detected serial', async () => {
    const file = path.join(tmpRoot, 'disc-write.json');
    const adb = makeAdb((args) => {
      if (args.includes('devices')) return { ok: true, code: 0, stdout: 'A\tdevice\n', stderr: '' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({
      env: { KHY_PHONE_DISCOVERY_FILE: file },
      config: baseConfig({ serial: '', serialSource: 'default' }),
      adb,
    });
    await client.detectSerial();
    const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(payload).toMatchObject({
      schema: 'khy-phone-discovery/1',
      serial: 'A',
      source: 'adb-devices',
      adb: 'adb.exe',
      httpPort: 8896,
      by: 'khy-phone',
    });
    expect(payload.detectedAt).toBe(new Date(1700000000000).toISOString());
  });

  it('reads the shared discovery file as the most reliable last-known host', async () => {
    const file = path.join(tmpRoot, 'disc-read.json');
    fs.writeFileSync(file, JSON.stringify({ serial: '192.168.2.55:33333' }), 'utf8');
    const { client } = setup({
      env: { KHY_PHONE_DISCOVERY_FILE: file },
      config: baseConfig({ serial: '192.168.2.99:1111', serialSource: 'auto' }),
      adb: unreachableAdb(),
    });
    await client.ensureConnected();
    expect(scanModule.scanHostPorts).toHaveBeenCalledWith(
      expect.objectContaining({ host: '192.168.2.55' })
    );
  });

  it('falls back to the config serial when the discovery file is missing or corrupt', async () => {
    const file = path.join(tmpRoot, 'disc-broken.json');
    fs.writeFileSync(file, '{not json', 'utf8');
    const { client } = setup({
      env: { KHY_PHONE_DISCOVERY_FILE: file },
      config: baseConfig({ serial: '192.168.2.77:2222', serialSource: 'auto' }),
      adb: unreachableAdb(),
    });
    await client.ensureConnected();
    expect(scanModule.scanHostPorts).toHaveBeenCalledWith(
      expect.objectContaining({ host: '192.168.2.77' })
    );
  });

  it('skips the scan when the remembered host is off the local subnet', async () => {
    jest.spyOn(os, 'networkInterfaces').mockReturnValue({
      eth0: [{ family: 'IPv4', internal: false, address: '10.0.0.5' }],
    });
    const { client } = setup({
      config: baseConfig({ serial: '192.168.2.46:9999', serialSource: 'auto' }),
      adb: unreachableAdb(),
    });
    const res = await client.ensureConnected();
    expect(scanModule.scanHostPorts).not.toHaveBeenCalled();
    expect(res).toMatchObject({ ok: false, code: 'device_not_found' });
    expect(res.error).toContain('手机多半换了 Wi-Fi');
    expect(res.error).toContain('10.0.0.5');
  });

  it('reports no_known_host when nothing remembers a host', async () => {
    const { client } = setup({
      env: {},
      config: baseConfig({ serial: 'not-a-host', serialSource: 'auto' }),
      adb: unreachableAdb(),
    });
    const res = await client.ensureConnected();
    expect(res).toMatchObject({ ok: false, code: 'device_not_found' });
    expect(res.error).toContain('未发现手机');
  });

  it('diagnoses a host whose ports all time out', async () => {
    scanModule.scanHostPorts.mockResolvedValue({
      ok: false,
      openPorts: [],
      elapsedMs: 900,
      refused: 0,
      unreachable: 0,
      timedOutCount: 4,
    });
    const { client } = setup({
      config: baseConfig({ serial: '192.168.2.46:9999', serialSource: 'auto' }),
      adb: unreachableAdb(),
    });
    const res = await client.ensureConnected();
    expect(res.error).toContain('所有端口都超时');
  });

  it('diagnoses an ambiguous port scan', async () => {
    scanModule.scanHostPorts.mockResolvedValue({
      ok: true,
      openPorts: [30000, 30001],
      elapsedMs: 12,
      refused: 0,
      unreachable: 0,
      timedOutCount: 0,
    });
    const { client } = setup({
      config: baseConfig({ serial: '192.168.2.46:9999', serialSource: 'auto' }),
      adb: unreachableAdb(),
    });
    const res = await client.ensureConnected();
    expect(res.error).toContain('多个端口开着（30000, 30001）');
  });

  it('reports an empty open-port scan as no_open_port', async () => {
    scanModule.scanHostPorts.mockResolvedValue({
      ok: false,
      openPorts: [],
      elapsedMs: 12,
      refused: 0,
      unreachable: 0,
      timedOutCount: 0,
    });
    const { client } = setup({
      config: baseConfig({ serial: '192.168.2.46:9999', serialSource: 'auto' }),
      adb: unreachableAdb(),
    });
    const res = await client.ensureConnected();
    expect(res.error).toContain('未发现手机');
  });
});

// ── credentials / device link enrollment ────────────────────────────────────

describe('readToken / pair / credentialInfo', () => {
  it('returns the cached credential on a warm client', async () => {
    const { client, credential } = setup();
    await expect(client.readToken()).resolves.toMatchObject({ ok: true, cached: true });
    const calls = credential.describe.mock.calls.length;
    await expect(client.readToken()).resolves.toEqual({ ok: true, cached: true });
    expect(credential.describe.mock.calls.length).toBe(calls);
    expect(client.getState().tokenLoaded).toBe(true);
  });

  it('re-reads the device identity when the credential is not usable', async () => {
    const credential = makeCredential({ describe: { paired: false, usable: false, deviceId: '' } });
    const { client, adb } = setup({ credential });
    const res = await client.readToken();
    expect(res).toMatchObject({ ok: true, deviceId: 'dev-1' });
    expect(adb.calls.some((c) => c.args.includes(STATUS_REMOTE))).toBe(true);
    expect(credential.ensure).toHaveBeenCalledWith({ deviceId: 'dev-1', force: false });
  });

  it('reports an unreadable device identity', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('cat')) return { ok: false, code: 1, stdout: '', stderr: 'no such file' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const credential = makeCredential({ describe: { paired: false, usable: false, deviceId: '' } });
    const { client } = setup({ adb, credential });
    const res = await client.readToken();
    expect(res).toMatchObject({ ok: false, code: 'device_identity_unreadable' });
    expect(res.error).toContain('所有文件访问');
    expect(client.getState().tokenLoaded).toBe(false);
  });

  it('reports a status.json without identity.device_id', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('cat')) return { ok: true, code: 0, stdout: '{"running":true}', stderr: '' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const credential = makeCredential({ describe: { paired: false, usable: false, deviceId: '' } });
    const { client } = setup({ adb, credential });
    const res = await client.readToken();
    expect(res).toMatchObject({ ok: false, code: 'device_identity_missing' });
  });

  it('reports a credential.ensure failure', async () => {
    const credential = makeCredential({
      describe: { paired: false, usable: false, deviceId: '' },
      ensure: { ok: false, code: 'pairing_required', error: '需要配对码' },
    });
    const { client } = setup({ credential });
    const res = await client.readToken();
    expect(res).toMatchObject({ ok: false, code: 'pairing_required', error: '需要配对码' });
    expect(client.getState().tokenLoaded).toBe(false);
  });

  it('pair requires a working forward first', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('devices')) return { ok: true, code: 0, stdout: '', stderr: '' };
      if (args.includes('connect')) return { ok: false, code: 1, stdout: '', stderr: 'x' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ adb });
    const res = await client.pair();
    expect(res.ok).toBe(false);
    expect(res.code).toBe('adb_connect_failed');
  });

  it('pair issues a credential and reports the expiry', async () => {
    const { client } = setup();
    const res = await client.pair();
    expect(res).toMatchObject({ ok: true, paired: true, deviceId: 'dev-1', expiresInMs: 3600000 });
    expect(client.getState().tokenLoaded).toBe(true);
  });

  it('pair forwards a force flag and clears state on failure', async () => {
    const credential = makeCredential({ ensure: { ok: false, code: 'pairing_required', error: '码不对' } });
    const { client } = setup({ credential });
    const res = await client.pair({ force: true });
    expect(res).toMatchObject({ ok: false, code: 'pairing_required' });
    expect(credential.ensure).toHaveBeenCalledWith({ deviceId: 'dev-1', force: true });
    expect(client.getState().tokenLoaded).toBe(false);
  });

  it('credentialInfo exposes the description without a private key', () => {
    const { client } = setup();
    expect(client.credentialInfo()).toMatchObject({ paired: true, deviceId: 'dev-1' });
  });
});

describe('device link enrollment', () => {
  function identityAdb(extra = {}) {
    return makeAdb((args) => {
      if (args.includes('cat') && args.includes(STATUS_REMOTE)) {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            identity: { device_id: 'dev-1', public_key_b64: 'PUBKEY', key_private_location: true },
          }),
          stderr: '',
        };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
  }

  it('registers through the loopback admin port on first read', async () => {
    const http = makeHttp((req) => {
      if (req.url.includes(':8793') && req.url.endsWith('/devices/register')) {
        return { status: 200, body: JSON.stringify({ ok: true, deviceId: 'dev-1', registeredAt: 42 }), ok: true };
      }
      return { status: 0, body: '', ok: false, error: 'refused' };
    });
    const credential = makeCredential({ describe: { paired: false, usable: false, deviceId: '' } });
    const { client } = setup({ http, credential, adb: identityAdb() });
    const res = await client.readToken();
    expect(res).toMatchObject({ ok: true, enroll: expect.objectContaining({ ok: true, deviceId: 'dev-1', registeredAt: 42 }) });
    const registerCall = http.calls.find((c) => c.url.endsWith('/devices/register'));
    expect(registerCall.method).toBe('POST');
    expect(JSON.parse(registerCall.body)).toMatchObject({
      deviceId: 'dev-1',
      publicKey: 'PUBKEY',
      userId: 'local',
      platform: 'android',
      source: 'auto',
    });
    expect(client.getState().registration).toMatchObject({ reg_state: 're_registered', registration_source: 'auto' });
  });

  it('dedupes a repeated registration for the same device', async () => {
    const http = makeHttp((req) => {
      if (req.url.includes(':8793')) {
        return { status: 200, body: JSON.stringify({ ok: true, deviceId: 'dev-1', alreadyEnrolled: true, registeredAt: 7 }), ok: true };
      }
      return { status: 200, body: '{"ok":true}', ok: true };
    });
    // A cold credential keeps readToken on the non-cached path, so the second
    // call reaches the enrollment map again.
    const credential = makeCredential({ describe: { paired: false, usable: false, deviceId: '' } });
    const { client } = setup({ http, credential, adb: identityAdb() });
    const res = await client.readToken();
    await client.readToken(true);
    const second = await client.readToken(true);
    expect(second.enroll).toMatchObject({ ok: true, deduped: true, alreadyEnrolled: true });
    expect(client.getState().registration).toMatchObject({ reg_state: 'registered' });
    const registers = http.calls.filter((c) => c.url.endsWith('/devices/register'));
    expect(registers).toHaveLength(1);
  });

  it('reports an unreachable admin port as admin_unreachable', async () => {
    const http = makeHttp((req) =>
      req.url.includes(':8793')
        ? { status: 0, body: '', ok: false, error: 'connect ECONNREFUSED' }
        : { status: 200, body: '{"ok":true}', ok: true }
    );
    const credential = makeCredential({ describe: { paired: false, usable: false, deviceId: '' } });
    const { client } = setup({ http, credential, adb: identityAdb() });
    const res = await client.readToken();
    expect(res.enroll).toMatchObject({ ok: false, code: 'admin_unreachable' });
    expect(client.getState().registration).toMatchObject({ reg_state: 'unregistered', code: 'admin_unreachable' });
  });

  it('reports a legacy bridge with no public key', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('cat')) {
        return { ok: true, code: 0, stdout: JSON.stringify({ identity: { device_id: 'dev-1' } }), stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const credential = makeCredential({ describe: { paired: false, usable: false, deviceId: '' } });
    const { client, http } = setup({ adb, credential });
    const res = await client.readToken();
    expect(res.enroll).toMatchObject({ ok: false, code: 'public_key_missing' });
    expect(http.calls.some((c) => c.url.endsWith('/devices/register'))).toBe(false);
  });

  it('surfaces the admin quota error verbatim', async () => {
    const http = makeHttp((req) => {
      if (req.url.includes(':8793')) {
        return {
          status: 400,
          body: JSON.stringify({ ok: false, code: 'device_limit_reached', used: 5, max: 5 }),
          ok: false,
        };
      }
      return { status: 200, body: '{"ok":true}', ok: true };
    });
    const credential = makeCredential({ describe: { paired: false, usable: false, deviceId: '' } });
    const { client } = setup({ http, credential, adb: identityAdb() });
    const res = await client.readToken();
    expect(res.enroll).toMatchObject({ ok: false, code: 'device_limit_reached', used: 5, max: 5 });
    expect(res.enroll.error).toBeUndefined();
  });

  it('labels a non-400 admin failure with its status', async () => {
    const http = makeHttp((req) => {
      if (req.url.includes(':8793')) return { status: 503, body: '{}', ok: false };
      return { status: 200, body: '{"ok":true}', ok: true };
    });
    const credential = makeCredential({ describe: { paired: false, usable: false, deviceId: '' } });
    const { client } = setup({ http, credential, adb: identityAdb() });
    const res = await client.readToken();
    expect(res.enroll).toMatchObject({ ok: false, code: 'admin_http_503' });
    expect(res.enroll.error).toContain('HTTP 503');
  });

  it('probes /state before re-reading the device identity on a warm credential', async () => {
    const http = makeHttp((req) => {
      if (req.url.includes(':8793') && req.url.endsWith('/state')) {
        return {
          status: 200,
          body: JSON.stringify({ registry: { devices: [{ deviceId: 'dev-1', registeredAt: 99, regSource: 'manual' }] } }),
          ok: true,
        };
      }
      return { status: 200, body: '{"ok":true}', ok: true };
    });
    const { client, adb } = setup({ http });
    const res = await client.readToken();
    expect(res).toMatchObject({ ok: true, cached: true, deviceId: 'dev-1' });
    // The server already knows this device → status.json is not read again.
    expect(adb.calls.some((c) => c.args.includes(STATUS_REMOTE))).toBe(false);
    expect(client.getState().registration).toMatchObject({
      reg_state: 'registered',
      registration_source: 'manual',
      last_reg_ms: 99,
    });
  });

  it('re-enrolls when the admin registry no longer knows the device', async () => {
    const http = makeHttp((req) => {
      if (req.url.includes(':8793') && req.url.endsWith('/state')) {
        return { status: 200, body: JSON.stringify({ registry: { devices: [] } }), ok: true };
      }
      if (req.url.includes(':8793')) {
        return { status: 200, body: JSON.stringify({ ok: true, deviceId: 'dev-1', registeredAt: 5 }), ok: true };
      }
      return { status: 200, body: '{"ok":true}', ok: true };
    });
    const { client, adb } = setup({ http });
    const res = await client.readToken();
    expect(adb.calls.some((c) => c.args.includes(STATUS_REMOTE))).toBe(true);
    expect(res).toMatchObject({ ok: true });
    expect(client.getState().registration).toMatchObject({ reg_state: 're_registered' });
  });

  it('backs off for the process when /state has an unexpected shape', async () => {
    const http = makeHttp((req) =>
      req.url.includes(':8793') ? { status: 200, body: '{"nope":1}', ok: true } : { status: 200, body: '{"ok":true}', ok: true }
    );
    const { client } = setup({ http });
    await client.readToken();
    expect(client.getState().registration).toMatchObject({ code: 'admin_state_unreadable' });
    // A warm client never re-probes at all.
    const probes = http.calls.filter((c) => c.url.endsWith('/state')).length;
    await client.readToken();
    expect(http.calls.filter((c) => c.url.endsWith('/state')).length).toBe(probes);
  });

  it('backs off when the identity cannot be read during a re-enroll', async () => {
    const http = makeHttp((req) => {
      if (req.url.includes(':8793') && req.url.endsWith('/state')) {
        return { status: 200, body: JSON.stringify({ registry: { devices: [] } }), ok: true };
      }
      return { status: 200, body: '{"ok":true}', ok: true };
    });
    const adb = makeAdb((args) => {
      if (args.includes('cat')) return { ok: false, code: 1, stdout: '', stderr: 'nope' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ http, adb });
    await client.readToken();
    expect(client.getState().registration).toMatchObject({
      code: 'device_identity_unreadable',
      reg_state: 'unregistered',
    });
  });

  it('throttles the /state probe to one per interval', async () => {
    const http = makeHttp((req) => {
      if (req.url.includes(':8793') && req.url.endsWith('/state')) {
        return { status: 200, body: JSON.stringify({ registry: { devices: [] } }), ok: true };
      }
      if (req.url.includes(':8793')) {
        return { status: 200, body: JSON.stringify({ ok: true, deviceId: 'dev-1', registeredAt: 5 }), ok: true };
      }
      return { status: 200, body: '{"ok":true}', ok: true };
    });
    const { client } = setup({ http });
    await client.readToken();
    const probes = () => http.calls.filter((c) => c.url.endsWith('/state')).length;
    expect(probes()).toBe(1);

    // Warm client: no probe at all, admin port included.
    const adminCalls = http.calls.filter((c) => c.url.includes(':8793')).length;
    await client.readToken();
    expect(http.calls.filter((c) => c.url.includes(':8793')).length).toBe(adminCalls);

    // A forced re-pair goes down the identity path, which reads status.json and
    // re-registers — but still never re-probes /state inside one process.
    await client.readToken(true);
    expect(probes()).toBe(1);
  });

  it('returns null from the cached-path probe when the credential carries no deviceId', async () => {
    const credential = makeCredential({ describe: { paired: true, usable: true, deviceId: '' } });
    const http = defaultHttp();
    const { client } = setup({ credential, http });
    await expect(client.readToken()).resolves.toEqual({ ok: true, cached: true, deviceId: '' });
    // No deviceId → nothing to ask the admin port about.
    expect(http.calls.filter((c) => c.url.includes(':8793'))).toHaveLength(0);
    expect(client.getState().registration).toBeNull();
  });
});

// ── ping / status ───────────────────────────────────────────────────────────

describe('ping', () => {
  it('answers on the HTTP channel', async () => {
    const { client, adb, http } = setup();
    const res = await client.ping();
    expect(res).toEqual({ ok: true, channel: 'http', status: 200, body: '{"ok":true,"out":"hi"}' });
    const pingCall = http.calls.find((c) => c.url === 'http://127.0.0.1:8898/ping');
    expect(pingCall.method).toBe('POST');
    expect(pingCall.headers.Authorization).toBe('Bearer cert');
    expect(client.getState().lastChannel).toBe('http');
    expect(adb.calls.some((c) => c.args.includes('forward'))).toBe(true);
  });

  it('reports a forward failure verbatim', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('devices')) return { ok: true, code: 0, stdout: '', stderr: '' };
      if (args.includes('connect')) return { ok: false, code: 1, stdout: '', stderr: 'x' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ adb });
    const res = await client.ping();
    expect(res).toMatchObject({ ok: false, code: 'adb_connect_failed' });
  });

  it('passes a credential-signing failure straight through', async () => {
    const credential = makeCredential({ signedHeaders: { ok: false, code: 'pairing_required', error: '没有凭据' } });
    const { client } = setup({ credential });
    const res = await client.ping();
    expect(res).toEqual({ ok: false, code: 'pairing_required', error: '没有凭据' });
  });

  it('retries and then reports a dead bridge', async () => {
    const http = makeHttp(() => ({ status: 0, body: '', ok: false, error: 'ECONNREFUSED' }));
    const { client } = setup({ http });
    const res = await client.ping();
    expect(res).toMatchObject({ ok: false, code: 'http_ping_failed' });
    expect(res.error).toContain('桥服务无响应');
    expect(http.calls.length).toBeGreaterThanOrEqual(2);
    expect(client.getState().lastHttpError).toContain('ECONNREFUSED');
  });

  it('re-pairs once on a dead credential and then succeeds', async () => {
    let calls = 0;
    const http = makeHttp((req) => {
      if (req.url.includes(':8793')) return { status: 0, body: '', ok: false, error: 'refused' };
      calls += 1;
      if (calls === 1) {
        return { status: 401, body: JSON.stringify({ code: 'credential_expired' }), ok: false };
      }
      return { status: 200, body: '{"ok":true}', ok: true };
    });
    const credential = makeCredential();
    const { client } = setup({ http, credential });
    const res = await client.ping();
    expect(res).toMatchObject({ ok: true, channel: 'http' });
    expect(credential.invalidate).toHaveBeenCalled();
  });

  it('returns immediately on a proof-of-possession rejection', async () => {
    const http = makeHttp((req) =>
      req.url.includes(':8793')
        ? { status: 0, body: '', ok: false, error: 'refused' }
        : { status: 401, body: JSON.stringify({ code: 'pop_stale' }), ok: false }
    );
    const credential = makeCredential();
    const { client } = setup({ http, credential });
    const res = await client.ping();
    expect(res).toMatchObject({ ok: false, code: 'pop_stale' });
    expect(res.error).toContain('时钟差');
    expect(credential.invalidate).not.toHaveBeenCalled();
  });

  it('gives the credential-specific hint for each dead-credential code', async () => {
    const cases = {
      credential_expired: '证书 24 小时到期了',
      device_mismatch: '换过手机',
      cert_invalid: '先配对',
    };
    for (const [code, hint] of Object.entries(cases)) {
      const http = makeHttp((req) =>
        req.url.includes(':8793')
          ? { status: 0, body: '', ok: false, error: 'refused' }
          : { status: 401, body: JSON.stringify({ code }), ok: false }
      );
      const { client } = setup({ http, credential: makeCredential() });
      const res = await client.ping();
      expect(res.error).toContain(hint);
      expect(res.code).toBe(code);
    }
  });

  it('ignores a 401 whose body is not JSON', async () => {
    const http = makeHttp((req) =>
      req.url.includes(':8793') ? { status: 0, body: '', ok: false, error: 'refused' } : { status: 401, body: '<html>', ok: false }
    );
    const { client } = setup({ http });
    const res = await client.ping();
    expect(res).toMatchObject({ ok: false, code: 'http_ping_failed' });
  });
});

describe('status', () => {
  it('parses and caches the bridge status', async () => {
    const { client } = setup();
    const res = await client.status();
    expect(res.ok).toBe(true);
    expect(res.channel).toBe('http');
    expect(res.status).toMatchObject({ ok: true, running: true, ui: true });
    expect(client.getState().lastBridgeStatus).toMatchObject({ running: true });
  });

  it('reports a non-200 status response', async () => {
    const http = makeHttp((req) =>
      req.url.includes(':8793') ? { status: 0, body: '', ok: false, error: 'x' } : { status: 503, body: 'nope', ok: false }
    );
    const { client } = setup({ http });
    const res = await client.status();
    expect(res).toMatchObject({ ok: false, code: 'http_status_failed' });
    expect(res.error).toContain('读取桥状态失败');
  });

  it('keeps an unparseable 200 body as a null status without failing', async () => {
    const http = makeHttp((req) =>
      req.url.includes(':8793') ? { status: 0, body: '', ok: false, error: 'x' } : { status: 200, body: 'nope', ok: true }
    );
    const { client } = setup({ http });
    const res = await client.status();
    expect(res).toMatchObject({ ok: true, channel: 'http', status: null });
  });

  it('re-pairs once on a dead credential before giving up', async () => {
    let n = 0;
    const http = makeHttp((req) => {
      if (req.url.includes(':8793')) return { status: 0, body: '', ok: false, error: 'refused' };
      n += 1;
      return n === 1
        ? { status: 401, body: JSON.stringify({ code: 'cert_invalid' }), ok: false }
        : { status: 401, body: JSON.stringify({ code: 'cert_invalid' }), ok: false };
    });
    const credential = makeCredential();
    const { client } = setup({ http, credential });
    const res = await client.status();
    expect(res).toMatchObject({ ok: false, code: 'cert_invalid' });
    expect(credential.invalidate).toHaveBeenCalledTimes(1);
  });

  it('passes a signing failure through', async () => {
    const credential = makeCredential({ signedHeaders: { ok: false, code: 'key_unreadable', error: '私钥读不出' } });
    const { client } = setup({ credential });
    await expect(client.status()).resolves.toEqual({
      ok: false,
      code: 'key_unreadable',
      error: '私钥读不出',
    });
  });
});

// ── probe / revive ──────────────────────────────────────────────────────────

describe('probe', () => {
  it('reads status.json over adb and reports the whole snapshot', async () => {
    const { client } = setup();
    const res = await client.probe();
    expect(res).toMatchObject({
      ok: true,
      channel: 'adb-shell',
      toolsCount: 2,
      httpPortBound: true,
      canWrite: true,
      uiAvailable: true,
      statusFresh: true,
      tokenPersisted: null,
      tokenRetired: false,
      pcReachable: null,
      pcIdleMs: null,
      deviceIdentity: expect.objectContaining({ device_id: 'dev-1' }),
    });
    expect(res.mailbox).toEqual({
      pending: 0,
      processing: 0,
      results: 0,
      tmp: 0,
      oldest_result_age_ms: 0,
      dropped: 0,
    });
  });

  it('reports device_not_found when no serial was resolved', async () => {
    const { client } = setup({ config: baseConfig({ serial: '', serialSource: 'env' }) });
    const res = await client.probe();
    expect(res).toMatchObject({ ok: false, code: 'device_not_found' });
    expect(res.error).toContain('未发现手机');
  });

  it('reports an unreadable status.json', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('cat')) return { ok: false, code: 1, stdout: '', stderr: '' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ adb });
    const res = await client.probe();
    expect(res).toMatchObject({ ok: false, code: 'probe_failed' });
    expect(res.error).toContain('桥服务可能没有在运行');
  });

  it('marks a stale snapshot and reports its age', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('cat')) {
        return { ok: true, code: 0, stdout: JSON.stringify({ ts: 1700000000000 - 400000, running: true }), stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ adb });
    const res = await client.probe();
    expect(res.statusFresh).toBe(false);
    expect(res.statusAgeMs).toBe(400000);
  });

  it('reports assistant availability from the withheld list', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('cat')) {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ ts: 1700000000000, running: true, withheld: ['amoo_ask', 'other'] }),
          stderr: '',
        };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ adb });
    const res = await client.probe();
    expect(res.assistantAvailable).toBe(false);
    expect(res.relayWithheld).toEqual(['amoo_ask', 'other']);
  });

  it('reports assistant availability as true when nothing was withheld', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('cat')) {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ ts: 1700000000000, running: true, withheld: ['something-else'], tools: ['battery'] }),
          stderr: '',
        };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ adb });
    await expect(client.probe()).resolves.toMatchObject({ assistantAvailable: true });
  });

  it('infers assistant availability from the tool list on an older bridge', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('cat')) {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ ts: 1700000000000, running: true, tools: ['battery', 'exec'] }),
          stderr: '',
        };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ adb });
    // None of the relay tools are present → the group is unavailable.
    await expect(client.probe()).resolves.toMatchObject({ assistantAvailable: false });
  });

  it('treats a missing ts as an unknown age', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('cat')) return { ok: true, code: 0, stdout: '{"running":true}', stderr: '' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ adb });
    const res = await client.probe();
    expect(res.statusAgeMs).toBeNull();
    expect(res.statusFresh).toBeNull();
    expect(res.assistantAvailable).toBeNull();
  });

  it('adopts the serial before reading status.json', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('devices')) return { ok: true, code: 0, stdout: 'A\tdevice\n', stderr: '' };
      if (args.includes('cat')) return { ok: true, code: 0, stdout: '{"running":true}', stderr: '' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ config: baseConfig({ serial: '', serialSource: 'default' }), adb });
    const res = await client.probe();
    expect(res.ok).toBe(true);
    expect(adb.calls[0].args).toEqual(['devices']);
    expect(adb.calls.some((c) => c.args[0] === '-s' && c.args[1] === 'A')).toBe(true);
  });
});

describe('revive', () => {
  it('reports a failed broadcast', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('broadcast')) return { ok: false, code: 1, stdout: '', stderr: 'not exported' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ adb });
    const res = await client.revive();
    expect(res).toMatchObject({ ok: false, code: 'revive_failed' });
    expect(res.error).toContain('not exported');
  });

  it('marks the connection warm and the forward stale after a revive', async () => {
    const { client } = setup();
    const res = await client.revive();
    expect(res).toMatchObject({ ok: true });
    expect(res.message).toContain('广播唤醒 khy-os 桥');
    expect(client.getState().connected).toBe(true);
    expect(client.getState().forwardReady).toBe(false);
  });
});

// ── call ────────────────────────────────────────────────────────────────────

describe('call', () => {
  it('counts every attempt and returns the shaped HTTP result', async () => {
    const { client } = setup();
    const res = await client.call('battery', {});
    expect(res).toEqual({ success: true, channel: 'http', tool: 'battery', out: 'hi' });
    expect(client.getState().totalCalls).toBe(1);
    expect(client.getState().lastChannel).toBe('http');
  });

  it('rejects an unknown bridge tool', async () => {
    const { client } = setup();
    const res = await client.call('nope', {});
    expect(res).toMatchObject({ success: false, code: 'unknown_tool' });
    expect(client.getState().totalCalls).toBe(1);
  });

  it('rejects invalid arguments', async () => {
    const { client } = setup();
    const res = await client.call('exec', { bogus: 1 });
    expect(res).toMatchObject({ success: false, code: 'invalid_args' });
    expect(res.error).toContain('不接受参数 bogus');
  });

  it('requires an explicit confirm for an actuating tool', async () => {
    const { client } = setup();
    const res = await client.call('exec', { cmd: 'ls' });
    expect(res).toMatchObject({ success: false, requiresConfirm: true, code: 'requires_confirm' });
    expect(res.plan).toMatchObject({
      bridgeName: 'exec',
      endpoint: 'http://127.0.0.1:8898/call',
      args: { cmd: 'ls' },
      access: 'actuate',
      tier: 'high',
    });
    expect(client.getState().totalCalls).toBe(1);
  });

  it('carries the recursive-delete warning for the dangerous tool', async () => {
    const { client } = setup();
    const res = await client.call('rm', { path: '/sdcard/x' });
    expect(res).toMatchObject({ requiresConfirm: true, code: 'requires_confirm' });
    expect(res.warning).toContain('recursive');
    expect(res.plan.tier).toBe('critical');
  });

  it('executes an actuating tool once confirmed', async () => {
    const { client, http } = setup();
    const res = await client.call('exec', { cmd: 'ls' }, { confirm: true });
    expect(res).toMatchObject({ success: true, tool: 'exec', channel: 'http' });
    expect(JSON.parse(http.calls[http.calls.length - 1].body)).toEqual({ tool: 'exec', args: { cmd: 'ls' } });
  });

  it('rejects a UI tool when the bridge reports no UI capability', async () => {
    const http = makeHttp((req) =>
      req.url.includes(':8793')
        ? { status: 0, body: '', ok: false, error: 'x' }
        : { status: 200, body: JSON.stringify({ ok: true, running: true, tools: [], ui: false }), ok: true }
    );
    const { client } = setup({ http });
    const res = await client.call('ui_tap', { x: 1 });
    expect(res).toMatchObject({ success: false, code: 'ui_tool_unavailable', requiresAccessibility: true });
    expect(res.detail).toContain('无障碍');
  });

  it('truncates a long string field at the tool cap', async () => {
    const http = makeHttp((req) =>
      req.url.includes(':8793')
        ? { status: 0, body: '', ok: false, error: 'x' }
        : { status: 200, body: JSON.stringify({ ok: true, out: 'z'.repeat(600) }), ok: true }
    );
    const { client } = setup({ http });
    const res = await client.call('battery', {});
    expect(res.truncated).toBe(true);
    expect(res.out).toContain('...[已截断，原长度 600 字符]');
  });

  it('returns a bridge-level refusal without falling back to the mailbox', async () => {
    const http = makeHttp((req) =>
      req.url.includes(':8793')
        ? { status: 0, body: '', ok: false, error: 'x' }
        : { status: 200, body: JSON.stringify({ ok: false, error: 'no such tool' }), ok: true }
    );
    const { client } = setup({ http });
    const res = await client.call('battery', {});
    expect(res).toMatchObject({ success: false, code: 'bridge_error', channel: 'http', error: 'no such tool' });
  });

  it('falls back to the mailbox when HTTP is dead', async () => {
    const http = makeHttp((req) => {
      if (req.url.includes(':8793')) return { status: 0, body: '', ok: false, error: 'x' };
      return { status: 0, body: '', ok: false, error: 'ECONNREFUSED' };
    });
    const adb = defaultAdb();
    adb.run.mockImplementation(async (argv) => {
      const args = (argv || []).map(String);
      if (args.includes('shell') && args.includes('cat') && args.some((a) => a.startsWith('/sdcard/bridge-amoobridge/result_'))) {
        return { ok: true, code: 0, stdout: '{"ok":true,"out":"from-mailbox"}', stderr: '' };
      }
      if (args.includes('devices')) {
        return { ok: true, code: 0, stdout: `List of devices attached\n${SERIAL}\tdevice\n`, stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ http, adb });
    const res = await client.call('battery', {});
    expect(res).toMatchObject({ success: true, channel: 'mailbox', out: 'from-mailbox' });
    expect(client.getState().lastChannel).toBe('mailbox');
  });

  it('reports both channels when neither answers', async () => {
    const http = makeHttp((req) => {
      if (req.url.includes(':8793')) return { status: 0, body: '', ok: false, error: 'x' };
      return { status: 0, body: '', ok: false, error: 'ECONNREFUSED' };
    });
    const { client } = setup({ http });
    const res = await client.call('battery', {});
    expect(res).toMatchObject({ success: false, code: 'both_channels_failed', channel: 'http+mailbox' });
    expect(res.error).toContain('信箱兜底也未成功');
  });

  it('honours allowMailbox:false', async () => {
    const http = makeHttp((req) => {
      if (req.url.includes(':8793')) return { status: 0, body: '', ok: false, error: 'x' };
      return { status: 0, body: '', ok: false, error: 'ECONNREFUSED' };
    });
    const { client } = setup({ http });
    const res = await client.call('battery', {}, { allowMailbox: false });
    expect(res).toMatchObject({ success: false, channel: 'http', code: 'http_call_failed' });
  });

  it('honours the mailbox kill-switch', async () => {
    const http = makeHttp((req) => {
      if (req.url.includes(':8793')) return { status: 0, body: '', ok: false, error: 'x' };
      return { status: 0, body: '', ok: false, error: 'ECONNREFUSED' };
    });
    const { client } = setup({ http, env: { KHY_PHONE_BRIDGE_MAILBOX: '0' } });
    const res = await client.call('battery', {});
    expect(res).toMatchObject({ success: false, channel: 'http', code: 'http_call_failed' });
  });

  it('reports a forward failure without touching HTTP', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('devices')) return { ok: true, code: 0, stdout: '', stderr: '' };
      if (args.includes('connect')) return { ok: false, code: 1, stdout: '', stderr: 'x' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ adb });
    const res = await client.call('battery', {});
    expect(res).toMatchObject({ success: false, code: 'adb_connect_failed' });
  });

  it('delegates mailboxCall and mailboxSweep', async () => {
    const { client, adb } = setup({
      adb: makeAdb((args) => {
        if (args.includes('shell') && args.includes('cat')) {
          return { ok: true, code: 0, stdout: '{"ok":true,"out":"mb"}', stderr: '' };
        }
        return { ok: true, code: 0, stdout: '', stderr: '' };
      }),
    });
    await expect(client.mailboxCall('battery', {})).resolves.toMatchObject({
      ok: true,
      channel: 'mailbox',
    });
    // The mailbox argv is wrapped with -s by the client, not by the policy.
    const pushed = adb.calls.find((c) => c.args.includes('push'));
    expect(pushed.args.slice(0, 2)).toEqual(['-s', SERIAL]);
  });

  it('does not inject -s for a placeholder default serial', async () => {
    const { client, adb } = setup({
      config: baseConfig({ serial: '1.2.3.4:5555', serialSource: 'default' }),
      adb: makeAdb(() => ({ ok: true, code: 0, stdout: '', stderr: '' })),
    });
    await client.mailboxSweep();
    expect(adb.calls[0].args).toEqual(['shell', 'ls', '-1', '/sdcard/bridge-amoobridge']);
  });

  it('leaves the argv untouched when there is no serial to inject', async () => {
    const { client, adb } = setup({
      config: baseConfig({ serial: '' }),
      adb: makeAdb(() => ({ ok: true, code: 0, stdout: '', stderr: '' })),
    });
    await client.mailboxSweep();
    expect(adb.calls[0].args).toEqual(['shell', 'ls', '-1', '/sdcard/bridge-amoobridge']);
  });
});

// ── transfers ───────────────────────────────────────────────────────────────

describe('pullFile', () => {
  it('rejects a relative device path and a missing host path', async () => {
    const { client } = setup();
    expect(await client.pullFile({ remotePath: 'sdcard/a.jpg', localPath: 'x' })).toMatchObject({
      ok: false,
      code: 'invalid_path',
    });
    expect(await client.pullFile({ remotePath: '/sdcard/a.jpg', localPath: '' })).toMatchObject({
      ok: false,
      code: 'invalid_path',
    });
  });

  it('creates the host parent directory and reports the landed size', async () => {
    const local = path.join(tmpRoot, 'pull', 'a.jpg');
    const { client, adb } = setup();
    const res = await client.pullFile({ remotePath: '/sdcard/a.jpg', localPath: local });
    expect(res).toMatchObject({ ok: true, remotePath: '/sdcard/a.jpg', localPath: local });
    expect(fs.existsSync(path.dirname(local))).toBe(true);
    expect(adb.calls.some((c) => c.args.includes('pull'))).toBe(true);
  });

  it('refuses a file above the transfer cap before pulling it', async () => {
    const local = path.join(tmpRoot, 'pull-big', 'a.bin');
    const adb = makeAdb((args) => {
      if (args.includes('wc')) return { ok: true, code: 0, stdout: String(600 * 1024 * 1024), stderr: '' };
      if (args.includes('devices')) {
        return { ok: true, code: 0, stdout: `List of devices attached\n${SERIAL}\tdevice\n`, stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ adb });
    const res = await client.pullFile({ remotePath: '/sdcard/a.bin', localPath: local, maxBytes: 1024 });
    expect(res).toMatchObject({ ok: false, code: 'too_large' });
    expect(res.error).toContain('超过单次上限');
    expect(fs.existsSync(local)).toBe(false);
  });

  it('reports an adb pull failure', async () => {
    const local = path.join(tmpRoot, 'pull-fail', 'a.jpg');
    const adb = makeAdb((args) => {
      if (args.includes('pull')) return { ok: false, code: 1, stdout: '', stderr: 'remote object not found' };
      if (args.includes('devices')) {
        return { ok: true, code: 0, stdout: `List of devices attached\n${SERIAL}\tdevice\n`, stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ adb });
    const res = await client.pullFile({ remotePath: '/sdcard/a.jpg', localPath: local });
    expect(res).toMatchObject({ ok: false, code: 'adb_pull_failed' });
    expect(res.error).toContain('remote object not found');
  });

  it('propagates a connect failure', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('devices')) return { ok: true, code: 0, stdout: '', stderr: '' };
      if (args.includes('connect')) return { ok: false, code: 1, stdout: '', stderr: 'x' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ adb });
    const res = await client.pullFile({ remotePath: '/sdcard/a.jpg', localPath: path.join(tmpRoot, 'p2', 'a.jpg') });
    expect(res).toMatchObject({ ok: false, code: 'adb_connect_failed' });
  });
});

describe('pushFile', () => {
  it('rejects a missing host file and a relative device path', async () => {
    const { client } = setup();
    expect(await client.pushFile({ localPath: '', remotePath: '/sdcard/a' })).toMatchObject({
      ok: false,
      code: 'invalid_path',
    });
    expect(await client.pushFile({ localPath: 'x', remotePath: 'sdcard/a' })).toMatchObject({
      ok: false,
      code: 'invalid_path',
    });
  });

  it('reports an unreadable host file', async () => {
    const { client } = setup();
    const res = await client.pushFile({
      localPath: path.join(tmpRoot, 'nope.bin'),
      remotePath: '/sdcard/Download/nope.bin',
    });
    expect(res).toMatchObject({ ok: false, code: 'local_file_missing' });
  });

  it('rejects a directory as the host source', async () => {
    const { client } = setup();
    const res = await client.pushFile({ localPath: tmpRoot, remotePath: '/sdcard/x' });
    expect(res).toMatchObject({ ok: false, code: 'invalid_path' });
    expect(res.error).toContain('不是文件');
  });

  it('rejects an oversized host file', async () => {
    const big = path.join(tmpRoot, 'big.bin');
    fs.writeFileSync(big, 'xx', 'utf8');
    const { client } = setup();
    const res = await client.pushFile({ localPath: big, remotePath: '/sdcard/big.bin', maxBytes: 1 });
    expect(res).toMatchObject({ ok: false, code: 'too_large' });
  });

  it('creates the remote directory and pushes', async () => {
    const local = path.join(tmpRoot, 'app.apk');
    fs.writeFileSync(local, 'apk', 'utf8');
    const { client, adb } = setup();
    const res = await client.pushFile({ localPath: local, remotePath: '/sdcard/Download/app.apk' });
    expect(res).toEqual({ ok: true, localPath: local, remotePath: '/sdcard/Download/app.apk', bytes: 3 });
    expect(adb.calls.some((c) => c.args.includes('mkdir'))).toBe(true);
    expect(adb.calls.some((c) => c.args.includes('push'))).toBe(true);
  });

  it('reports a failed remote mkdir', async () => {
    const local = path.join(tmpRoot, 'app2.apk');
    fs.writeFileSync(local, 'apk', 'utf8');
    const adb = makeAdb((args) => {
      if (args.includes('mkdir')) return { ok: false, code: 1, stdout: '', stderr: 'Read-only file system' };
      if (args.includes('devices')) {
        return { ok: true, code: 0, stdout: `List of devices attached\n${SERIAL}\tdevice\n`, stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ adb });
    const res = await client.pushFile({ localPath: local, remotePath: '/sdcard/Download/app2.apk' });
    expect(res).toMatchObject({ ok: false, code: 'adb_mkdir_failed' });
    expect(res.error).toContain('Read-only file system');
  });

  it('reports a failed push', async () => {
    const local = path.join(tmpRoot, 'app3.apk');
    fs.writeFileSync(local, 'apk', 'utf8');
    const adb = makeAdb((args) => {
      if (args.includes('push')) return { ok: false, code: 1, stdout: '', stderr: 'no space' };
      if (args.includes('devices')) {
        return { ok: true, code: 0, stdout: `List of devices attached\n${SERIAL}\tdevice\n`, stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ adb });
    const res = await client.pushFile({ localPath: local, remotePath: '/sdcard/app3.apk' });
    expect(res).toMatchObject({ ok: false, code: 'adb_push_failed' });
  });
});

// ── scan / collect ──────────────────────────────────────────────────────────

describe('scanFiles', () => {
  function findAdb(lines) {
    return makeAdb((args) => {
      if (args.includes('find')) return { ok: true, code: 0, stdout: lines.join('\n'), stderr: '' };
      if (args.includes('stat')) return { ok: true, code: 0, stdout: '2048 1700000000', stderr: '' };
      if (args.includes('devices')) {
        return { ok: true, code: 0, stdout: `List of devices attached\n${SERIAL}\tdevice\n`, stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
  }

  it('rejects a relative directory', async () => {
    const { client } = setup();
    const res = await client.scanFiles({ remoteDir: 'sdcard/DCIM' });
    expect(res).toMatchObject({ ok: false, code: 'invalid_path' });
  });

  it('enumerates, sizes and buckets the requested types', async () => {
    const { client } = setup({
      adb: findAdb(['/sdcard/DCIM/a.jpg', '/sdcard/DCIM/b.mp4', '/sdcard/DCIM/notes.txt']),
    });
    const res = await client.scanFiles({ remoteDir: '/sdcard/DCIM', types: ['image', 'video'] });
    expect(res.ok).toBe(true);
    expect(res.entries).toHaveLength(2);
    expect(res.counts).toEqual({ image: 1, video: 1 });
    expect(res.skipped).toEqual([
      { remotePath: '/sdcard/DCIM/notes.txt', reason: 'type-not-requested', type: 'text' },
    ]);
    expect(res.entries[0]).toMatchObject({ bytes: 2048, mtimeMs: 1700000000000 });
  });

  it('skips files whose extension is unknown', async () => {
    const { client } = setup({ adb: findAdb(['/sdcard/DCIM/weird.qqq']) });
    const res = await client.scanFiles({ remoteDir: '/sdcard/DCIM' });
    expect(res.entries).toEqual([]);
    expect(res.skipped).toEqual([{ remotePath: '/sdcard/DCIM/weird.qqq', reason: 'unknown-type' }]);
  });

  it('drops files older than the requested window', async () => {
    const { client } = setup({ adb: findAdb(['/sdcard/DCIM/a.jpg']) });
    const res = await client.scanFiles({ remoteDir: '/sdcard/DCIM', sinceMs: 1700000000000 + 1 });
    expect(res.entries).toEqual([]);
    expect(res.sinceUnknown).toBe(0);
    expect(res.skipped[0]).toMatchObject({ reason: 'older-than-window' });
  });

  it('counts files whose mtime is unknown', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('find')) return { ok: true, code: 0, stdout: '/sdcard/DCIM/a.jpg', stderr: '' };
      if (args.includes('stat')) return { ok: false, code: 1, stdout: '', stderr: 'no stat' };
      if (args.includes('wc')) return { ok: true, code: 0, stdout: '99', stderr: '' };
      if (args.includes('devices')) {
        return { ok: true, code: 0, stdout: `List of devices attached\n${SERIAL}\tdevice\n`, stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ adb });
    const res = await client.scanFiles({ remoteDir: '/sdcard/DCIM', sinceMs: 1 });
    expect(res.sinceUnknown).toBe(1);
    expect(res.entries[0]).toMatchObject({ bytes: 99, mtimeMs: null });
  });

  it('reports a failed enumeration', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('find')) return { ok: false, code: 1, stdout: '', stderr: 'find: permission denied' };
      if (args.includes('devices')) {
        return { ok: true, code: 0, stdout: `List of devices attached\n${SERIAL}\tdevice\n`, stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ adb });
    const res = await client.scanFiles({ remoteDir: '/sdcard/DCIM' });
    expect(res).toMatchObject({ ok: false, code: 'adb_find_failed' });
    expect(res.error).toContain('permission denied');
  });
});

describe('collectFiles', () => {
  function collectAdb(files) {
    return makeAdb((args) => {
      if (args.includes('find')) {
        return { ok: true, code: 0, stdout: files.join('\n'), stderr: '' };
      }
      if (args.includes('stat')) return { ok: true, code: 0, stdout: '100 1700000000', stderr: '' };
      if (args.includes('pull')) {
        const local = args[args.length - 1];
        fs.writeFileSync(local, 'payload', 'utf8');
        return { ok: true, code: 0, stdout: '1 file pulled', stderr: '' };
      }
      if (args.includes('devices')) {
        return { ok: true, code: 0, stdout: `List of devices attached\n${SERIAL}\tdevice\n`, stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
  }

  it('rejects a relative directory and a missing host directory', async () => {
    const { client } = setup();
    expect(await client.collectFiles({ remoteDir: 'sdcard/x', localDir: 'out' })).toMatchObject({
      ok: false,
      code: 'invalid_path',
    });
    expect(await client.collectFiles({ remoteDir: '/sdcard/x', localDir: '' })).toMatchObject({
      ok: false,
      code: 'invalid_path',
    });
  });

  it('pulls the files and writes a manifest', async () => {
    const localDir = path.join(tmpRoot, 'collect', 'run1');
    const { client } = setup({
      adb: collectAdb(['/sdcard/DCIM/Camera/a.jpg', '/sdcard/DCIM/Camera/b.jpg']),
    });
    const res = await client.collectFiles({ remoteDir: '/sdcard/DCIM', localDir });
    expect(res.ok).toBe(true);
    expect(res.totalBytes).toBe(200);
    expect(res.manifest.counts).toEqual({ image: 2 });
    const manifest = JSON.parse(fs.readFileSync(path.join(localDir, 'manifest.json'), 'utf8'));
    expect(manifest).toMatchObject({ schema: 'khy-phone-collect/1', remoteDir: '/sdcard/DCIM' });
    expect(manifest.files).toHaveLength(2);
    expect(fs.readFileSync(res.manifest.files[0].localPath, 'utf8')).toBe('payload');
  });

  it('buckets by type when asked', async () => {
    const localDir = path.join(tmpRoot, 'collect', 'run2');
    const { client } = setup({ adb: collectAdb(['/sdcard/DCIM/a.jpg', '/sdcard/DCIM/s.mp4']) });
    const res = await client.collectFiles({ remoteDir: '/sdcard/DCIM', localDir, bucketByType: true });
    expect(res.manifest.files.map((f) => f.type).sort()).toEqual(['image', 'video']);
    expect(res.manifest.files[0].localPath).toContain(path.join(localDir, 'image', 'DCIM'));
  });

  it('records an unavailable root and keeps going', async () => {
    const localDir = path.join(tmpRoot, 'collect', 'run3');
    const adb = makeAdb((args) => {
      if (args.includes('find')) {
        return args[args.length - 3] === '/sdcard/DCIM'
          ? { ok: true, code: 0, stdout: '/sdcard/DCIM/a.jpg', stderr: '' }
          : { ok: false, code: 1, stdout: '', stderr: 'No such file or directory' };
      }
      if (args.includes('stat')) return { ok: true, code: 0, stdout: '10 1700000000', stderr: '' };
      if (args.includes('pull')) {
        fs.writeFileSync(args[args.length - 1], 'x', 'utf8');
        return { ok: true, code: 0, stdout: '', stderr: '' };
      }
      if (args.includes('devices')) {
        return { ok: true, code: 0, stdout: `List of devices attached\n${SERIAL}\tdevice\n`, stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ adb });
    const res = await client.collectFiles({ remoteDirs: ['/sdcard/DCIM', '/sdcard/Music'], localDir });
    expect(res.ok).toBe(true);
    expect(res.manifest.roots).toHaveLength(2);
    expect(res.manifest.skipped).toContainEqual(expect.objectContaining({ reason: 'root_unavailable' }));
  });

  it('skips a file above the per-file cap and one that breaks the total budget', async () => {
    const localDir = path.join(tmpRoot, 'collect', 'run4');
    const adb = makeAdb((args) => {
      if (args.includes('find')) {
        return { ok: true, code: 0, stdout: '/sdcard/DCIM/a.jpg\n/sdcard/DCIM/b.jpg', stderr: '' };
      }
      if (args.includes('stat')) return { ok: true, code: 0, stdout: '5000 1700000000', stderr: '' };
      if (args.includes('devices')) {
        return { ok: true, code: 0, stdout: `List of devices attached\n${SERIAL}\tdevice\n`, stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ adb });
    const res = await client.collectFiles({
      remoteDir: '/sdcard/DCIM',
      localDir,
      maxTotalBytes: 6000,
      maxBytes: 100000,
    });
    // The first file fits the per-file cap and half the total budget; the second
    // would blow the total, so it is reported instead of silently dropped.
    expect(res.manifest.files).toHaveLength(1);
    expect(res.manifest.skipped).toContainEqual(expect.objectContaining({ reason: 'total_cap', bytes: 5000 }));
    expect(res.totalBytes).toBe(5000);
  });

  it('skips a file above the per-file cap', async () => {
    const localDir = path.join(tmpRoot, 'collect', 'run4b');
    const { client } = setup({
      adb: collectAdb(['/sdcard/DCIM/a.jpg', '/sdcard/DCIM/b.jpg']),
    });
    const res = await client.collectFiles({
      remoteDir: '/sdcard/DCIM',
      localDir,
      maxBytes: 50,
    });
    expect(res.manifest.files).toEqual([]);
    expect(res.manifest.skipped).toEqual([
      { remotePath: '/sdcard/DCIM/a.jpg', reason: 'too_large', bytes: 100 },
      { remotePath: '/sdcard/DCIM/b.jpg', reason: 'too_large', bytes: 100 },
    ]);
  });

  it('stops at the file-count budget', async () => {
    const localDir = path.join(tmpRoot, 'collect', 'run5');
    const { client } = setup({
      adb: collectAdb(['/sdcard/DCIM/a.jpg', '/sdcard/DCIM/b.jpg', '/sdcard/DCIM/c.jpg']),
    });
    const res = await client.collectFiles({ remoteDir: '/sdcard/DCIM', localDir, maxFiles: 2 });
    expect(res.manifest.files).toHaveLength(2);
    expect(res.manifest.skipped).toContainEqual(expect.objectContaining({ reason: 'budget' }));
  });

  it('records a failed pull', async () => {
    const localDir = path.join(tmpRoot, 'collect', 'run6');
    const adb = makeAdb((args) => {
      if (args.includes('find')) return { ok: true, code: 0, stdout: '/sdcard/DCIM/a.jpg', stderr: '' };
      if (args.includes('stat')) return { ok: true, code: 0, stdout: '10 1700000000', stderr: '' };
      if (args.includes('pull')) return { ok: false, code: 1, stdout: '', stderr: 'pull failed hard' };
      if (args.includes('devices')) {
        return { ok: true, code: 0, stdout: `List of devices attached\n${SERIAL}\tdevice\n`, stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ adb });
    const res = await client.collectFiles({ remoteDir: '/sdcard/DCIM', localDir });
    expect(res.ok).toBe(true);
    expect(res.manifest.skipped).toContainEqual(
      expect.objectContaining({ reason: 'pull_failed', error: 'pull failed hard' })
    );
  });
});

// ── doctor ──────────────────────────────────────────────────────────────────

describe('doctor', () => {
  it('returns a green one-page report when everything works', async () => {
    const { client } = setup();
    const res = await client.doctor();
    expect(res.ok).toBe(true);
    expect(res.ready).toBe(true);
    const names = res.checks.map((c) => c.name);
    expect(names).toEqual([
      'adb 可执行文件',
      '设备在场',
      'HTTP 通道',
      '串号已解析',
      '桥心跳',
      '设备身份（私钥在私有目录）',
      '本机凭据（设备签发的证书）',
      '采集通道',
    ]);
    expect(res.next).toEqual([]);
    expect(res.checks.find((c) => c.name === 'HTTP 通道').detail).toContain('/ping 已回');
    expect(res.checks.find((c) => c.name === '本机凭据（设备签发的证书）').detail).toContain('可用');
  });

  it('lists the next steps when the phone is absent', async () => {
    scanModule.scanHostPorts.mockResolvedValue({
      ok: false,
      openPorts: [],
      elapsedMs: 400,
      refused: 2,
      unreachable: 0,
      timedOutCount: 0,
    });
    const adb = makeAdb((args) => {
      if (args.includes('devices')) return { ok: true, code: 0, stdout: 'List of devices attached\n', stderr: '' };
      if (args.includes('connect')) return { ok: false, code: 1, stdout: '', stderr: 'x' };
      if (args.includes('ls')) return { ok: false, code: 1, stdout: '', stderr: 'no perms' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ config: baseConfig({ serial: '192.168.2.46:9999', serialSource: 'auto' }), adb });
    const res = await client.doctor();
    expect(res.ready).toBe(false);
    expect(res.next.join('\n')).toContain('手机没连上');
    expect(res.next.join('\n')).toContain('khy phone revive');
    expect(res.checks.find((c) => c.name === '上次手机端口扫描').detail).toContain('拒绝 2');
    expect(res.checks.find((c) => c.name === '采集通道').ok).toBe(false);
    expect(res.checks.find((c) => c.name === '串号已解析')).toMatchObject({
      ok: true,
      detail: '192.168.2.46:9999（auto）',
    });
  });

  it('flags a stale status.json and a misplaced private key', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('cat') && args.includes(STATUS_REMOTE)) {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            ts: 1700000000000 - 400000,
            running: true,
            tools: ['battery'],
            ui: true,
            identity: { device_id: 'dev-1', key_private_location: false, key_path: '/sdcard/k' },
          }),
          stderr: '',
        };
      }
      if (args.includes('devices')) {
        return { ok: true, code: 0, stdout: `List of devices attached\n${SERIAL}\tdevice\n`, stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ adb });
    const res = await client.doctor();
    expect(res.ready).toBe(false);
    const identity = res.checks.find((c) => c.name === '设备身份（私钥在私有目录）');
    expect(identity.ok).toBe(false);
    expect(identity.detail).toContain('不在');
    expect(res.next.join('\n')).toContain('私钥不在 App 私有目录');
    expect(res.next.join('\n')).toContain('status.json 停更');
    expect(res.checks.find((c) => c.name === '桥心跳').detail).toContain('未更新');
  });

  it('reports a bridge with no identity block', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('cat')) return { ok: true, code: 0, stdout: '{"running":true,"tools":[]}', stderr: '' };
      if (args.includes('devices')) {
        return { ok: true, code: 0, stdout: `List of devices attached\n${SERIAL}\tdevice\n`, stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ adb });
    const res = await client.doctor();
    expect(res.checks.find((c) => c.name === '设备身份（私钥在私有目录）').detail).toContain('旧版桥未上报');
  });

  it('reports an unpaired credential', async () => {
    const credential = makeCredential({ describe: { paired: false, usable: false, deviceId: '', expiresInMs: 0 } });
    const { client } = setup({ credential });
    const res = await client.doctor();
    expect(res.checks.find((c) => c.name === '本机凭据（设备签发的证书）').detail).toContain('未配对');
    expect(res.next.join('\n')).toContain('配对一次即可');
    expect(res.ready).toBe(false);
  });

  it('reports an expired credential with its remaining lifetime', async () => {
    const credential = makeCredential({ describe: { expiresInMs: 600000 } });
    const { client } = setup({ credential });
    const res = await client.doctor();
    expect(res.checks.find((c) => c.name === '本机凭据（设备签发的证书）').detail).toContain('10 分钟');
  });

  it('reports a forward that is up but a bridge that does not answer', async () => {
    const http = makeHttp((req) => {
      if (req.url.includes(':8793')) return { status: 0, body: '', ok: false, error: 'x' };
      return { status: 0, body: '', ok: false, error: 'ECONNREFUSED' };
    });
    const { client } = setup({ http });
    const res = await client.doctor();
    const httpCheck = res.checks.find((c) => c.name === 'HTTP 通道');
    expect(httpCheck.ok).toBe(false);
    expect(httpCheck.detail).toContain('转发已建立但 HTTP 无响应');
    expect(res.next.join('\n')).toContain('HTTP 没回应');
  });
});

// ── extra branch coverage ───────────────────────────────────────────────────

describe('additional shell branches', () => {
  it('treats an unreadable network interface list as "off subnet"', async () => {
    jest.spyOn(os, 'networkInterfaces').mockImplementation(() => {
      throw new Error('no interfaces');
    });
    const { client } = setup({
      config: baseConfig({ serial: '192.168.2.46:9999', serialSource: 'auto' }),
      adb: unreachableAdb(),
    });
    const res = await client.ensureConnected();
    // local === '' so the subnet check is skipped and the scan still runs.
    expect(scanModule.scanHostPorts).toHaveBeenCalled();
    expect(res.ok).toBe(false);
  });

  it('skips the discovery broadcast when no discovery file can be resolved', async () => {
    jest.spyOn(os, 'homedir').mockImplementation(() => {
      throw new Error('no home');
    });
    const adb = makeAdb((args) => {
      if (args.includes('devices')) return { ok: true, code: 0, stdout: 'A\tdevice\n', stderr: '' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({
      env: {},
      config: baseConfig({ serial: '', serialSource: 'default' }),
      adb,
    });
    const res = await client.detectSerial();
    expect(res).toMatchObject({ ok: true, serial: 'A', serialSource: 'auto' });
  });

  it('scans the host remembered by an in-process auto-detection', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('devices')) return { ok: true, code: 0, stdout: '192.168.2.31:5555\tdevice\n', stderr: '' };
      if (args.includes('connect')) return { ok: false, code: 1, stdout: '', stderr: 'unable to connect' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client, config } = setup({
      env: {},
      config: baseConfig({ serial: '', serialSource: 'default' }),
      adb,
    });
    await client.detectSerial();
    expect(config.serial).toBe('192.168.2.31:5555');
    // A later attempt remembers that endpoint even though the discovery file is
    // not writable here.
    const res = await client.ensureConnected({ force: true });
    expect(res).toMatchObject({ ok: true, connected: true, reused: true });
  });

  it('does not adopt a detected serial that already matches the config', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('devices')) {
        return { ok: true, code: 0, stdout: `List of devices attached\n${SERIAL}\tdevice\n`, stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client, config } = setup({
      config: baseConfig({ serial: SERIAL, serialSource: 'default' }),
      adb,
    });
    const res = await client.detectSerial();
    expect(res).toMatchObject({ ok: true, serial: SERIAL });
    expect(config.serialSource).toBe('default');
    expect(client.getState().autoSerial).toBeNull();
  });

  it('connects directly when the serial is absent from the device list', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('devices')) return { ok: true, code: 0, stdout: 'List of devices attached\n', stderr: '' };
      if (args.includes('connect')) return { ok: true, code: 0, stdout: 'connected', stderr: '' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ adb });
    const res = await client.ensureConnected();
    expect(res).toMatchObject({ ok: true, connected: true, connected_now: true });
    expect(client.getState().connected).toBe(true);
  });

  it('reports an unparseable device identity file', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('cat')) return { ok: true, code: 0, stdout: 'not json', stderr: '' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const credential = makeCredential({ describe: { paired: false, usable: false, deviceId: '' } });
    const { client } = setup({ adb, credential });
    const res = await client.readToken();
    expect(res).toMatchObject({ ok: false, code: 'device_identity_missing' });
  });

  it('reports an unparseable status.json during a probe', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('cat')) return { ok: true, code: 0, stdout: 'not json', stderr: '' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ adb });
    const res = await client.probe();
    expect(res.ok).toBe(true);
    expect(res.toolsCount).toBeNull();
    expect(res.statusAgeMs).toBeNull();
  });

  it('reports a local directory that cannot be created during a pull', async () => {
    const blocker = path.join(tmpRoot, 'blocker.file');
    fs.writeFileSync(blocker, 'x', 'utf8');
    const { client } = setup();
    const res = await client.pullFile({
      remotePath: '/sdcard/a.jpg',
      localPath: path.join(blocker, 'sub', 'a.jpg'),
    });
    expect(res).toMatchObject({ ok: false, code: 'local_dir_unwritable' });
  });

  it('reports a file whose size and mtime are both unknown', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('find')) return { ok: true, code: 0, stdout: '/sdcard/DCIM/a.jpg', stderr: '' };
      if (args.includes('stat')) return { ok: false, code: 1, stdout: '', stderr: 'no stat' };
      if (args.includes('wc')) return { ok: false, code: 1, stdout: '', stderr: 'no wc' };
      if (args.includes('devices')) {
        return { ok: true, code: 0, stdout: `List of devices attached\n${SERIAL}\tdevice\n`, stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ adb });
    const res = await client.scanFiles({ remoteDir: '/sdcard/DCIM' });
    expect(res.entries[0]).toMatchObject({ bytes: null, mtimeMs: null });
  });

  it('propagates a connect failure from scanFiles and collectFiles', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('devices')) return { ok: true, code: 0, stdout: 'List of devices attached\n', stderr: '' };
      if (args.includes('connect')) return { ok: false, code: 1, stdout: '', stderr: 'x' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ adb });
    await expect(client.scanFiles({ remoteDir: '/sdcard/DCIM' })).resolves.toMatchObject({
      ok: false,
      code: 'adb_connect_failed',
    });
    await expect(
      client.collectFiles({ remoteDir: '/sdcard/DCIM', localDir: path.join(tmpRoot, 'never') })
    ).resolves.toMatchObject({ ok: false, code: 'adb_connect_failed' });
  });

  it('reports a host directory that cannot be created for a collect', async () => {
    const blocker = path.join(tmpRoot, 'blocker2.file');
    fs.writeFileSync(blocker, 'x', 'utf8');
    const { client } = setup();
    const res = await client.collectFiles({ remoteDir: '/sdcard/DCIM', localDir: blocker });
    expect(res).toMatchObject({ ok: false, code: 'local_dir_failed' });
  });

  it('reports a manifest that cannot be written after the files landed', async () => {
    const localDir = path.join(tmpRoot, 'collect', 'manifest-block');
    fs.mkdirSync(path.join(localDir, 'manifest.json'), { recursive: true });
    const { client } = setup({
      adb: makeAdb((args) => {
        if (args.includes('find')) return { ok: true, code: 0, stdout: '/sdcard/DCIM/a.jpg', stderr: '' };
        if (args.includes('stat')) return { ok: true, code: 0, stdout: '10 1700000000', stderr: '' };
        if (args.includes('pull')) {
          fs.writeFileSync(args[args.length - 1], 'x', 'utf8');
          return { ok: true, code: 0, stdout: '', stderr: '' };
        }
        if (args.includes('devices')) {
          return { ok: true, code: 0, stdout: `List of devices attached\n${SERIAL}\tdevice\n`, stderr: '' };
        }
        return { ok: true, code: 0, stdout: '', stderr: '' };
      }),
    });
    const res = await client.collectFiles({ remoteDir: '/sdcard/DCIM', localDir });
    expect(res).toMatchObject({ ok: false, code: 'manifest_write_failed' });
    expect(res.files).toHaveLength(1);
  });

  it('reports a connect failure from pushFile', async () => {
    const local = path.join(tmpRoot, 'p4.apk');
    fs.writeFileSync(local, 'apk', 'utf8');
    const adb = makeAdb((args) => {
      if (args.includes('devices')) return { ok: true, code: 0, stdout: 'List of devices attached\n', stderr: '' };
      if (args.includes('connect')) return { ok: false, code: 1, stdout: '', stderr: 'x' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ adb });
    await expect(client.pushFile({ localPath: local, remotePath: '/sdcard/p4.apk' })).resolves.toMatchObject({
      ok: false,
      code: 'adb_connect_failed',
    });
  });

  it('propagates a readToken failure through ping, status and call', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('cat')) return { ok: false, code: 1, stdout: '', stderr: 'no status.json' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const credential = makeCredential({ describe: { paired: false, usable: false, deviceId: '' } });
    const { client } = setup({ adb, credential });
    await expect(client.ping()).resolves.toMatchObject({ ok: false, code: 'device_identity_unreadable' });
    await expect(client.status()).resolves.toMatchObject({ ok: false, code: 'device_identity_unreadable' });
    await expect(client.call('battery', {})).resolves.toMatchObject({
      success: false,
      code: 'device_identity_unreadable',
    });
  });

  it('treats an unrecognised 401 code as an ordinary failure', async () => {
    const http = makeHttp((req) =>
      req.url.includes(':8793')
        ? { status: 0, body: '', ok: false, error: 'x' }
        : { status: 401, body: JSON.stringify({ code: 'something_new' }), ok: false }
    );
    const { client } = setup({ http });
    const res = await client.ping();
    expect(res).toMatchObject({ ok: false, code: 'http_ping_failed' });
    expect(res.error).toContain('桥服务无响应');
  });

  it('reports an admin request that throws instead of answering', async () => {
    const http = makeHttp((req) => {
      if (req.url.includes(':8793')) return Promise.reject(new Error('socket hang up'));
      return { status: 200, body: '{"ok":true}', ok: true };
    });
    const credential = makeCredential({ describe: { paired: false, usable: false, deviceId: '' } });
    const { client } = setup({ http, credential });
    const res = await client.readToken();
    expect(res.enroll).toMatchObject({ ok: false, code: 'admin_unreachable', error: 'socket hang up' });
  });

  it('reports a /state probe request that throws', async () => {
    const http = makeHttp((req) => {
      if (req.url.includes(':8793')) return Promise.reject(new Error('probe socket hang up'));
      return { status: 200, body: '{"ok":true}', ok: true };
    });
    const { client } = setup({ http });
    const res = await client.readToken();
    expect(res).toMatchObject({ ok: true, cached: true });
    expect(client.getState().registration).toMatchObject({ code: 'admin_unreachable' });
  });

  it('does not adopt an mDNS serial that already matches the config', async () => {
    const adb = makeAdb((args) => {
      if (args.includes('devices')) return { ok: true, code: 0, stdout: 'List of devices attached\n', stderr: '' };
      if (args.includes('mdns')) {
        return { ok: true, code: 0, stdout: 'adb-P\t_adb-tls-connect._tcp\t10.4.4.4:36973\n', stderr: '' };
      }
      if (args.includes('connect')) return { ok: false, code: 1, stdout: '', stderr: 'unable to connect' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client, config } = setup({
      config: baseConfig({ serial: '10.4.4.4:36973', serialSource: 'default' }),
      adb,
    });
    const res = await client.detectSerial();
    expect(res).toMatchObject({ ok: true, serial: '10.4.4.4:36973' });
    expect(config.serialSource).toBe('default');
    expect(client.getState().autoSerial).toBeNull();
  });

  it('keeps the doctor page honest when `adb devices` itself throws', async () => {
    let devicesCalls = 0;
    const adb = makeAdb((args) => {
      if (args.includes('devices')) {
        devicesCalls += 1;
        // Only the doctor's own guarded listing explodes; the connect path that
        // follows still has to produce an answer.
        if (devicesCalls === 1) throw new Error('adb vanished');
        return { ok: true, code: 0, stdout: 'List of devices attached\n', stderr: '' };
      }
      if (args.includes('connect')) return { ok: false, code: 1, stdout: '', stderr: 'x' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ adb });
    const res = await client.doctor();
    expect(res.ok).toBe(true);
    expect(res.ready).toBe(false);
    expect(res.checks.find((c) => c.name === '设备在场').ok).toBe(false);
    expect(res.checks.find((c) => c.name === '设备在场').detail).toContain('没有 device 态条目');
  });

  it('blocks readToken when the parent gate is off', async () => {
    const { client } = setup({ env: { KHY_PHONE_BRIDGE: '0' } });
    await expect(client.readToken()).resolves.toMatchObject({ ok: false, code: 'bridge_disabled' });
  });

  it('propagates a forward failure from status and a token failure from ping', async () => {
    const dead = makeAdb((args) => {
      if (args.includes('devices')) return { ok: true, code: 0, stdout: 'List of devices attached\n', stderr: '' };
      if (args.includes('connect')) return { ok: false, code: 1, stdout: '', stderr: 'x' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const statusClient = setup({ adb: dead }).client;
    await expect(statusClient.status()).resolves.toMatchObject({ ok: false, code: 'adb_connect_failed' });

    const credential = makeCredential({ signedHeaders: { ok: false, code: 'pairing_required', error: 'no cred' } });
    const pingClient = setup({ credential }).client;
    await expect(pingClient.ping()).resolves.toMatchObject({ ok: false, code: 'pairing_required' });
  });

  it('falls back to the mailbox when the credential cannot sign the request', async () => {
    const http = makeHttp((req) => {
      if (req.url.includes(':8793')) return { status: 0, body: '', ok: false, error: 'x' };
      return { status: 0, body: '', ok: false, error: 'ECONNREFUSED' };
    });
    const credential = makeCredential({ signedHeaders: { ok: false, code: 'pairing_required', error: 'no cred' } });
    const adb = makeAdb((args) => {
      if (args.includes('shell') && args.includes('cat')) {
        return { ok: true, code: 0, stdout: '{"ok":true,"out":"via-mailbox"}', stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ http, credential, adb });
    const res = await client.call('battery', {});
    expect(res).toMatchObject({ success: true, channel: 'mailbox', out: 'via-mailbox' });
  });

  it('falls back to the mailbox after a proof-of-possession rejection', async () => {
    const http = makeHttp((req) => {
      if (req.url.includes(':8793')) return { status: 0, body: '', ok: false, error: 'x' };
      return { status: 401, body: JSON.stringify({ code: 'pop_invalid' }), ok: false };
    });
    const adb = makeAdb((args) => {
      if (args.includes('shell') && args.includes('cat')) {
        return { ok: true, code: 0, stdout: '{"ok":true,"out":"via-mailbox"}', stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ http, adb });
    const res = await client.call('battery', {});
    expect(res).toMatchObject({ success: true, channel: 'mailbox', out: 'via-mailbox' });
  });

  it('re-pairs over the mailbox path when the credential dies mid-call', async () => {
    let n = 0;
    const http = makeHttp((req) => {
      if (req.url.includes(':8793')) return { status: 0, body: '', ok: false, error: 'x' };
      n += 1;
      return n === 1
        ? { status: 401, body: JSON.stringify({ code: 'cert_invalid' }), ok: false }
        : { status: 0, body: '', ok: false, error: 'ECONNREFUSED' };
    });
    const credential = makeCredential();
    const adb = makeAdb((args) => {
      if (args.includes('shell') && args.includes('cat')) {
        return { ok: true, code: 0, stdout: '{"ok":true,"out":"via-mailbox"}', stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    });
    const { client } = setup({ http, credential, adb });
    const res = await client.call('battery', {});
    expect(credential.invalidate).toHaveBeenCalled();
    expect(res).toMatchObject({ success: true, channel: 'mailbox' });
  });

  it('uses the cached bridge status for a UI tool after a successful status()', async () => {
    const http = makeHttp((req) => {
      if (req.url.includes(':8793')) return { status: 0, body: '', ok: false, error: 'x' };
      if (req.url.endsWith('/status')) {
        return {
          status: 200,
          body: JSON.stringify({ ok: true, running: true, tools: ['ui_dump'], ui: true }),
          ok: true,
        };
      }
      return { status: 200, body: JSON.stringify({ ok: true, xml: '<hierarchy/>' }), ok: true };
    });
    const { client } = setup({ http });
    await client.status();
    const res = await client.call('ui_dump', {});
    expect(res).toMatchObject({ success: true, channel: 'http', tool: 'ui_dump', xml: '<hierarchy/>' });
  });

  it('keeps non-string result fields verbatim', async () => {
    const http = makeHttp((req) =>
      req.url.includes(':8793')
        ? { status: 0, body: '', ok: false, error: 'x' }
        : { status: 200, body: JSON.stringify({ ok: true, level: 87, charging: false, tags: ['a'] }), ok: true }
    );
    const { client } = setup({ http });
    const res = await client.call('battery', {});
    expect(res).toMatchObject({ success: true, level: 87, charging: false, tags: ['a'] });
  });
});


describe('getState / resetForTests', () => {
  it('exposes the resolved picture without any secret', async () => {
    const { client } = setup();
    const state = client.getState();
    expect(state).toMatchObject({
      enabled: true,
      mailboxFallbackEnabled: true,
      serial: SERIAL,
      serialSource: 'env',
      httpPort: 8896,
      localPort: 8898,
      baseUrl: 'http://127.0.0.1:8898',
      mailboxDir: '/sdcard/bridge-amoobridge',
      tokenRemotePath: '/sdcard/bridge-amoobridge/token.txt',
      tokenLoaded: false,
      tokenLength: 0,
      connected: false,
      forwardReady: false,
      totalCalls: 0,
      registration: null,
    });
    expect(Object.keys(state)).not.toContain('token');
  });

  it('clears every cached conclusion', async () => {
    const { client } = setup();
    await client.ping();
    await client.call('battery', {});
    expect(client.getState().totalCalls).toBe(1);
    client.resetForTests();
    const state = client.getState();
    expect(state).toMatchObject({
      connected: false,
      forwardReady: false,
      tokenLoaded: false,
      lastChannel: null,
      lastHttpError: null,
      autoSerial: null,
      totalCalls: 0,
      registration: null,
    });
  });

  it('builds adb argv through the shared policy builder', () => {
    const { client } = setup();
    expect(client.buildAdbArgv(['devices'])).toEqual(['-s', SERIAL, 'devices']);
    const other = setup({ config: baseConfig({ serial: '' }) });
    expect(other.client.buildAdbArgv(['devices'])).toEqual(['devices']);
  });
});
