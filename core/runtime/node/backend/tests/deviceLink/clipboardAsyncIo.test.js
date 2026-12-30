'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const ioMod = require('../../src/services/crossPlatform/ws/clipboardAsyncIo');

function makeFakeChild(options = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.writes = [];
  child.stdin.ended = false;
  child.stdin.write = (chunk) => {
    child.stdin.writes.push(String(chunk));
    return true;
  };
  child.stdin.end = () => { child.stdin.ended = true; };
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    if (typeof options.onKill === 'function') options.onKill(child);
  };
  if (!options.never) {
    const delay = options.delay === undefined ? 5 : options.delay;
    const finish = () => {
      if (child.killed && options.emitCloseOnKill === false) return;
      if (options.stdout !== undefined) child.stdout.emit('data', Buffer.from(options.stdout, 'utf8'));
      if (options.stderr !== undefined) child.stderr.emit('data', Buffer.from(options.stderr, 'utf8'));
      child.emit('close', options.code === undefined ? 0 : options.code, null);
    };
    if (delay > 0) setTimeout(finish, delay);
    else queueMicrotask(finish);
  }
  if (options.spawnError) {
    queueMicrotask(() => child.emit('error', options.spawnError));
  }
  return child;
}

test('Windows 读取：UTF-8 输出、非文本 exit 2、空剪贴板区分与 PowerShell 回退', async () => {
  const calls = [];
  const spawnImpl = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    return makeFakeChild({ stdout: '第一行\r\n第二行中文\n', delay: 2 });
  };
  const io = ioMod.createClipboardAsyncIo({
    platform: 'win32',
    spawnImpl,
    powershellBins: ['powershell'],
    timeoutMs: 1000,
  });
  const res = await io.read();
  assert.equal(res.ok, true);
  assert.equal(res.text, '第一行\r\n第二行中文\n');
  assert.equal(res.empty, false);
  assert.equal(res.nonText, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].bin, 'powershell');
  assert.ok(calls[0].args.includes('-NoProfile'));
  assert.ok(calls[0].args.includes('-NonInteractive'));
  assert.ok(calls[0].args.includes('-Sta'));
  assert.ok(calls[0].args.includes('-EncodedCommand'));

  // 非文本：PowerShell exit 2
  const nonTextIo = ioMod.createClipboardAsyncIo({
    platform: 'win32',
    spawnImpl: () => makeFakeChild({ code: 2, delay: 2 }),
    powershellBins: ['powershell'],
    timeoutMs: 1000,
  });
  const nonText = await nonTextIo.read();
  assert.equal(nonText.ok, true);
  assert.equal(nonText.nonText, true);
  assert.equal(nonText.empty, false);
  assert.equal(nonText.text, '');

  // 空剪贴板：exit 0 且无输出
  const emptyIo = ioMod.createClipboardAsyncIo({
    platform: 'win32',
    spawnImpl: () => makeFakeChild({ code: 0, stdout: '', delay: 2 }),
    powershellBins: ['powershell'],
    timeoutMs: 1000,
  });
  const empty = await emptyIo.read();
  assert.equal(empty.ok, true);
  assert.equal(empty.empty, true);
  assert.equal(empty.nonText, false);

  // powsh 不存在时回退 powershell，并缓存成功二进制
  const fallbackBins = [];
  const fallbackIo = ioMod.createClipboardAsyncIo({
    platform: 'win32',
    powershellBins: ['pwsh', 'powershell'],
    timeoutMs: 1000,
    spawnImpl: (bin) => {
      fallbackBins.push(bin);
      if (bin === 'pwsh') {
        return makeFakeChild({
          never: true,
          spawnError: Object.assign(new Error('spawn pwsh ENOENT'), { code: 'ENOENT' }),
        });
      }
      return makeFakeChild({ stdout: 'fallback-ok', delay: 2 });
    },
  });
  const fb1 = await fallbackIo.read();
  assert.equal(fb1.ok, true);
  assert.equal(fb1.text, 'fallback-ok');
  assert.deepEqual(fallbackBins, ['pwsh', 'powershell']);
  const fb2 = await fallbackIo.read();
  assert.equal(fb2.ok, true);
  assert.deepEqual(fallbackBins, ['pwsh', 'powershell', 'powershell']);
});

