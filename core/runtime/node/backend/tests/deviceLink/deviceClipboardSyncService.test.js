'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const contract = require('@khy/core/contracts');
const svc = require('../../src/services/crossPlatform/ws/deviceClipboardSyncService');
const featureRouter = require('../../src/services/crossPlatform/ws/deviceLinkFeatureRouter');

function sha(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function makeClock(start = 1700000000000) {
  let current = start;
  return {
    now: () => current,
    advance(ms) {
      current += Number(ms) || 0;
      return current;
    },
  };
}

function makeFakeIo(initialText = '') {
  const state = {
    clipboard: initialText,
    readCalls: 0,
    writeCalls: 0,
    writes: [],
    readOverride: null,
    writeOverride: null,
    readDelay: null,
  };
  const io = {
    state,
    async read() {
      state.readCalls += 1;
      if (state.readDelay) await state.readDelay();
      if (typeof state.readOverride === 'function') return state.readOverride();
      const text = state.clipboard;
      return { ok: true, text, empty: text.length === 0, nonText: false };
    },
    async write(text) {
      state.writeCalls += 1;
      if (typeof state.writeOverride === 'function') return state.writeOverride(text);
      state.clipboard = text;
      state.writes.push(text);
      return { ok: true };
    },
  };
  return io;
}

function makeHarness(options = {}) {
  const clock = options.clock || makeClock();
  const io = options.io || makeFakeIo(options.clipboard || '');
  const notes = [];
  const frames = [];
  const scheduled = [];
  let targets = options.targets || [{
    deviceId: 'dev-a',
    send: (frame) => {
      frames.push({ deviceId: 'dev-a', frame });
      return true;
    },
  }];
  const context = {
    deviceId: 'dev-a',
    userId: '0',
    platform: 'android',
    send: (frame) => {
      frames.push({ deviceId: 'dev-a', frame });
      return true;
    },
  };
  const service = svc.createDeviceClipboardSyncService({
    enabled: options.enabled === true,
    io,
    now: clock.now,
    autoTimers: options.autoTimers === true,
    setTimeout: (fn, ms) => {
      const handle = {
        fn, ms, cancelled: false, unref() { /* fake handle */ },
      };
      scheduled.push(handle);
      return handle;
    },
    clearTimeout: (handle) => {
      if (handle) handle.cancelled = true;
    },
    note: (kind, detail) => notes.push({ kind, detail }),
    getTargets: () => targets,
    ...(options.serviceOptions || {}),
  });
  return {
    service,
    io,
    clock,
    notes,
    frames,
    scheduled,
    context,
    setTargets(next) { targets = next; },
    updates() {
      return frames.filter((entry) => entry.frame.type === contract.FRAME_TYPES.CLIPBOARD_UPDATE);
    },
    acks() {
      return frames.filter((entry) => entry.frame.type === contract.FRAME_TYPES.CLIPBOARD_ACK);
    },
    errors() {
      return frames.filter((entry) => entry.frame.type === contract.FRAME_TYPES.ERROR);
    },
  };
}

function updateFrame(text, overrides = {}) {
  const normalized = contract.normalizeClipboardText(text);
  return {
    type: contract.FRAME_TYPES.CLIPBOARD_UPDATE,
    protocol: 2,
    msg_id: `phone-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    text,
    digest: sha(normalized),
    origin: 'phone',
    timestamp: Date.now(),
    ...overrides,
  };
}

test('normalize 向量：CRLF/CR/多行/中文/尾 LF 与契约逐字一致', () => {
  const vectors = [
    ['a\r\nb\r\n', 'a\nb'],
    ['a\rb\r', 'a\nb'],
    ['a\n\n', 'a\n'],
    ['a\n', 'a'],
    ['', ''],
    ['中文\r\n第二行\n', '中文\n第二行'],
    ['https://example.com/a?b=1\r\n下一行\n', 'https://example.com/a?b=1\n下一行'],
  ];
  for (const [input, expected] of vectors) {
    assert.equal(svc.normalizeClipboardText(input), expected);
    assert.equal(svc.normalizeClipboardText(input), contract.normalizeClipboardText(input));
  }
});

test('默认关闭：不轮询、不发帧、不读剪贴板；收到手机 update 回 PC_DISABLED 原因', async () => {
  const h = makeHarness({ enabled: false, clipboard: 'existing-secret' });
  const summary0 = h.service.getSummary();
  assert.equal(summary0.enabled, false);
  assert.equal(summary0.autoPolling, false);

  const poll = await h.service.pollOnce();
  assert.equal(poll.ok, false);
  assert.equal(poll.reason, 'disabled');
  assert.equal(h.io.state.readCalls, 0);
  assert.equal(h.updates().length, 0);

  const result = await h.service.handleFrame(h.context, updateFrame('phone-secret'));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'pc_disabled');
  assert.equal(h.errors().length, 1);
  const err = h.errors()[0].frame;
  assert.equal(err.type, contract.FRAME_TYPES.ERROR);
  assert.equal(err.code, 'pc_disabled');
  assert.equal(err.details.reason, 'pc_disabled');
  assert.match(err.message, /电脑端未开启剪贴板同步/);
  assert.ok(err.reply_to);
  assert.equal(h.io.state.writeCalls, 0);
  assert.equal(h.acks().length, 0);
  const summary = h.service.getSummary();
  assert.equal(summary.lastReject.code, 'pc_disabled');
  assert.equal(summary.lastReject.reason, 'pc_disabled');
  assert.equal(JSON.stringify(summary).includes('phone-secret'), false);

  // autoTimers 打开但功能关闭时也不得安排轮询
  const h2 = makeHarness({ enabled: false, autoTimers: true, clipboard: 'x' });
  assert.equal(h2.service.start(), false);
  assert.equal(h2.scheduled.length, 0);
  assert.equal(h2.service.onDeviceConnected(), false);
  assert.equal(h2.scheduled.length, 0);
});

test('开启后 PC 复制：基线不上报，变化后发 update（归一化+digest+origin+URL/中文/多行）', async () => {
  const h = makeHarness({ enabled: true, clipboard: '旧基线文本' });
  const base = await h.service.pollOnce();
  assert.equal(base.skipped, 'baseline');
  assert.equal(h.updates().length, 0);

  h.clock.advance(1000);
  const copied = '第一行\r\n第二行 https://example.com/a?b=1&c=%E4%B8%AD\n';
  h.io.state.clipboard = copied;
  const res = await h.service.pollOnce();
  assert.equal(res.ok, true);
  assert.equal(res.sent, 1);
  assert.equal(h.updates().length, 1);
  const frame = h.updates()[0].frame;
  assert.equal(frame.type, contract.FRAME_TYPES.CLIPBOARD_UPDATE);
  assert.equal(frame.protocol, contract.DEVICE_LINK_PROTOCOL_VERSION);
  assert.equal(frame.text, '第一行\n第二行 https://example.com/a?b=1&c=%E4%B8%AD');
  assert.equal(frame.digest, sha(frame.text));
  assert.equal(frame.origin, 'pc');
  assert.equal(frame.source, 'pc');
  assert.equal(frame.direction, 'pc2phone');
  assert.equal(frame.chars, frame.text.length);
  assert.equal(frame.ts, frame.timestamp);
  assert.equal(typeof frame.msg_id, 'string');
  assert.ok(frame.msg_id.length > 0);
  assert.equal(typeof frame.timestamp, 'number');
  assert.equal(h.service.getSummary().stats.sent, 1);

  h.clock.advance(1000);
  const again = await h.service.pollOnce();
  assert.equal(again.skipped, 'unchanged');
  assert.equal(h.updates().length, 1);

  const logged = JSON.stringify(h.notes);
  assert.equal(logged.includes('第一行'), false, '日志不得出现剪贴板正文');
  assert.equal(logged.includes('https://example.com'), false, '日志不得出现剪贴板 URL');
  assert.equal(JSON.stringify(h.service.getSummary()).includes('第一行'), false, '摘要不得出现剪贴板正文');
});

test('手机 update：归一化+digest 校验后写入电脑剪贴板并回 ack applied；echo 不弹', async () => {
  const h = makeHarness({ enabled: true, clipboard: 'pc-old' });
  await h.service.pollOnce(); // baseline

  h.clock.advance(1000);
  const raw = '手机内容\r\n第二行\n';
  const normalized = contract.normalizeClipboardText(raw);
  const digest = sha(normalized);
  const result = await h.service.handleFrame(h.context, updateFrame(raw, {
    msg_id: 'phone-update-1',
    digest,
  }));
  assert.equal(result.ok, true);
  assert.equal(result.status, 'applied');
  assert.equal(h.io.state.writes.length, 1);
  assert.equal(h.io.state.writes[0], normalized);
  assert.equal(h.io.state.clipboard, normalized);

  const acks = h.acks();
  assert.equal(acks.length, 1);
  const ack = acks[0].frame;
  assert.equal(ack.type, contract.FRAME_TYPES.CLIPBOARD_ACK);
  assert.equal(ack.reply_to, 'phone-update-1');
  assert.equal(ack.status, 'applied');
  assert.equal(ack.applied, true);
  assert.equal(ack.digest, digest);
  assert.equal(ack.origin, 'pc');
  assert.equal(ack.source, 'pc');
  assert.equal(ack.direction, 'pc2phone');
  assert.equal(ack.ts, ack.timestamp);
  assert.equal(h.service.getSummary().stats.applied, 1);

  // 本地轮询读到刚写入的内容：命中 echo 账本，不把内容回发手机
  h.clock.advance(1000);
  const after = await h.service.pollOnce();
  assert.equal(after.skipped, 'echo');
  assert.equal(h.updates().length, 0);
  assert.ok(h.service.getSummary().stats.echoSuppressed >= 1);

  // 手机把电脑刚发的 update 原样回声回来：ack applied+duplicate，不重写剪贴板、不回发
  const h2 = makeHarness({ enabled: true, clipboard: 'pc-base' });
  await h2.service.pollOnce();
  h2.clock.advance(1000);
  h2.io.state.clipboard = 'pc-copy-A';
  await h2.service.pollOnce();
  assert.equal(h2.updates().length, 1);
  const writesBefore = h2.io.state.writeCalls;
  const echo = await h2.service.handleFrame(h2.context, updateFrame('pc-copy-A', {
    msg_id: 'phone-echo-1',
  }));
  assert.equal(echo.ok, true);
  assert.equal(echo.duplicate, true);
  assert.equal(h2.io.state.writeCalls, writesBefore);
  assert.equal(h2.updates().length, 1);
  const echoAck = h2.acks().find((entry) => entry.frame.reply_to === 'phone-echo-1');
  assert.ok(echoAck);
  assert.equal(echoAck.frame.status, 'duplicate');
  assert.equal(echoAck.frame.applied, false);
  assert.equal(echoAck.frame.code, 'duplicate');
  assert.equal(echoAck.frame.duplicate, true);
  h2.clock.advance(1000);
  const stable = await h2.service.pollOnce();
  assert.equal(stable.skipped, 'unchanged');
  assert.equal(h2.updates().length, 1);
});

test('连续 5 轮互拷：每轮每个方向至多一条 update，无假回环', async () => {
  const clock = makeClock();
  const h = makeHarness({ enabled: true, clipboard: 'pc-0', clock, serviceOptions: { minIntervalMs: 800, maxPerMinute: 30 } });
  const base = await h.service.pollOnce();
  assert.equal(base.skipped, 'baseline');

  for (let round = 1; round <= 5; round += 1) {
    clock.advance(1000);
    const pcText = `pc-copy-${round}`;
    h.io.state.clipboard = pcText;
    const updatesBefore = h.updates().length;
    const pcPoll = await h.service.pollOnce();
    assert.equal(pcPoll.ok, true);
    assert.equal(pcPoll.sent, 1);
    assert.equal(h.updates().length, updatesBefore + 1);
    assert.equal(h.updates()[updatesBefore].frame.text, pcText);

    clock.advance(1000);
    const phoneText = `phone-copy-${round}`;
    const phoneUpdate = await h.service.handleFrame(h.context, updateFrame(phoneText, {
      msg_id: `phone-round-${round}`,
    }));
    assert.equal(phoneUpdate.ok, true);
    assert.equal(phoneUpdate.status, 'applied');
    assert.equal(h.io.state.clipboard, phoneText);

    clock.advance(1000);
    const echoPoll = await h.service.pollOnce();
    assert.equal(echoPoll.skipped, 'echo', `round ${round} must not bounce`);
    assert.equal(h.updates().length, updatesBefore + 1, `round ${round} emitted extra update`);
  }
  assert.equal(h.updates().length, 5);
  const acks = h.acks().filter((entry) => entry.frame.status === 'applied');
  assert.equal(acks.length, 5);
});

test('16384 上限：入站/出站边界接受 16384、拒绝 16385 且原因可见', async () => {
  const accepted = 'a'.repeat(16384);
  const rejected = 'a'.repeat(16385);

  const h = makeHarness({ enabled: true, clipboard: 'base' });
  await h.service.pollOnce();
  h.clock.advance(1000);
  const ok = await h.service.handleFrame(h.context, updateFrame(accepted, { msg_id: 'p-16384' }));
  assert.equal(ok.ok, true);
  assert.equal(ok.status, 'applied');
  assert.equal(h.io.state.writes[0].length, 16384);

  h.clock.advance(1000);
  const tooLong = await h.service.handleFrame(h.context, updateFrame(rejected, { msg_id: 'p-16385' }));
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.code, 'text_too_long');
  assert.equal(h.io.state.writeCalls, 1, '超长文本不得写入剪贴板');
  const err = h.errors().find((entry) => entry.frame.reply_to === 'p-16385');
  assert.ok(err);
  assert.equal(err.frame.code, 'text_too_long');
  assert.match(err.frame.message, /16385/);
  assert.match(err.frame.message, /16384/);
  assert.equal(h.service.getSummary().lastReject.code, 'text_too_long');
  assert.equal(h.service.getSummary().lastReject.reason, 'too_long');

  // 去掉末尾一个 LF 后等于 16384 的文本应接受
  h.clock.advance(1000);
  const secondAccepted = 'b'.repeat(16384);
  const withTrail = await h.service.handleFrame(h.context, updateFrame(`${secondAccepted}\n`, {
    msg_id: 'p-trail',
  }));
  assert.equal(withTrail.ok, true);
  assert.equal(h.io.state.writes.length, 2);
  assert.equal(h.io.state.writes[1].length, 16384);
  assert.equal(h.io.state.writes[1], secondAccepted);

  // 出站超长：PC 端复制 16385 以上文本被跳过，原因写进摘要
  const h2 = makeHarness({ enabled: true, clipboard: 'base2' });
  await h2.service.pollOnce();
  h2.clock.advance(1000);
  h2.io.state.clipboard = rejected;
  const poll = await h2.service.pollOnce();
  assert.equal(poll.skipped, 'too_long');
  assert.equal(h2.updates().length, 0);
  const skip = h2.service.getSummary().lastSkip;
  assert.equal(skip.reason, 'too_long');
  assert.equal(skip.code, 'text_too_long');
  assert.ok(skip.message.includes('16385'));
});

test('URL 原样往返，digest/缺失/格式错误都拒绝且原因可见', async () => {
  const url = 'https://example.com/path?a=1&b=%E4%B8%AD%E6%96%87#frag';
  const h = makeHarness({ enabled: true, clipboard: 'base' });
  await h.service.pollOnce();
  h.clock.advance(1000);
  const rUrl = await h.service.handleFrame(h.context, updateFrame(url, { msg_id: 'p-url' }));
  assert.equal(rUrl.ok, true);
  assert.equal(h.io.state.clipboard, url);

  // digest 不符
  h.clock.advance(1000);
  const mismatch = await h.service.handleFrame(h.context, updateFrame('digest-body', {
    msg_id: 'p-bad-digest',
    digest: '0'.repeat(64),
  }));
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'digest_mismatch');
  assert.equal(h.io.state.writeCalls, 1);
  const mismatchErr = h.errors().find((entry) => entry.frame.reply_to === 'p-bad-digest');
  assert.ok(mismatchErr);
  assert.match(mismatchErr.frame.message, /摘要不一致/);
  assert.equal(h.service.getSummary().lastReject.code, 'digest_mismatch');
  assert.equal(h.service.getSummary().lastReject.reason, 'digest_mismatch');

  // 缺少 digest
  h.clock.advance(1000);
  const missing = updateFrame('missing-digest');
  delete missing.digest;
  const missingRes = await h.service.handleFrame(h.context, missing);
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.code, 'digest_mismatch');
  assert.equal(h.service.getSummary().lastReject.reason, 'missing_digest');

  // ack digest 不符：PC 发 update 后收到手机 ack 摘要不同的拒绝原因可见
  const h2 = makeHarness({ enabled: true, clipboard: 'base2' });
  await h2.service.pollOnce();
  h2.clock.advance(1000);
  h2.io.state.clipboard = 'pc-update-for-ack';
  const sentPoll = await h2.service.pollOnce();
  assert.equal(sentPoll.sent, 1);
  const sentFrame = h2.updates()[0].frame;
  const ackRes = await h2.service.handleFrame(h2.context, {
    type: contract.FRAME_TYPES.CLIPBOARD_ACK,
    protocol: 2,
    msg_id: 'ack-bad',
    reply_to: sentFrame.msg_id,
    status: 'applied',
    digest: 'f'.repeat(64),
  });
  assert.equal(ackRes.ok, false);
  assert.equal(ackRes.code, 'digest_mismatch');
  assert.equal(h2.service.getSummary().lastReject.reason, 'ack_digest_mismatch');
});

test('限频：出站 800ms/30 每分钟与入站 800ms/30 每分钟都拒绝并记录原因', async () => {
  // 出站最小间隔
  const clock = makeClock();
  const h = makeHarness({
    enabled: true,
    clipboard: 'limit-base',
    clock,
    serviceOptions: { minIntervalMs: 800, maxPerMinute: 30 },
  });
  await h.service.pollOnce();
  clock.advance(1000);
  h.io.state.clipboard = 'first-copy';
  assert.equal((await h.service.pollOnce()).sent, 1);
  clock.advance(100);
  h.io.state.clipboard = 'second-copy';
  const limited = await h.service.pollOnce();
  assert.equal(limited.skipped, 'rate_limited');
  assert.equal(limited.reason, 'min_interval');
  assert.equal(h.updates().length, 1);
  assert.equal(h.service.getSummary().lastSkip.reason, 'rate_limited');
  assert.equal(h.service.getSummary().lastSkip.cause, 'min_interval');
  assert.equal(h.service.getSummary().lastSkip.code, 'rate_limited');
  assert.match(h.service.getSummary().lastSkip.message, /800ms/);
  clock.advance(800);
  h.io.state.clipboard = 'third-copy';
  assert.equal((await h.service.pollOnce()).sent, 1);
  assert.equal(h.updates().length, 2);

  // 出站每分钟上限
  const clock2 = makeClock();
  const h2 = makeHarness({
    enabled: true,
    clipboard: 'minute-base',
    clock: clock2,
    serviceOptions: { minIntervalMs: 0, maxPerMinute: 2 },
  });
  await h2.service.pollOnce();
  for (let i = 1; i <= 2; i += 1) {
    clock2.advance(1000);
    h2.io.state.clipboard = `minute-${i}`;
    assert.equal((await h2.service.pollOnce()).sent, 1);
  }
  clock2.advance(1000);
  h2.io.state.clipboard = 'minute-3';
  const perMinute = await h2.service.pollOnce();
  assert.equal(perMinute.skipped, 'rate_limited');
  assert.equal(perMinute.reason, 'max_per_minute');
  assert.equal(h2.updates().length, 2);
  assert.equal(h2.service.getSummary().lastSkip.cause, 'max_per_minute');

  // 入站最小间隔
  const clock3 = makeClock();
  const h3 = makeHarness({
    enabled: true,
    clipboard: 'in-base',
    clock: clock3,
    serviceOptions: { minIntervalMs: 800, maxPerMinute: 30 },
  });
  await h3.service.pollOnce();
  clock3.advance(1000);
  const ok1 = await h3.service.handleFrame(h3.context, updateFrame('in-one', { msg_id: 'in-1' }));
  assert.equal(ok1.ok, true);
  clock3.advance(100);
  const limitedIn = await h3.service.handleFrame(h3.context, updateFrame('in-two', { msg_id: 'in-2' }));
  assert.equal(limitedIn.ok, false);
  assert.equal(limitedIn.code, 'rate_limited');
  assert.equal(h3.io.state.writeCalls, 1);
  assert.equal(h3.service.getSummary().lastReject.code, 'rate_limited');
  assert.equal(h3.service.getSummary().lastReject.reason, 'min_interval');
  const limitedErr = h3.errors().find((entry) => entry.frame.reply_to === 'in-2');
  assert.ok(limitedErr);
  assert.match(limitedErr.frame.message, /800ms/);
  clock3.advance(800);
  const ok3 = await h3.service.handleFrame(h3.context, updateFrame('in-three', { msg_id: 'in-3' }));
  assert.equal(ok3.ok, true);

  // 入站每分钟上限
  const clock4 = makeClock();
  const h4 = makeHarness({
    enabled: true,
    clipboard: 'in-minute-base',
    clock: clock4,
    serviceOptions: { minIntervalMs: 0, maxPerMinute: 2 },
  });
  await h4.service.pollOnce();
  for (let i = 1; i <= 2; i += 1) {
    clock4.advance(1000);
    const r = await h4.service.handleFrame(h4.context, updateFrame(`in-minute-${i}`, { msg_id: `inm-${i}` }));
    assert.equal(r.ok, true);
  }
  clock4.advance(1000);
  const maxIn = await h4.service.handleFrame(h4.context, updateFrame('in-minute-3', { msg_id: 'inm-3' }));
  assert.equal(maxIn.ok, false);
  assert.equal(maxIn.code, 'rate_limited');
  assert.equal(h4.service.getSummary().lastReject.reason, 'max_per_minute');
  assert.equal(h4.io.state.writeCalls, 2);
});

test('非文本/来源端/超长：拒绝原因可见且不写剪贴板', async () => {
  const h = makeHarness({ enabled: true, clipboard: 'base' });
  await h.service.pollOnce();
  h.clock.advance(1000);

  const nonText = { ...updateFrame('placeholder'), text: { type: 'image/png', bytes: 12 }, digest: sha('placeholder') };
  nonText.msg_id = 'non-text-1';
  const r1 = await h.service.handleFrame(h.context, nonText);
  assert.equal(r1.ok, false);
  assert.equal(r1.code, 'non_text');
  const e1 = h.errors().find((entry) => entry.frame.reply_to === 'non-text-1');
  assert.ok(e1);
  assert.match(e1.frame.message, /不是文本/);
  assert.equal(e1.frame.details.reason, 'non_text');

  h.clock.advance(1000);
  const nulFrame = updateFrame('bad\0text', { msg_id: 'non-text-nul' });
  nulFrame.digest = sha('bad\0text');
  const rNul = await h.service.handleFrame(h.context, nulFrame);
  assert.equal(rNul.code, 'non_text');

  // 来源端为 pc（回环帧）必须拒绝
  h.clock.advance(1000);
  const selfOrigin = await h.service.handleFrame(h.context, updateFrame('loop-body', {
    msg_id: 'bad-origin',
    origin: 'pc',
  }));
  assert.equal(selfOrigin.ok, false);
  assert.equal(selfOrigin.code, 'bad_origin');
  assert.equal(h.service.getSummary().lastReject.reason, 'invalid_origin');
  const e2 = h.errors().find((entry) => entry.frame.reply_to === 'bad-origin');
  assert.ok(e2);
  assert.match(e2.frame.message, /origin=pc/);

  assert.equal(h.io.state.writeCalls, 0);

  // PC 读到非文本剪贴板：跳过并记录原因
  const h2 = makeHarness({ enabled: true, clipboard: 'ignored' });
  h2.io.state.readOverride = () => ({ ok: true, text: '', empty: false, nonText: true });
  const skip = await h2.service.pollOnce();
  assert.equal(skip.skipped, 'non_text');
  assert.equal(h2.updates().length, 0);
  assert.equal(h2.service.getSummary().lastSkip.reason, 'non_text');
  assert.equal(h2.service.getSummary().stats.nonTextSkipped, 1);
  assert.match(h2.service.getSummary().lastSkip.message, /不是文本/);
});

test('IO 超时/挂起不阻塞事件循环，读写失败后轮询仍可继续并记录错误', async () => {
  // 1) 挂起的读不会阻塞事件循环 tick；完成后照常调度下一次轮询
  let releaseRead;
  const pendingRead = new Promise((resolve) => { releaseRead = resolve; });
  const io = makeFakeIo('base');
  io.state.readOverride = () => pendingRead;
  const h = makeHarness({ enabled: true, io, autoTimers: true });
  const pollPromise = h.service.pollOnce();
  let ticked = false;
  await new Promise((resolve) => { setTimeout(() => { ticked = true; resolve(); }, 20); });
  assert.equal(ticked, true, '剪贴板 IO 挂起时事件循环必须仍能处理定时器');
  assert.equal(h.service.getSummary().polling, true);
  assert.equal(h.updates().length, 0);
  releaseRead({ ok: true, text: 'base', empty: false, nonText: false });
  const base = await pollPromise;
  assert.equal(base.skipped, 'baseline');
  assert.equal(h.scheduled.length, 1);
  assert.equal(h.scheduled[0].ms, 1000);

  // 2) 读超时结果：不抛错、记录 lastError、仍继续排下一次轮询
  const h2 = makeHarness({ enabled: true, clipboard: 'x', autoTimers: true });
  h2.io.state.readOverride = () => ({
    ok: false,
    code: 'CLIPBOARD_IO_TIMEOUT',
    message: '读取系统剪贴板超时（5000ms）：请检查桌面会话与系统剪贴板服务后重试',
  });
  const timeoutPoll = await h2.service.pollOnce();
  assert.equal(timeoutPoll.ok, false);
  assert.equal(timeoutPoll.code, 'CLIPBOARD_IO_TIMEOUT');
  assert.equal(h2.service.getSummary().lastError.code, 'CLIPBOARD_IO_TIMEOUT');
  assert.equal(h2.service.getSummary().stats.readErrors, 1);
  assert.equal(h2.scheduled.length, 1);

  // 3) 写入超时：回统一 error（CLIPBOARD_IO_TIMEOUT），不回 ack，原因写摘要
  const h3 = makeHarness({ enabled: true, clipboard: 'base3' });
  await h3.service.pollOnce();
  h3.clock.advance(1000);
  h3.io.state.writeOverride = () => ({
    ok: false,
    code: 'CLIPBOARD_IO_TIMEOUT',
    message: '写入系统剪贴板超时（5000ms）：请检查桌面会话与系统剪贴板服务后重试',
  });
  const writeTimeout = await h3.service.handleFrame(h3.context, updateFrame('write-me', { msg_id: 'write-timeout' }));
  assert.equal(writeTimeout.ok, false);
  assert.equal(writeTimeout.code, 'clipboard_write_failed');
  assert.equal(writeTimeout.reason, 'io_timeout');
  assert.equal(h3.acks().length, 0);
  const wErr = h3.errors().find((entry) => entry.frame.reply_to === 'write-timeout');
  assert.ok(wErr);
  assert.equal(wErr.frame.code, 'clipboard_write_failed');
  assert.match(wErr.frame.message, /写入电脑剪贴板超时/);
  assert.equal(h3.service.getSummary().lastReject.reason, 'io_timeout');

  // 4) 写失败后下一次正常 update 仍可工作
  h3.io.state.writeOverride = null;
  h3.clock.advance(1000);
  const recovered = await h3.service.handleFrame(h3.context, updateFrame('write-recovered', { msg_id: 'write-ok' }));
  assert.equal(recovered.ok, true);
  assert.equal(recovered.status, 'applied');
});

test('开关关闭立即停止：in-flight 轮询不再发帧；关闭后 update 回 PC_DISABLED', async () => {
  let releaseRead;
  const io = makeFakeIo('before-disable');
  io.state.readOverride = () => new Promise((resolve) => { releaseRead = resolve; });
  const h = makeHarness({ enabled: true, io, autoTimers: true });
  const pending = h.service.pollOnce();
  h.service.setEnabled(false);
  assert.equal(h.service.getSummary().enabled, false);
  assert.equal(h.service.getSummary().autoPolling, false);
  releaseRead({ ok: true, text: 'late-copy', empty: false, nonText: false });
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'disabled');
  assert.equal(h.updates().length, 0);
  assert.equal(h.scheduled.length, 0);

  h.clock.advance(1000);
  const update = await h.service.handleFrame(h.context, updateFrame('after-disable', { msg_id: 'after-off' }));
  assert.equal(update.code, 'pc_disabled');
  assert.equal(h.io.state.writeCalls, 0);
});

test('自动轮询：完成后再 setTimeout(pollMs) 串行调度，不重叠；关闭停止', async () => {
  const h = makeHarness({ enabled: true, clipboard: 'auto-base', autoTimers: true });
  assert.equal(h.service.onDeviceConnected(), true);
  // 立即触发一次 poll（异步读 fake io），等它完成
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.scheduled.length, 1, 'poll 完成后应安排下一次 setTimeout');
  assert.equal(h.scheduled[0].ms, 1000);
  assert.equal(h.service.getSummary().polling, false);

  // 触发定时器里的下一轮；先改剪贴板
  h.clock.advance(1000);
  h.io.state.clipboard = 'auto-next';
  const firstTimer = h.scheduled[0];
  firstTimer.fn();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.updates().length, 1);
  assert.equal(h.updates()[0].frame.text, 'auto-next');
  assert.equal(h.scheduled.length, 2);
  assert.equal(firstTimer.cancelled, false);

  // 关闭/停止后不再调度
  h.service.close();
  const scheduledBefore = h.scheduled.length;
  assert.equal(scheduledBefore, 2);
  assert.equal(h.scheduled[1].cancelled, true);
  assert.equal(h.service.start(), false);
  assert.equal(h.scheduled.length, scheduledBefore);
});

test('日志/摘要无正文边界：多种操作后日志与 /state 摘要均不含剪贴板文本', async () => {
  const sensitive = 'SECRET-CLIPBOARD-%s';
  const h = makeHarness({ enabled: true, clipboard: `base-${sensitive}` });
  await h.service.pollOnce();
  h.clock.advance(1000);
  h.io.state.clipboard = `pc-${sensitive}`;
  await h.service.pollOnce();
  h.clock.advance(1000);
  await h.service.handleFrame(h.context, updateFrame(`phone-${sensitive}`, { msg_id: 'secret-1' }));
  h.clock.advance(1000);
  await h.service.handleFrame(h.context, updateFrame(`bad-${sensitive}`, {
    msg_id: 'secret-2',
    digest: '0'.repeat(64),
  }));

  const logged = JSON.stringify(h.notes);
  const summary = JSON.stringify(h.service.getSummary());
  for (const marker of ['SECRET-CLIPBOARD', `pc-SECRET`, `phone-SECRET`, `bad-SECRET`]) {
    assert.equal(logged.includes(marker), false, `日志泄漏 ${marker}`);
    assert.equal(summary.includes(marker), false, `摘要泄漏 ${marker}`);
  }
  assert.ok(h.notes.length > 0);
  assert.equal(h.service.getSummary().lastDigest.length, 64);
});

test('手机线上帧形态：source/origin/direction/ts/chars 完整时正常应用；错方向回 bad_origin', async () => {
  const h = makeHarness({ enabled: true, clipboard: 'shape-base' });
  await h.service.pollOnce();
  h.clock.advance(1000);
  const normalized = '线上形态\r\n第二行';
  const expected = contract.normalizeClipboardText(normalized);
  const mobileFrame = {
    type: contract.FRAME_TYPES.CLIPBOARD_UPDATE,
    protocol: 2,
    msg_id: 'mobile-shape-1',
    source: 'phone',
    origin: 'phone',
    direction: 'phone2pc',
    text: normalized,
    digest: sha(expected),
    chars: expected.length,
    ts: h.clock.now(),
    timestamp: h.clock.now(),
  };
  const ok = await h.service.handleFrame(h.context, mobileFrame);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.status, 'applied');
  assert.equal(h.io.state.clipboard, expected);
  const ack = h.acks()[0].frame;
  assert.equal(ack.type, contract.FRAME_TYPES.CLIPBOARD_ACK);
  assert.equal(ack.status, 'applied');
  assert.equal(ack.digest, sha(expected));

  h.clock.advance(1000);
  const badDir = await h.service.handleFrame(h.context, {
    ...mobileFrame,
    msg_id: 'mobile-shape-2',
    text: '方向错误',
    digest: sha('方向错误'),
    direction: 'pc2phone',
  });
  assert.equal(badDir.ok, false);
  assert.equal(badDir.code, 'bad_origin');
  assert.equal(h.io.state.clipboard, expected, '方向错误的更新不得写入剪贴板');
});

test('手机 ack 对齐：duplicate/rejected/applied 与统一 error(pc_disabled) 都正确记录且不误判', async () => {
  const clock = makeClock();
  const h = makeHarness({ enabled: true, clipboard: 'ack-base', clock });
  await h.service.pollOnce();
  clock.advance(1000);
  h.io.state.clipboard = 'pc-ack-1';
  await h.service.pollOnce();
  const frame1 = h.updates()[0].frame;

  // duplicate ack（手机端按防回环/去重忽略）
  const dup = await h.service.handleFrame(h.context, {
    type: contract.FRAME_TYPES.CLIPBOARD_ACK,
    protocol: 2,
    msg_id: 'ack-d',
    reply_to: frame1.msg_id,
    status: 'duplicate',
    applied: false,
    digest: frame1.digest,
    code: 'duplicate',
    message: '重复内容已忽略（防回环/去重）',
  });
  assert.equal(dup.ok, true);
  assert.equal(dup.status, 'duplicate');
  assert.equal(h.service.getSummary().stats.ackDuplicate, 1);
  assert.equal(h.service.getSummary().lastAck.status, 'duplicate');
  assert.equal(h.service.getSummary().lastReject, null);

  // applied ack
  clock.advance(1000);
  h.io.state.clipboard = 'pc-ack-2';
  await h.service.pollOnce();
  const frame2 = h.updates()[1].frame;
  const applied = await h.service.handleFrame(h.context, {
    type: contract.FRAME_TYPES.CLIPBOARD_ACK,
    protocol: 2,
    msg_id: 'ack-a',
    reply_to: frame2.msg_id,
    status: 'applied',
    applied: true,
    digest: frame2.digest,
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.status, 'applied');
  assert.equal(h.service.getSummary().lastAck.status, 'applied');
  assert.equal(h.service.getSummary().stats.ackApplied, 1);

  // rejected ack（手机端口令使用小写 code，如 text_too_long）
  clock.advance(1000);
  h.io.state.clipboard = 'pc-ack-3';
  await h.service.pollOnce();
  const frame3 = h.updates()[2].frame;
  const rejected = await h.service.handleFrame(h.context, {
    type: contract.FRAME_TYPES.CLIPBOARD_ACK,
    protocol: 2,
    msg_id: 'ack-r',
    reply_to: frame3.msg_id,
    status: 'rejected',
    applied: false,
    digest: frame3.digest,
    code: 'text_too_long',
    message: '内容超长',
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'text_too_long');
  assert.equal(h.service.getSummary().lastReject.code, 'text_too_long');
  assert.equal(h.service.getSummary().lastReject.reason, 'ack_rejected');
  assert.equal(h.service.getSummary().stats.ackRejected, 1);

  // 统一 error（pc_disabled）回复我们发出的 update
  clock.advance(1000);
  h.io.state.clipboard = 'pc-ack-4';
  const sent4 = await h.service.pollOnce();
  const peerErr = h.service.handleErrorFrame(h.context, {
    type: contract.FRAME_TYPES.ERROR,
    protocol: 2,
    msg_id: 'err-pc',
    reply_to: sent4.msgId,
    code: 'pc_disabled',
    message: '电脑端剪贴板同步未开启（pc_disabled）',
  });
  assert.equal(peerErr.ok, true);
  assert.equal(peerErr.code, 'pc_disabled');
  assert.equal(h.service.getSummary().lastError.code, 'pc_disabled');
  assert.equal(h.service.getSummary().lastReject.code, 'pc_disabled');
  assert.equal(h.service.getSummary().stats.errorsReceived, 1);
});

test('feature router 注册：clipboard:update/ack 走 router 幂等与归属校验，注销只删自己', async () => {
  featureRouter.resetForTest();
  const h = makeHarness({ enabled: true, clipboard: 'router-base' });
  await h.service.pollOnce();
  h.clock.advance(1000);
  const unregister = svc.registerClipboardHandlers(h.service);
  try {
    assert.equal(typeof featureRouter.getHandler(contract.FRAME_TYPES.CLIPBOARD_UPDATE), 'function');
    assert.equal(typeof featureRouter.getHandler(contract.FRAME_TYPES.CLIPBOARD_ACK), 'function');

    const frame = updateFrame('路由剪贴板内容', { deviceId: 'dev-a', msg_id: 'routed-1' });
    assert.equal(featureRouter.handle(h.context, frame), true);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.io.state.clipboard, '路由剪贴板内容');
    assert.ok(h.acks().some((entry) => entry.frame.reply_to === 'routed-1'));

    // 重复 msg_id 被 router 幂等账本吞掉，不重复写入
    const writesBefore = h.io.state.writeCalls;
    const duplicate = { ...updateFrame('should-not-write', { deviceId: 'dev-a', msg_id: 'routed-1' }) };
    assert.equal(featureRouter.handle(h.context, duplicate), true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.io.state.writeCalls, writesBefore);

    // deviceId 与连接身份不一致 → FORBIDDEN
    const mismatch = updateFrame('forbidden-text', { deviceId: 'other-device', msg_id: 'routed-2' });
    assert.equal(featureRouter.handle(h.context, mismatch), true);
    const forbidden = h.errors().find((entry) => entry.frame.code === 'FORBIDDEN');
    assert.ok(forbidden);
  } finally {
    unregister();
    assert.equal(featureRouter.getHandler(contract.FRAME_TYPES.CLIPBOARD_UPDATE), null);
    assert.equal(featureRouter.getHandler(contract.FRAME_TYPES.CLIPBOARD_ACK), null);
    featureRouter.resetForTest();
  }
});
