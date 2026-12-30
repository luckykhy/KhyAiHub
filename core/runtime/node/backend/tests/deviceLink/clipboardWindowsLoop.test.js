'use strict';

/**
 * Windows-only real clipboard loop: real PowerShell Get-Clipboard/Set-Clipboard
 * through clipboardAsyncIo + full deviceClipboardSyncService loop. Skips on
 * non-Windows. Snapshots and restores the user's text clipboard afterwards.
 * Records per-operation overhead so polling cost stays visible in test output.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const contract = require('@khy/core/contracts');
const ioMod = require('../../src/services/crossPlatform/ws/clipboardAsyncIo');
const svc = require('../../src/services/crossPlatform/ws/deviceClipboardSyncService');

function sha(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function makeClock(start = 1800000000000) {
  let current = start;
  return { now: () => current, advance(ms) { current += ms; return current; } };
}

async function runClipboardLoopAttempt(t, io) {
  const clock = makeClock();
  const frames = [];
  const notes = [];
  let targets = [{
    deviceId: 'real-phone',
    send: (frame) => { frames.push(frame); return true; },
  }];
  const ctx = {
    deviceId: 'real-phone',
    send: (frame) => { frames.push(frame); return true; },
  };
  const service = svc.createDeviceClipboardSyncService({
    enabled: true,
    io,
    now: clock.now,
    autoTimers: false,
    minIntervalMs: 800,
    maxPerMinute: 30,
    note: (kind, detail) => notes.push({ kind, detail }),
    getTargets: () => targets,
  });

  const timings = [];
  async function timed(label, fn) {
    const started = Date.now();
    const value = await fn();
    const ms = Date.now() - started;
    timings.push({ label, ms });
    return value;
  }
  const updates = () => frames.filter((frame) => frame.type === contract.FRAME_TYPES.CLIPBOARD_UPDATE);
  const acks = () => frames.filter((frame) => frame.type === contract.FRAME_TYPES.CLIPBOARD_ACK);

  // 1) 基线：真实写一次系统剪贴板并轮询，首轮只建基线
  await timed('write:baseline', () => io.write('基线文本-0'));
  const baseline = await timed('poll:baseline', () => service.pollOnce());
  assert.equal(baseline.skipped, 'baseline');
  assert.equal(updates().length, 0);

  // 2) URL 复制 → 手机 update 帧原样携带
  clock.advance(1000);
  const url = 'https://example.com/path?a=1&b=%E4%B8%AD%E6%96%87#frag';
  await timed('write:url', () => io.write(url));
  const urlPoll = await timed('poll:url', () => service.pollOnce());
  assert.equal(urlPoll.sent, 1, JSON.stringify(urlPoll));
  assert.equal(updates().length, 1);
  assert.equal(updates()[0].text, url);
  assert.equal(updates()[0].digest, sha(url));
  assert.equal(updates()[0].origin, 'pc');

  // 3) 中文 + CRLF + 多行 + 尾 LF：真实读回后归一化一致
  clock.advance(1000);
  const rawChinese = '中文第一行\r\n第二行\r\n第三行\n';
  const expectedChinese = '中文第一行\n第二行\n第三行';
  await timed('write:chinese', () => io.write(rawChinese));
  const chinesePoll = await timed('poll:chinese', () => service.pollOnce());
  assert.equal(chinesePoll.sent, 1, JSON.stringify(chinesePoll));
  assert.equal(updates().length, 2);
  assert.equal(updates()[1].text, expectedChinese);
  assert.equal(updates()[1].digest, sha(expectedChinese));

  // 4) 手机 update → 真实写入电脑剪贴板 + ack applied；下一轮 poll 命中 echo 不回发
  clock.advance(1000);
  const phoneText = '手机→电脑 回环测试';
  const phoneDigest = sha(phoneText);
  const applied = await timed('phone:update', () => service.handleFrame(ctx, {
    type: contract.FRAME_TYPES.CLIPBOARD_UPDATE,
    protocol: 2,
    msg_id: 'real-phone-1',
    text: phoneText,
    digest: phoneDigest,
    origin: 'phone',
    timestamp: clock.now(),
  }));
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(applied.status, 'applied');
  assert.equal(acks().length, 1);
  assert.equal(acks()[0].status, 'applied');
  assert.equal(acks()[0].reply_to, 'real-phone-1');
  const clipboardAfterPhone = await timed('read:after-phone', () => io.read());
  assert.equal(clipboardAfterPhone.ok, true);
  assert.equal(clipboardAfterPhone.text, phoneText);

  clock.advance(1000);
  const echoPoll = await timed('poll:echo', () => service.pollOnce());
  assert.equal(echoPoll.skipped, 'echo', JSON.stringify(echoPoll));
  assert.equal(updates().length, 2, '应用手机文本后不得假回环回发');

  // 5) 连续两轮互拷：每轮每方向最多一次 update
  for (let round = 1; round <= 2; round += 1) {
    clock.advance(1000);
    const pcText = `PC连续-${round}`;
    await timed(`write:round${round}`, () => io.write(pcText));
    const beforeUpdates = updates().length;
    const pcPoll = await timed(`poll:round${round}`, () => service.pollOnce());
    assert.equal(pcPoll.sent, 1, JSON.stringify(pcPoll));
    assert.equal(updates().length, beforeUpdates + 1);
    assert.equal(updates()[beforeUpdates].text, pcText);

    clock.advance(1000);
    const phoneRoundText = `手机连续-${round}`;
    const phoneRoundDigest = sha(phoneRoundText);
    const roundApplied = await timed(`phone:round${round}`, () => service.handleFrame(ctx, {
      type: contract.FRAME_TYPES.CLIPBOARD_UPDATE,
      protocol: 2,
      msg_id: `real-phone-round-${round}`,
      text: phoneRoundText,
      digest: phoneRoundDigest,
      origin: 'phone',
      timestamp: clock.now(),
    }));
    assert.equal(roundApplied.ok, true);
    clock.advance(1000);
    const echoRound = await timed(`poll:echo${round}`, () => service.pollOnce());
    assert.equal(echoRound.skipped, 'echo');
    assert.equal(updates().length, beforeUpdates + 1, `round ${round} 不得出现第二轮回发`);
  }
  assert.equal(updates().length, 4);
  assert.equal(acks().length, 3);

  // 6) 空剪贴板：真实读出 empty 后跳过，不发帧
  await timed('write:empty', () => io.write(''));
  clock.advance(1000);
  const emptyPoll = await timed('poll:empty', () => service.pollOnce());
  assert.equal(emptyPoll.skipped, 'empty');
  assert.equal(updates().length, 4);

  // 7) 真实 IO 期间事件循环仍可调度（不阻塞 WSS/HTTP 的证据）
  const readStart = Date.now();
  const pendingRealRead = io.read();
  let tickDelayMs = null;
  await new Promise((resolve) => {
    setTimeout(() => {
      tickDelayMs = Date.now() - readStart;
      resolve();
    }, 10);
  });
  const delayedRead = await pendingRealRead;
  const realReadMs = Date.now() - readStart;
  assert.equal(delayedRead.ok, true);
  assert.ok(tickDelayMs < 200, `真实剪贴板 IO 阻塞了事件循环：tick=${tickDelayMs}ms`);
  t.diagnostic(`event loop tick during real clipboard read=${tickDelayMs}ms, read=${realReadMs}ms`);

  const summary = service.getSummary();
  assert.equal(summary.stats.sent, 4);
  assert.equal(summary.stats.applied, 3);
  assert.ok(summary.stats.echoSuppressed >= 3);
  const logged = JSON.stringify(notes);
  assert.equal(logged.includes('中文第一行'), false);
  assert.equal(logged.includes('example.com'), false);
  assert.equal(logged.includes('手机→电脑'), false);

  const totalMs = timings.reduce((sum, item) => sum + item.ms, 0);
  const slowest = timings.slice().sort((a, b) => b.ms - a.ms)[0];
  t.diagnostic(`Windows clipboard IO timings (ms): ${timings.map((x) => `${x.label}=${x.ms}`).join(', ')}`);
  t.diagnostic(`Windows clipboard loop total=${totalMs}ms slowest=${slowest.label}:${slowest.ms}ms`);
  assert.ok(totalMs < 60000, `真实剪贴板闭环总开销过高：${totalMs}ms`);
  assert.ok(slowest.ms < 15000, `单次剪贴板 IO 超时窗口内未返回：${slowest.label}=${slowest.ms}ms`);
}

test('Windows 真实 PowerShell 剪贴板闭环：URL/中文/多行/尾 LF/连续互拷不假回环，记录开销', { timeout: 90000 }, async (t) => {
  if (process.platform !== 'win32') {
    t.skip('仅 Windows 真实 PowerShell/剪贴板闭环；当前平台 ' + process.platform);
    return;
  }

  const io = ioMod.createClipboardAsyncIo({ timeoutMs: 15000 });
  let original = await io.read();
  for (let attempt = 1; attempt <= 2 && !original.ok; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    original = await io.read();
  }
  assert.equal(original.ok, true, `读取原剪贴板失败：${original && original.message}`);

  t.after(async () => {
    try {
      if (!original.ok || original.nonText) return;
      await io.write(original.text || '');
    } catch { /* restore is best effort */ }
  });

  // 系统剪贴板是桌面级共享资源（桌面应用/投屏/其他并行进程都可能改写），
  // 外部改写时整段重跑，避免把宿主干扰误判为服务缺陷；连续失败仍抛出断言。
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await runClipboardLoopAttempt(t, io);
      return;
    } catch (err) {
      lastError = err;
      t.diagnostic(`Windows clipboard loop attempt ${attempt} hit external clipboard interference: ${String((err && err.message) || err).split('\n')[0]}`);
    }
  }
  throw lastError;
});
