'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const {
  createAdbBinaryTransport,
  DEFAULT_MAX_BYTES,
} = require('./phoneAdbBinaryTransport');

function fakeSpawn({ closeOnKill = true } = {}) {
  const calls = [];
  const children = [];

  function spawn(executable, args, options) {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kills = [];
    child.kill = (signal) => {
      child.kills.push(signal);
      if (closeOnKill) queueMicrotask(() => child.emit('close', null));
      return true;
    };
    calls.push({ executable, args, options });
    children.push(child);
    queueMicrotask(() => child.emit('spawned'));
    return child;
  }

  return { spawn, calls, children };
}

async function nextTurn() {
  await new Promise((resolve) => setImmediate(resolve));
}

test('preserves binary stdout and utf8 stderr with shell-free spawn options', async () => {
  const fake = fakeSpawn();
  const transport = createAdbBinaryTransport({
    adbExecutable: '/fake/adb',
    spawn: fake.spawn,
    timeoutMs: 500,
  });

  const pending = transport.runBinary(['exec-out', 'screencap', '-p']);
  await nextTurn();
  const child = fake.children[0];
  const binary = Buffer.from([0x00, 0xff, 0x80, 0x0d, 0x0a, 0x00]);
  child.stdout.emit('data', binary.subarray(0, 2));
  child.stdout.emit('data', binary.subarray(2));
  child.stderr.emit('data', Buffer.from('ignored warning: '));
  child.stderr.emit('data', '测试');
  child.emit('close', 0);

  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.code, 0);
  assert.ok(Buffer.isBuffer(result.stdout));
  assert.deepEqual(result.stdout, binary);
  assert.equal(result.stderr, 'ignored warning: 测试');
  assert.equal(result.error, '');
  assert.equal(result.truncated, false);
  assert.equal(result.aborted, false);
  assert.equal(result.timedOut, false);
  assert.deepEqual(fake.calls[0], {
    executable: '/fake/adb',
    args: ['exec-out', 'screencap', '-p'],
    options: {
      windowsHide: true,
      signal: fake.calls[0].options.signal,
      shell: false,
    },
  });
  assert.ok(fake.calls[0].options.signal instanceof AbortSignal);
});

test('truncates stdout at the byte limit, kills the child, and reports failure', async () => {
  const fake = fakeSpawn();
  const transport = createAdbBinaryTransport({ spawn: fake.spawn, maxBytes: 4, timeoutMs: 500 });

  const pending = transport.runBinary(['exec-out', 'payload']);
  await nextTurn();
  const child = fake.children[0];
  child.stdout.emit('data', Buffer.from([0x01, 0x02]));
  child.stdout.emit('data', Buffer.from([0x03, 0x04, 0x05, 0x06]));
  const result = await pending;

  assert.equal(result.ok, false);
  assert.equal(result.truncated, true);
  assert.equal(result.timedOut, false);
  assert.equal(result.aborted, false);
  assert.deepEqual(result.stdout, Buffer.from([0x01, 0x02, 0x03, 0x04]));
  assert.deepEqual(child.kills, ['SIGKILL']);
  assert.match(result.error, /adb exited with code null/);
});

test('a stdout chunk exactly at the limit is not truncated', async () => {
  const fake = fakeSpawn();
  const transport = createAdbBinaryTransport({ spawn: fake.spawn, maxBytes: 3, timeoutMs: 500 });

  const pending = transport.runBinary(['exec-out', 'payload']);
  await nextTurn();
  fake.children[0].stdout.emit('data', Buffer.from([1, 2, 3]));
  fake.children[0].emit('close', 0);
  const result = await pending;

  assert.equal(result.ok, true);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.stdout, Buffer.from([1, 2, 3]));
});

test('bounds stderr independently without changing stdout', async () => {
  const fake = fakeSpawn();
  const transport = createAdbBinaryTransport({ spawn: fake.spawn, timeoutMs: 500 });

  const pending = transport.runBinary(['version']);
  await nextTurn();
  const child = fake.children[0];
  child.stdout.emit('data', Buffer.from('ok'));
  child.stderr.emit('data', Buffer.alloc(64 * 1024 + 17, 0x61));
  child.emit('close', 0);
  const result = await pending;

  assert.equal(result.ok, false);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.stdout, Buffer.from('ok'));
  assert.equal(Buffer.byteLength(result.stderr), 64 * 1024);
  assert.deepEqual(child.kills, []);
});

