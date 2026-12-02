'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const {
  createGelabScreenSource,
  parsePngGeometry,
  PNG_SIGNATURE,
} = require('./gelabScreenSource');

function makePng(width = 1080, height = 2400, totalBytes = 2048) {
  const png = Buffer.alloc(totalBytes);
  PNG_SIGNATURE.copy(png);
  png.writeUInt32BE(13, 8);
  png.write('IHDR', 12, 'ascii');
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  return png;
}

function makeSource(results, options = {}) {
  const calls = [];
  const transport = {
    async runBinary(argv, runOptions) {
      calls.push({ argv, runOptions });
      const result = results.shift();
      if (result instanceof Error) throw result;
      return result;
    },
  };
  const source = createGelabScreenSource({
    env: {},
    serial: options.serial || 'device-123',
    transport,
    minBytes: options.minBytes || 2048,
    retries: options.retries ?? 0,
    settleDelayMs: options.settleDelayMs || 0,
    sleep: options.sleep,
    timeoutMs: options.timeoutMs,
    maxBytes: options.maxBytes,
  });
  return { source, calls };
}

function success(stdout = makePng()) {
  return {
    ok: true,
    code: 0,
    stdout,
    stderr: '',
    error: '',
    truncated: false,
    aborted: false,
    timedOut: false,
  };
}

function failure(overrides = {}) {
  return {
    ok: false,
    code: 1,
    stdout: Buffer.alloc(0),
    stderr: 'device offline',
    error: 'adb exited with code 1',
    truncated: false,
    aborted: false,
    timedOut: false,
    ...overrides,
  };
}

test('parses PNG signature and IHDR geometry without executing or decoding pixels', () => {
  const png = makePng(1080, 2400);
  assert.deepEqual(parsePngGeometry(png), { width: 1080, height: 2400 });
});

test('rejects malformed, truncated, non-PNG and non-IHDR buffers', () => {
  const wrongSignature = makePng();
  wrongSignature[0] = 0;
  const wrongChunk = makePng();
  wrongChunk.write('IDAT', 12, 'ascii');
  const short = makePng().subarray(0, 23);
  const cases = [
    null,
    undefined,
    'not a buffer',
    Buffer.alloc(0),
    short,
    wrongSignature,
    wrongChunk,
  ];
  for (const candidate of cases) {
    assert.equal(parsePngGeometry(candidate), null);
  }
});

test('rejects zero and oversized IHDR dimensions', () => {
  for (const [width, height] of [
    [0, 100],
    [100, 0],
    [8193, 100],
    [100, 8193],
  ]) {
    assert.equal(parsePngGeometry(makePng(width, height)), null);
  }
  assert.deepEqual(parsePngGeometry(makePng(8192, 1)), { width: 8192, height: 1 });
  assert.deepEqual(parsePngGeometry(makePng(1, 8192)), { width: 1, height: 8192 });
});

test('requires an explicit serial instead of guessing from process.env', () => {
  assert.throws(
    () => createGelabScreenSource({ env: {} }),
    (error) => error.code !== 'aborted' && /device_serial_required/.test(error.message),
  );
  assert.throws(
    () => createGelabScreenSource({ env: { KHY_PHONE_BRIDGE_SERIAL: '   ' } }),
    /device_serial_required/,
  );
});

test('accepts and trims a serial from env, with explicit serial taking precedence', () => {
  const envSource = createGelabScreenSource({
    env: { KHY_PHONE_BRIDGE_SERIAL: '  env-device  ' },
    transport: { runBinary: async () => success() },
  });
  assert.equal(envSource.serial, 'env-device');

  const explicitSource = createGelabScreenSource({
    env: { KHY_PHONE_BRIDGE_SERIAL: 'env-device' },
    serial: '  explicit-device  ',
    transport: { runBinary: async () => success() },
  });
  assert.equal(explicitSource.serial, 'explicit-device');
});

test('captures a PNG with an explicit -s serial and stable frame metadata', async () => {
  const png = makePng(720, 1280);
  const { source, calls } = makeSource([success(png)], {
    serial: 'usb-serial',
    timeoutMs: 1234,
    maxBytes: 4096,
  });

  const frame = await source.capture();

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].argv, ['-s', 'usb-serial', 'exec-out', 'screencap', '-p']);
  assert.equal(calls[0].runOptions.timeoutMs, 1234);
  assert.equal(calls[0].runOptions.maxBytes, 4096);
  assert.equal(frame.mimeType, 'image/png');
  assert.equal(frame.width, 720);
  assert.equal(frame.height, 1280);
  assert.equal(frame.png, png);
  assert.equal(frame.frameId, crypto.createHash('sha256').update(png).digest('hex'));
  assert.equal(typeof frame.capturedAt, 'number');
  assert.ok(Number.isFinite(frame.capturedAt));
});