test('Windows 写入：文本经 stdin 传入（UTF-8），非零退出返回明确错误', async () => {
  const spawned = [];
  const spawnImpl = (bin, args) => {
    const child = makeFakeChild({ code: 0, delay: 2 });
    spawned.push({ bin, args, child });
    return child;
  };
  const io = ioMod.createClipboardAsyncIo({
    platform: 'win32',
    spawnImpl,
    powershellBins: ['powershell'],
    timeoutMs: 1000,
  });
  const sample = '第一行\r\n第二行 https://example.com/path?a=1\n';
  const result = await io.write(sample);
  assert.equal(result.ok, true);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].bin, 'powershell');
  assert.ok(spawned[0].args.includes('-EncodedCommand'));
  assert.deepEqual(spawned[0].child.stdin.writes, [sample]);
  assert.equal(spawned[0].child.stdin.ended, true);

  const failIo = ioMod.createClipboardAsyncIo({
    platform: 'win32',
    spawnImpl: () => makeFakeChild({ code: 1, delay: 2 }),
    powershellBins: ['powershell'],
    timeoutMs: 1000,
  });
  const failed = await failIo.write('x');
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'CLIPBOARD_IO_ERROR');
  assert.match(failed.message, /写入系统剪贴板失败/);
  assert.match(failed.message, /退出码 1/);
});

test('超时：挂起的剪贴板进程在 timeoutMs 后返回 CLIPBOARD_IO_TIMEOUT 并 kill', async () => {
  let killedChild = null;
  const io = ioMod.createClipboardAsyncIo({
    platform: 'win32',
    spawnImpl: () => makeFakeChild({
      never: true,
      onKill: (child) => { killedChild = child; },
    }),
    powershellBins: ['powershell'],
    timeoutMs: 30,
  });
  const started = Date.now();
  const result = await io.read();
  const elapsed = Date.now() - started;
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CLIPBOARD_IO_TIMEOUT');
  assert.match(result.message, /读取系统剪贴板超时/);
  assert.match(result.message, /30ms/);
  assert.ok(elapsed < 1000, `timeout should settle promptly, elapsed=${elapsed}ms`);
  assert.ok(killedChild && killedChild.killed, '挂起的子进程必须被 kill');
});

test('串行：并发 read/write 一次只跑一个进程，按调用顺序执行', async () => {
  const events = [];
  let active = 0;
  let maxActive = 0;
  let callSeq = 0;
  const spawnImpl = (bin, args) => {
    const id = ++callSeq;
    active += 1;
    maxActive = Math.max(maxActive, active);
    events.push({ type: 'spawn', id, arg: args[args.length - 1] });
    const child = makeFakeChild({ stdout: `out-${id}`, delay: 25 });
    child.on('close', () => {
      active -= 1;
      events.push({ type: 'close', id });
    });
    return child;
  };
  const io = ioMod.createClipboardAsyncIo({
    platform: 'win32',
    spawnImpl,
    powershellBins: ['powershell'],
    timeoutMs: 1000,
  });

  const pWrite1 = io.write('first');
  const pRead = io.read();
  const pWrite2 = io.write('third');
  assert.ok(pWrite1 instanceof Promise);
  assert.ok(pRead instanceof Promise);
  assert.ok(pWrite2 instanceof Promise);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(events.filter((e) => e.type === 'spawn').length, 1, '第二次调用不得在第一次完成前启动');

  const [w1, r, w2] = await Promise.all([pWrite1, pRead, pWrite2]);
  assert.equal(w1.ok, true);
  assert.equal(r.ok, true);
  assert.equal(r.text, 'out-2');
  assert.equal(w2.ok, true);
  assert.equal(maxActive, 1, '同一时刻最多一个子进程');
  const order = events.filter((e) => e.type === 'spawn').map((e) => e.arg);
  assert.deepEqual(order, [
    ioMod.WIN_WRITE_ARGS[4],
    ioMod.WIN_READ_ARGS[4],
    ioMod.WIN_WRITE_ARGS[4],
  ]);
  for (let i = 1; i < events.length; i += 1) {
    if (events[i].type === 'spawn') {
      assert.equal(events[i - 1].type, 'close', '每次 spawn 都必须紧跟在上一轮 close 之后');
    }
  }
});