test('kills a hung child on timeout and reports timedOut', async () => {
  const fake = fakeSpawn();
  const transport = createAdbBinaryTransport({ spawn: fake.spawn, timeoutMs: 5 });

  const result = await transport.runBinary(['exec-out', 'screencap', '-p']);

  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  assert.equal(result.code, null);
  assert.deepEqual(result.stdout, Buffer.alloc(0));
  assert.deepEqual(fake.children[0].kills, ['SIGKILL']);
});

test('honours an already-aborted external signal and preserves bytes received before close', async () => {
  const fake = fakeSpawn();
  const transport = createAdbBinaryTransport({ spawn: fake.spawn, timeoutMs: 500 });
  const controller = new AbortController();
  controller.abort();

  const pending = transport.runBinary(['exec-out', 'screencap', '-p'], { signal: controller.signal });
  await nextTurn();
  const child = fake.children[0];
  assert.equal(fake.calls[0].options.signal.aborted, true);
  child.stdout.emit('data', Buffer.from('late bytes'));
  child.emit('close', 0);
  const result = await pending;

  assert.equal(result.ok, false);
  assert.equal(result.aborted, true);
  assert.equal(result.timedOut, false);
  assert.deepEqual(result.stdout, Buffer.from('late bytes'));
  assert.equal(result.code, 0);
});

test('marks an active run aborted while retaining all bytes received before close', async () => {
  const fake = fakeSpawn();
  const transport = createAdbBinaryTransport({ spawn: fake.spawn, timeoutMs: 500 });
  const controller = new AbortController();

  const pending = transport.runBinary(['exec-out', 'screencap', '-p'], { signal: controller.signal });
  await nextTurn();
  const child = fake.children[0];
  child.stdout.emit('data', Buffer.from('partial'));
  controller.abort();
  assert.equal(fake.calls[0].options.signal.aborted, true);
  child.stdout.emit('data', Buffer.from('ignored'));
  child.emit('close', 0);
  const result = await pending;

  assert.equal(result.ok, false);
  assert.equal(result.aborted, true);
  assert.deepEqual(result.stdout, Buffer.from('partialignored'));
});

test('settles once on an error event and ignores a subsequent close', async () => {
  const fake = fakeSpawn();
  const transport = createAdbBinaryTransport({ spawn: fake.spawn, timeoutMs: 500 });

  const pending = transport.runBinary(['version']);
  await nextTurn();
  const child = fake.children[0];
  child.stdout.emit('data', Buffer.from('partial'));
  child.emit('error', new Error('ENOENT: fake adb missing'));
  child.emit('close', 0);
  const result = await pending;

  assert.equal(result.ok, false);
  assert.equal(result.code, null);
  assert.equal(result.error, 'ENOENT: fake adb missing');
  assert.deepEqual(result.stdout, Buffer.from('partial'));
});

test('converts synchronous spawn throws into a settled failure result', async () => {
  const transport = createAdbBinaryTransport({
    spawn() {
      throw new Error('spawn refused');
    },
  });

  const result = await transport.runBinary(['version']);

  assert.equal(result.ok, false);
  assert.equal(result.code, null);
  assert.equal(result.error, 'spawn refused');
  assert.deepEqual(result.stdout, Buffer.alloc(0));
  assert.equal(result.stderr, '');
});

test('reports nonzero exits and applies per-run timeout/maxBytes overrides', async () => {
  const fake = fakeSpawn();
  const transport = createAdbBinaryTransport({ spawn: fake.spawn, timeoutMs: 500, maxBytes: 100 });

  const pending = transport.runBinary(['exec-out', 'payload'], { timeoutMs: 10, maxBytes: 1 });
  await nextTurn();
  fake.children[0].stdout.emit('data', Buffer.from([1, 2]));
  const result = await pending;

  assert.equal(result.ok, false);
  assert.equal(result.truncated, true);
  assert.equal(result.code, null);
  assert.deepEqual(fake.children[0].kills, ['SIGKILL']);

  const exitTransport = createAdbBinaryTransport({ spawn: fake.spawn });
  const exited = exitTransport.runBinary(['version']);
  await nextTurn();
  fake.children[1].stderr.emit('data', Buffer.from('device offline'));
  fake.children[1].emit('close', 7);
  const failed = await exited;
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 7);
  assert.equal(failed.error, 'adb exited with code 7');
  assert.equal(failed.stderr, 'device offline');
});

test('exports the documented default max byte limit', () => {
  assert.equal(DEFAULT_MAX_BYTES, 16 * 1024 * 1024);
});