test('waits for the configured settle delay before starting capture', async () => {
  const sleeps = [];
  const controller = new AbortController();
  const { source, calls } = makeSource([success()], {
    settleDelayMs: 75,
    sleep: async (ms, signal) => sleeps.push({ ms, signal }),
  });

  await source.capture({ signal: controller.signal });

  assert.deepEqual(sleeps, [{ ms: 75, signal: controller.signal }]);
  assert.equal(calls.length, 1);
});

test('default settle wait is cancelled before adb starts', async () => {
  const { source, calls } = makeSource([success()], { settleDelayMs: 100 });
  const controller = new AbortController();
  const pending = source.capture({ signal: controller.signal });
  setTimeout(() => controller.abort(), 5);

  await assert.rejects(pending, (error) => error.code === 'aborted');
  assert.equal(calls.length, 0);
});

test('retries an invalid PNG and returns the next valid frame', async () => {
  const valid = makePng(1080, 1920);
  const { source, calls } = makeSource([success(Buffer.from('bad screenshot')), success(valid)], {
    retries: 1,
  });

  const frame = await source.capture();

  assert.equal(calls.length, 2);
  assert.equal(frame.png, valid);
  assert.equal(frame.width, 1080);
  assert.equal(frame.height, 1920);
});

test('retries a transport failure and then succeeds', async () => {
  const valid = makePng();
  const { source, calls } = makeSource([failure(), success(valid)], { retries: 2 });

  const frame = await source.capture();

  assert.equal(calls.length, 2);
  assert.equal(frame.png, valid);
});

test('rejects a PNG below minBytes even when its header is valid', async () => {
  const short = makePng(1080, 1920, 1024);
  const { source, calls } = makeSource([success(short), success()], {
    retries: 1,
    minBytes: 2048,
  });

  const frame = await source.capture();

  assert.equal(calls.length, 2);
  assert.equal(frame.png.length, 2048);
});

test('stops after the configured retry count and reports screencap_failed', async () => {
  const { source, calls } = makeSource([
    failure({ error: 'first failure' }),
    failure({ error: 'last failure' }),
  ], { retries: 1 });

  await assert.rejects(source.capture(), (error) => {
    assert.equal(error.code, 'screencap_failed');
    assert.equal(error.message, 'last failure');
    return true;
  });
  assert.equal(calls.length, 2);
});

test('maps exhausted adb timeouts to screencap_timeout with retained result', async () => {
  const timedOut = failure({
    code: null,
    error: 'adb killed',
    timedOut: true,
  });
  const { source, calls } = makeSource([timedOut], { retries: 0 });

  await assert.rejects(source.capture(), (error) => {
    assert.equal(error.code, 'screencap_timeout');
    assert.equal(error.result, timedOut);
    return true;
  });
  assert.equal(calls.length, 1);
});

test('does not retry an aborted capture and preserves the aborted code', async () => {
  const controller = new AbortController();
  const aborted = failure({ code: null, aborted: true, error: 'cancelled' });
  const { source, calls } = makeSource([aborted], { retries: 3 });

  await assert.rejects(source.capture({ signal: controller.signal }), (error) => {
    assert.equal(error.code, 'aborted');
    assert.equal(error.result, aborted);
    return true;
  });
  assert.equal(calls.length, 1);
});

test('parses, filters and sorts package lines into app records', async () => {
  const output = [
    'package:com.example.zeta',
    'not-a-package-line',
    '',
    'package:com.example.alpha',
    '  package:com.example.beta  ',
    'package:com.example.alpha extra-field',
    'package:com.example.alpha',
  ].join('\r\n');
  const { source, calls } = makeSource([success(Buffer.from(output))]);

  const apps = await source.listApps();

  assert.deepEqual(apps, [
    { package: 'com.example.alpha', label: 'com.example.alpha' },
    { package: 'com.example.alpha', label: 'com.example.alpha' },
    { package: 'com.example.beta', label: 'com.example.beta' },
    { package: 'com.example.zeta', label: 'com.example.zeta' },
  ]);
  assert.deepEqual(calls[0].argv, ['-s', 'device-123', 'shell', 'pm', 'list', 'packages']);
});

test('listApps forwards the signal and propagates adb failures without parsing them', async () => {
  const failed = failure();
  const { source, calls } = makeSource([failed], { retries: 4 });
  const controller = new AbortController();

  await assert.rejects(source.listApps({ signal: controller.signal }), (error) => {
    assert.equal(error.code, 'adb_failed');
    assert.equal(error.result, failed);
    return true;
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].runOptions.signal, controller.signal);
});