test('不 require 同步入口：源码无 execSync/execFileSync/spawnSync/clipboardRelayAdapter，Promise 化', async () => {
  const sourcePath = path.resolve(__dirname, '../../src/services/crossPlatform/ws/clipboardAsyncIo.js');
  const source = fs.readFileSync(sourcePath, 'utf8');
  assert.equal(/\bexecSync\b/.test(source), false, '不得使用 execSync');
  assert.equal(/\bexecFileSync\b/.test(source), false, '不得使用 execFileSync');
  assert.equal(/\bspawnSync\b/.test(source), false, '不得使用 spawnSync');
  assert.equal(/clipboardRelayAdapter/.test(source), false, '不得 require 同步剪贴板入口');
  assert.match(source, /require\('child_process'\)/);

  const modPath = require.resolve('../../src/services/crossPlatform/ws/clipboardAsyncIo');
  delete require.cache[modPath];
  const fresh = require(modPath);
  assert.equal(
    Object.keys(require.cache).some((key) => key.includes('clipboardRelayAdapter')),
    false,
    '加载异步 IO 模块不得捎带同步适配器',
  );
  assert.equal(typeof fresh.readClipboardAsync, 'function');
  assert.equal(typeof fresh.writeClipboardAsync, 'function');
  assert.equal(typeof fresh.createClipboardAsyncIo, 'function');

  const sampleIo = fresh.createClipboardAsyncIo({
    platform: 'win32',
    powershellBins: ['powershell'],
    timeoutMs: 1000,
    spawnImpl: () => makeFakeChild({ stdout: 'async', delay: 1 }),
  });
  const pending = sampleIo.read();
  assert.ok(pending instanceof Promise);
  const value = await pending;
  assert.equal(value.ok, true);
  assert.equal(value.text, 'async');
});

test('darwin/linux 命令选择：pbpaste/pbcopy 与 wl-paste/wl-copy', async () => {
  const darwinBins = [];
  const darwinIo = ioMod.createClipboardAsyncIo({
    platform: 'darwin',
    timeoutMs: 1000,
    spawnImpl: (bin) => {
      darwinBins.push(bin);
      return makeFakeChild({ stdout: bin === 'pbpaste' ? 'mac-text' : '', delay: 2 });
    },
  });
  const macRead = await darwinIo.read();
  assert.equal(macRead.ok, true);
  assert.equal(macRead.text, 'mac-text');
  const macWrite = await darwinIo.write('mac-write');
  assert.equal(macWrite.ok, true);
  assert.deepEqual(darwinBins, ['pbpaste', 'pbcopy']);

  const linuxBins = [];
  const linuxIo = ioMod.createClipboardAsyncIo({
    platform: 'linux',
    timeoutMs: 1000,
    spawnImpl: (bin) => {
      linuxBins.push(bin);
      if (bin === 'wl-paste') return makeFakeChild({ stdout: 'linux-text', delay: 2 });
      return makeFakeChild({ code: 0, delay: 2 });
    },
  });
  const linuxRead = await linuxIo.read();
  assert.equal(linuxRead.ok, true);
  assert.equal(linuxRead.text, 'linux-text');
  const linuxWrite = await linuxIo.write('linux-write');
  assert.equal(linuxWrite.ok, true);
  assert.deepEqual(linuxBins, ['wl-paste', 'wl-copy']);
});
