'use strict';

const test = require('node:test');
const { after } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const WebSocket = require('ws');

const { createRemoteControl } = require('./index');
const protocol = require('./protocol');
const { STATUS, INBOUND, OUTBOUND, ERROR_CODE } = protocol;

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function fakeCaps({ terminal = true } = {}) {
  const sent = [];
  const inputCalls = [];
  const interruptCalls = [];
  const subscribed = [];
  const unsubscribed = [];
  const handlers = new Map();
  const caps = {
    sent,
    inputCalls,
    interruptCalls,
    subscribed,
    unsubscribed,
    handlers,
    async listWorkspaces() {
      return [{ path: '/tmp/ws-a', name: 'ws-a' }];
    },
    async listTasks() {
      return [{ sessionId: 'sess_1', title: '任务一' }];
    },
    async loadSession({ sessionId }) {
      return { sessionId, messages: [] };
    },
    async sendMessage(msg) {
      sent.push(msg);
      return { ok: true };
    },
    async abort() {
      return { ok: true };
    },
    async respondControl() {
      return { ok: true };
    },
    async gateState() {
      return { mode: 'ask' };
    },
  };
  if (terminal) {
    caps.subscribeSession = async (opts) => {
      subscribed.push(opts);
      handlers.set(opts.sessionId, opts);
      return { ok: true, state: 'running', mode: opts.mode };
    };
    caps.unsubscribeSession = async (opts) => {
      unsubscribed.push(opts);
      handlers.delete(opts.sessionId);
      return { ok: true };
    };
    caps.sessionInput = async (opts) => {
      inputCalls.push(opts);
      return { ok: true };
    };
    caps.sessionInterrupt = async (opts) => {
      interruptCalls.push(opts);
      return { ok: true };
    };
  }
  return caps;
}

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

function client(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/r/ws`);
    const queue = [];
    const waiters = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      const idx = waiters.findIndex((w) => w.match(msg));
      if (idx >= 0) waiters.splice(idx, 1)[0].resolve(msg);
      else queue.push(msg);
    });
    ws.on('error', reject);
    ws.on('open', () => {
      const nextMatch = (match, ms = 3000, label = 'match') => {
        const hit = queue.findIndex(match);
        if (hit >= 0) return Promise.resolve(queue.splice(hit, 1)[0]);
        return new Promise((res, rej) => {
          const t = setTimeout(() => {
            rej(new Error(`等待 ${label} 超时；当前队列 ${JSON.stringify(queue.map((m) => m.type))}`));
          }, ms);
          waiters.push({ match, resolve: (m) => (clearTimeout(t), res(m)) });
        });
      };
      resolve({
        ws,
        nextMatch,
        next(type, ms = 3000) {
          return nextMatch((m) => m.type === type, ms, `type=${type}`);
        },
        drain() {
          return queue.splice(0, queue.length);
        },
        send(obj) {
          ws.send(JSON.stringify(obj));
        },
      });
    });
  });
}

const opened = [];
after(async () => {
  for (const rc of opened) {
    try {
      await rc.stop();
    } catch {
      /* 断言失败时服务可能已停 */
    }
  }
});

async function withServer({ terminal = true, rcOpts = {} } = {}) {
  const caps = rcOpts.capabilities || fakeCaps({ terminal });
  const port = await freePort();
  const rc = createRemoteControl({ ...rcOpts, port, capabilities: caps });
  opened.push(rc);
  await rc.start();
  return { rc, caps, port: rc.getStatus().port };
}

async function pairPhone(rc, port, role, approveOptions = {}) {
  const phone = await client(port);
  phone.send({
    khy_type: INBOUND.BOOTSTRAP,
    pairCode: rc.getStatus().pairCode,
    deviceInfo: { name: `Test-${role}` },
  });
  const pending = await phone.next(OUTBOUND.PAIR_PENDING);
  const approved = await rc.approvePairing(pending.pairingId, role, approveOptions);
  const boot = await phone.next(OUTBOUND.BOOTSTRAP);
  return { phone, boot, approved };
}

test('protocol: viewer 只可订阅/退订，输入与中断要求 operator；limits 来自契约', () => {
  assert.equal(protocol.scopeAllows(protocol.ROLE.VIEWER, INBOUND.TERMINAL_SUBSCRIBE), true);
  assert.equal(protocol.scopeAllows(protocol.ROLE.VIEWER, INBOUND.TERMINAL_UNSUBSCRIBE), true);
  assert.equal(protocol.scopeAllows(protocol.ROLE.VIEWER, INBOUND.TERMINAL_INPUT), false);
  assert.equal(protocol.scopeAllows(protocol.ROLE.VIEWER, INBOUND.TERMINAL_INTERRUPT), false);
  assert.equal(protocol.scopeAllows(protocol.ROLE.OPERATOR, INBOUND.TERMINAL_INPUT), true);
  assert.equal(protocol.scopeAllows(protocol.ROLE.OPERATOR, INBOUND.TERMINAL_INTERRUPT), true);
  assert.equal(protocol.isWriteAction(INBOUND.TERMINAL_INPUT), true);
  assert.equal(protocol.isWriteAction(INBOUND.TERMINAL_INTERRUPT), true);
  assert.equal(protocol.isWriteAction(INBOUND.TERMINAL_SUBSCRIBE), false);
  assert.equal(protocol.isTerminalType(INBOUND.TERMINAL_SUBSCRIBE), true);
  assert.equal(protocol.isTerminalType(INBOUND.SESSION_SEND), false);
  assert.equal(protocol.TERMINAL_LIMITS.MAX_OUTPUT_CHARS, 8000);
  assert.equal(protocol.TERMINAL_LIMITS.BUFFER_ITEMS, 500);
  assert.equal(protocol.TERMINAL_LIMITS.MAX_INPUT_CHARS, 4096);
  assert.equal(protocol.parseFrame({ khy_type: INBOUND.TERMINAL_SUBSCRIBE, sessionId: 's' }).ok, true);
  assert.equal(protocol.parseFrame({ khy_type: 'khy_not_a_frame' }).ok, false);
  assert.ok(OUTBOUND.TERMINAL_STATE && OUTBOUND.TERMINAL_OUTPUT && OUTBOUND.SESSION_EVENT);
});

test('viewer 可订阅只读输出但输入/中断被 FORBIDDEN 拒绝，且审计记录不含明文', async () => {
  const { rc, caps, port } = await withServer();
  const { phone, boot } = await pairPhone(rc, port, 'viewer');
  assert.equal(boot.result.role, 'viewer');
  assert.equal(boot.result.terminal.available, true);
  assert.equal(boot.result.terminal.writeGranted, false);
  assert.equal(boot.result.allowWrite, false);

  phone.send({ khy_type: INBOUND.TERMINAL_SUBSCRIBE, sessionId: 'sess_1' });
  const subscribed = await phone.nextMatch(
    (m) => m.type === OUTBOUND.TERMINAL_STATE && m.sessionId === 'sess_1' && m.state === 'subscribed',
  );
  assert.equal(subscribed.writeGranted, false);
  assert.equal(caps.subscribed.length, 1);
  assert.equal(caps.subscribed[0].sessionId, 'sess_1');

  const secretInput = 'viewer-secret-command --danger';
  phone.send({
    khy_type: INBOUND.TERMINAL_INPUT,
    requestId: 'v-in-1',
    sessionId: 'sess_1',
    text: secretInput,
  });
  const deniedInput = await phone.nextMatch((m) => m.type === OUTBOUND.ERROR && m.requestId === 'v-in-1');
  assert.equal(deniedInput.code, ERROR_CODE.FORBIDDEN);
  assert.match(deniedInput.message, /viewer/);
  assert.match(deniedInput.message, /operator/);
  assert.match(deniedInput.message, /授权/);
  assert.equal(caps.inputCalls.length, 0);

  phone.send({ khy_type: INBOUND.TERMINAL_INTERRUPT, requestId: 'v-int-1', sessionId: 'sess_1' });
  const deniedInterrupt = await phone.nextMatch((m) => m.type === OUTBOUND.ERROR && m.requestId === 'v-int-1');
  assert.equal(deniedInterrupt.code, ERROR_CODE.FORBIDDEN);
  assert.match(deniedInterrupt.message, /viewer/);
  assert.equal(caps.interruptCalls.length, 0);

  const audit = rc.getTerminalAudit();
  const inputAudit = audit.filter((a) => a.kind === INBOUND.TERMINAL_INPUT);
  assert.equal(inputAudit.length, 1);
  assert.equal(inputAudit[0].ok, false);
  assert.equal(inputAudit[0].code, ERROR_CODE.FORBIDDEN);
  assert.equal(inputAudit[0].role, 'viewer');
  assert.equal(inputAudit[0].sessionId, 'sess_1');
  assert.equal(inputAudit[0].textLength, secretInput.length);
  assert.equal(inputAudit[0].textHash, sha256Hex(secretInput));
  const interruptAudit = audit.filter((a) => a.kind === INBOUND.TERMINAL_INTERRUPT);
  assert.equal(interruptAudit.length, 1);
  assert.equal(interruptAudit[0].ok, false);
  assert.equal(interruptAudit[0].textLength, 0);
  assert.equal(interruptAudit[0].textHash, null);
  assert.ok(!JSON.stringify(audit).includes(secretInput), '审计只留 hash/length，不落明文');
  assert.ok(!JSON.stringify(rc.getStatus()).includes(secretInput));

  // viewer 仍可正常退订（只读控制动作）。
  phone.send({ khy_type: INBOUND.TERMINAL_UNSUBSCRIBE, sessionId: 'sess_1' });
  const unsub = await phone.nextMatch(
    (m) => m.type === OUTBOUND.TERMINAL_STATE && m.sessionId === 'sess_1' && m.state === 'unsubscribed',
  );
  assert.equal(unsub.wasSubscribed, true);
  assert.ok(caps.unsubscribed.some((u) => u.sessionId === 'sess_1'));
  await rc.stop();
});

test('operator 仍需独立写入授权（allowWrite）；授权后可输入/中断并记审计', async () => {
  const { rc, caps, port } = await withServer();
  const { phone, boot } = await pairPhone(rc, port, 'operator');
  assert.equal(boot.result.terminal.writeGranted, false);

  phone.send({ khy_type: INBOUND.TERMINAL_SUBSCRIBE, sessionId: 'sess_1' });
  const subscribed = await phone.nextMatch(
    (m) => m.type === OUTBOUND.TERMINAL_STATE && m.sessionId === 'sess_1' && m.state === 'subscribed',
  );
  assert.equal(subscribed.writeGranted, false);
  assert.equal(subscribed.mode, 'readonly');

  // 没有 allowWrite：operator 也不许写。
  phone.send({
    khy_type: INBOUND.TERMINAL_INPUT,
    requestId: 'op-1',
    sessionId: 'sess_1',
    text: 'echo hi',
  });
  const noGrant = await phone.nextMatch((m) => m.type === OUTBOUND.ERROR && m.requestId === 'op-1');
  assert.equal(noGrant.code, ERROR_CODE.FORBIDDEN);
  assert.match(noGrant.message, /allowWrite|写入授权/);
  assert.equal(caps.inputCalls.length, 0);

  phone.send({ khy_type: INBOUND.TERMINAL_INTERRUPT, requestId: 'op-2', sessionId: 'sess_1' });
  const noGrantInt = await phone.nextMatch((m) => m.type === OUTBOUND.ERROR && m.requestId === 'op-2');
  assert.equal(noGrantInt.code, ERROR_CODE.FORBIDDEN);
  assert.equal(caps.interruptCalls.length, 0);

  // 桌面端运行期授权（按会话）→ 手机收到 grant 状态，写入开放。
  const granted = rc.grantTerminalWrite('sess_1', true);
  assert.equal(granted.writeGranted, true);
  assert.equal(rc.terminalWriteGranted('sess_1'), true);
  const grantFrame = await phone.nextMatch(
    (m) => m.type === OUTBOUND.TERMINAL_STATE && m.state === 'grant' && m.sessionId === 'sess_1',
  );
  assert.equal(grantFrame.writeGranted, true);
  assert.equal(grantFrame.allowWrite, true);

  const inputText = 'echo hello-audit';
  phone.send({
    khy_type: INBOUND.TERMINAL_INPUT,
    requestId: 'op-3',
    sessionId: 'sess_1',
    text: inputText,
  });
  const ack = await phone.nextMatch((m) => m.type === OUTBOUND.TERMINAL_EVENT && m.requestId === 'op-3');
  assert.equal(ack.kind, 'input_ack');
  assert.equal(ack.ok, true);
  assert.equal(ack.sessionId, 'sess_1');
  assert.equal(caps.inputCalls.length, 1);
  assert.equal(caps.inputCalls[0].sessionId, 'sess_1');
  assert.equal(caps.inputCalls[0].text, inputText);
  assert.equal(caps.inputCalls[0].role, 'operator');
  assert.equal(caps.inputCalls[0].allowWrite, true);

  phone.send({ khy_type: INBOUND.TERMINAL_INTERRUPT, requestId: 'op-4', sessionId: 'sess_1' });
  const iack = await phone.nextMatch((m) => m.type === OUTBOUND.TERMINAL_EVENT && m.requestId === 'op-4');
  assert.equal(iack.kind, 'interrupt_ack');
  assert.equal(iack.ok, true);
  assert.equal(caps.interruptCalls.length, 1);

  const audit = rc.getTerminalAudit();
  const okInput = audit.find((a) => a.kind === INBOUND.TERMINAL_INPUT && a.ok === true);
  assert.ok(okInput);
  assert.equal(okInput.role, 'operator');
  assert.equal(okInput.sessionId, 'sess_1');
  assert.equal(okInput.textHash, sha256Hex(inputText));
  assert.equal(okInput.textLength, inputText.length);
  assert.ok(typeof okInput.timestamp === 'string' && typeof okInput.ts === 'number');
  const okInterrupt = audit.find((a) => a.kind === INBOUND.TERMINAL_INTERRUPT && a.ok === true);
  assert.ok(okInterrupt);
  assert.equal(okInterrupt.textHash, null);
  assert.equal(okInterrupt.textLength, 0);
  assert.ok(!JSON.stringify(audit).includes(inputText), '审计环不含写入明文');

  // 撤销授权后立即拒绝。
  rc.revokeTerminalWrite('sess_1');
  const revokeFrame = await phone.nextMatch(
    (m) => m.type === OUTBOUND.TERMINAL_STATE && m.state === 'grant' && m.writeGranted === false,
  );
  assert.ok(revokeFrame);
  phone.send({
    khy_type: INBOUND.TERMINAL_INPUT,
    requestId: 'op-5',
    sessionId: 'sess_1',
    text: 'echo after-revoke',
  });
  const revoked = await phone.nextMatch((m) => m.type === OUTBOUND.ERROR && m.requestId === 'op-5');
  assert.equal(revoked.code, ERROR_CODE.FORBIDDEN);
  assert.equal(caps.inputCalls.length, 1);
  await rc.stop();
});

test('approvePairing 可带 allowWrite 授权；bootstrap 与订阅状态反映写入权限', async () => {
  const { rc, port } = await withServer();
  const { phone, boot } = await pairPhone(rc, port, 'operator', { allowWrite: true });
  assert.equal(boot.result.allowWrite, true);
  assert.equal(boot.result.terminal.writeGranted, true);
  phone.send({ khy_type: INBOUND.TERMINAL_SUBSCRIBE, sessionId: 'sess_1' });
  const subscribed = await phone.nextMatch(
    (m) => m.type === OUTBOUND.TERMINAL_STATE && m.sessionId === 'sess_1' && m.state === 'subscribed',
  );
  assert.equal(subscribed.writeGranted, true);
  assert.equal(subscribed.mode, 'write');
  await rc.stop();
});

test('多路复用会话输出：按 sessionId 路由、独立 seq、退订后停发且缓冲供回放', async () => {
  const { rc, caps, port } = await withServer();
  const { phone } = await pairPhone(rc, port, 'operator', { allowWrite: true });

  phone.send({ khy_type: INBOUND.TERMINAL_SUBSCRIBE, sessionId: 'sess_a' });
  await phone.nextMatch(
    (m) => m.type === OUTBOUND.TERMINAL_STATE && m.sessionId === 'sess_a' && m.state === 'subscribed',
  );
  phone.send({ khy_type: INBOUND.TERMINAL_SUBSCRIBE, sessionId: 'sess_b' });
  await phone.nextMatch(
    (m) => m.type === OUTBOUND.TERMINAL_STATE && m.sessionId === 'sess_b' && m.state === 'subscribed',
  );

  const ha = caps.handlers.get('sess_a');
  const hb = caps.handlers.get('sess_b');
  assert.ok(ha && hb, 'capabilities 收到的回调应可驱动输出');

  ha.onOutput('A-one');
  hb.onOutput({ text: 'B-one', stream: 'stderr' });
  const oa = await phone.nextMatch((m) => m.type === OUTBOUND.TERMINAL_OUTPUT && m.sessionId === 'sess_a');
  assert.equal(oa.text, 'A-one');
  assert.equal(oa.seq, 1);
  const ob = await phone.nextMatch((m) => m.type === OUTBOUND.TERMINAL_OUTPUT && m.sessionId === 'sess_b');
  assert.equal(ob.text, 'B-one');
  assert.equal(ob.stream, 'stderr');
  assert.equal(ob.seq, 1, '每个会话自己的 seq 从 1 开始');

  const item = rc.broadcastTerminalOutput('sess_a', 'A-two');
  assert.equal(item.seq, 2);
  const oa2 = await phone.nextMatch(
    (m) => m.type === OUTBOUND.TERMINAL_OUTPUT && m.sessionId === 'sess_a' && m.seq === 2,
  );
  assert.equal(oa2.text, 'A-two');

  ha.onEvent({ kind: 'custom_event', detail: 'x' });
  const sevA = await phone.nextMatch((m) => m.type === OUTBOUND.SESSION_EVENT && m.sessionId === 'sess_a');
  assert.equal(sevA.event.kind, 'custom_event');
  rc.broadcastSessionEvent('sess_b', { kind: 'ping' });
  const sevB = await phone.nextMatch((m) => m.type === OUTBOUND.SESSION_EVENT && m.sessionId === 'sess_b');
  assert.equal(sevB.event.kind, 'ping');

  rc.broadcastTerminalState('sess_b', 'running', { seq: 7 });
  const stateB = await phone.nextMatch(
    (m) => m.type === OUTBOUND.TERMINAL_STATE && m.sessionId === 'sess_b' && m.state === 'running',
  );
  assert.equal(stateB.seq, 7);

  phone.send({ khy_type: INBOUND.TERMINAL_UNSUBSCRIBE, sessionId: 'sess_a' });
  await phone.nextMatch(
    (m) => m.type === OUTBOUND.TERMINAL_STATE && m.sessionId === 'sess_a' && m.state === 'unsubscribed',
  );
  rc.broadcastTerminalOutput('sess_a', 'A-hidden');
  rc.broadcastTerminalOutput('sess_b', 'B-visible');
  const ob2 = await phone.nextMatch((m) => m.type === OUTBOUND.TERMINAL_OUTPUT && m.sessionId === 'sess_b');
  assert.equal(ob2.text, 'B-visible');
  await new Promise((resolve) => setTimeout(resolve, 80));
  const leaked = phone.drain().filter((m) => m.type === OUTBOUND.TERMINAL_OUTPUT && m.sessionId === 'sess_a');
  assert.equal(leaked.length, 0, '退订后 sess_a 的输出不得再下发');
  assert.ok(rc.getTerminalBuffer('sess_a').some((i) => i.text === 'A-hidden'), '缓冲保留供重新订阅回放');
  await rc.stop();
});

test('capabilities 缺失：subscribe/input/interrupt 回 UNSUPPORTED_ACTION，unsubscribe 优雅退订', async () => {
  const { rc, caps, port } = await withServer({ terminal: false });
  const { phone, boot } = await pairPhone(rc, port, 'operator', { allowWrite: true });
  assert.equal(boot.result.terminal.available, false);
  assert.equal(boot.result.terminal.writeGranted, true);

  phone.send({ khy_type: INBOUND.TERMINAL_SUBSCRIBE, requestId: 'm-sub', sessionId: 'sess_1' });
  const subErr = await phone.nextMatch((m) => m.type === OUTBOUND.ERROR && m.requestId === 'm-sub');
  assert.equal(subErr.code, ERROR_CODE.UNSUPPORTED_ACTION);
  assert.match(subErr.message, /终端流能力|更新/);

  phone.send({ khy_type: INBOUND.TERMINAL_UNSUBSCRIBE, requestId: 'm-unsub', sessionId: 'sess_1' });
  const unsub = await phone.nextMatch(
    (m) => m.type === OUTBOUND.TERMINAL_STATE && m.sessionId === 'sess_1' && m.state === 'unsubscribed',
  );
  assert.equal(unsub.warning, ERROR_CODE.UNSUPPORTED_ACTION);
  assert.equal(unsub.capabilityCalled, false);
  const unsubErr = await phone.nextMatch((m) => m.type === OUTBOUND.ERROR && m.requestId === 'm-unsub');
  assert.equal(unsubErr.code, ERROR_CODE.UNSUPPORTED_ACTION);
  assert.match(unsubErr.message, /终端退订能力|取消订阅|更新/);

  phone.send({
    khy_type: INBOUND.TERMINAL_INPUT,
    requestId: 'm-in',
    sessionId: 'sess_1',
    text: 'ls',
  });
  const inErr = await phone.nextMatch((m) => m.type === OUTBOUND.ERROR && m.requestId === 'm-in');
  assert.equal(inErr.code, ERROR_CODE.UNSUPPORTED_ACTION);
  assert.match(inErr.message, /终端输入能力|更新/);
  assert.equal(caps.inputCalls.length, 0);

  phone.send({ khy_type: INBOUND.TERMINAL_INTERRUPT, requestId: 'm-int', sessionId: 'sess_1' });
  const intErr = await phone.nextMatch((m) => m.type === OUTBOUND.ERROR && m.requestId === 'm-int');
  assert.equal(intErr.code, ERROR_CODE.UNSUPPORTED_ACTION);
  assert.match(intErr.message, /终端中断能力|更新/);
  assert.equal(caps.interruptCalls.length, 0);

  const failedAudits = rc.getTerminalAudit().filter((a) => a.ok === false);
  assert.ok(failedAudits.some((a) => a.kind === INBOUND.TERMINAL_INPUT && a.code === ERROR_CODE.UNSUPPORTED_ACTION));
  assert.ok(failedAudits.some((a) => a.kind === INBOUND.TERMINAL_INTERRUPT && a.code === ERROR_CODE.UNSUPPORTED_ACTION));
  await rc.stop();
});

test('subscribeSession 抛错：回 HOST_UNAVAILABLE 并清理本地订阅', async () => {
  const { rc, caps, port } = await withServer();
  caps.subscribeSession = async () => {
    throw new Error('host terminal unavailable');
  };
  const { phone } = await pairPhone(rc, port, 'viewer');
  phone.send({ khy_type: INBOUND.TERMINAL_SUBSCRIBE, requestId: 'boom-1', sessionId: 'sess_bad' });
  const err = await phone.nextMatch((m) => m.type === OUTBOUND.ERROR && m.requestId === 'boom-1');
  assert.equal(err.code, ERROR_CODE.HOST_UNAVAILABLE);
  assert.match(err.message, /终端订阅失败|host/);
  assert.deepEqual(rc.getStatus().terminal.subscriptions, []);
  await rc.stop();
});

test('帧上限：单帧输出截断到 8000 字符，输入上限 4096，每会话缓冲 500 条', async () => {
  const { rc, caps, port } = await withServer({ rcOpts: { allowWrite: true } });
  const { phone, boot } = await pairPhone(rc, port, 'operator');
  assert.equal(boot.result.terminal.writeGranted, true, '构造选项 allowWrite 生效');
  phone.send({ khy_type: INBOUND.TERMINAL_SUBSCRIBE, sessionId: 'sess_cap' });
  await phone.nextMatch(
    (m) => m.type === OUTBOUND.TERMINAL_STATE && m.sessionId === 'sess_cap' && m.state === 'subscribed',
  );

  const big = 'x'.repeat(9000);
  const item = rc.broadcastTerminalOutput('sess_cap', big);
  assert.equal(item.text.length, 8000);
  assert.equal(item.truncated, true);
  const frame = await phone.nextMatch(
    (m) => m.type === OUTBOUND.TERMINAL_OUTPUT && m.sessionId === 'sess_cap' && m.seq === item.seq,
  );
  assert.equal(frame.text.length, 8000);
  assert.equal(frame.truncated, true);

  phone.send({
    khy_type: INBOUND.TERMINAL_INPUT,
    requestId: 'too-long',
    sessionId: 'sess_cap',
    text: 'a'.repeat(4097),
  });
  const tooLong = await phone.nextMatch((m) => m.type === OUTBOUND.ERROR && m.requestId === 'too-long');
  assert.equal(tooLong.code, ERROR_CODE.UNSUPPORTED_ACTION);
  assert.match(tooLong.message, /4096|过长/);
  assert.equal(caps.inputCalls.length, 0);

  phone.send({ khy_type: INBOUND.TERMINAL_UNSUBSCRIBE, sessionId: 'sess_cap' });
  await phone.nextMatch(
    (m) => m.type === OUTBOUND.TERMINAL_STATE && m.sessionId === 'sess_cap' && m.state === 'unsubscribed',
  );
  for (let i = 0; i < 600; i += 1) {
    rc.broadcastTerminalOutput('sess_cap', `line-${i}`);
  }
  const buf = rc.getTerminalBuffer('sess_cap');
  assert.equal(buf.length, 500);
  assert.equal(buf[0].seq, 102, '1 条大输出 + 600 行 → 保留最后 500 条（seq 102..601）');
  assert.equal(buf[buf.length - 1].seq, 601);
  assert.equal(buf[buf.length - 1].text, 'line-599');
  await rc.stop();
});

test('审计文件：追加 JSONL，记录时间/角色/会话/类型/hash/长度/结果，不含明文', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-wr-terminal-audit-'));
  try {
    const auditPath = path.join(tmp, 'terminal-audit.jsonl');
    const { rc, port } = await withServer({ rcOpts: { terminalAuditFile: auditPath, allowWrite: true } });
    const { phone } = await pairPhone(rc, port, 'operator');
    phone.send({ khy_type: INBOUND.TERMINAL_SUBSCRIBE, sessionId: 'sess_1' });
    await phone.nextMatch(
      (m) => m.type === OUTBOUND.TERMINAL_STATE && m.sessionId === 'sess_1' && m.state === 'subscribed',
    );
    const secret = 'audit-secret-token-xyz';
    phone.send({
      khy_type: INBOUND.TERMINAL_INPUT,
      requestId: 'aud-1',
      sessionId: 'sess_1',
      text: secret,
    });
    await phone.nextMatch((m) => m.type === OUTBOUND.TERMINAL_EVENT && m.requestId === 'aud-1');
    const raw = fs.readFileSync(auditPath, 'utf8').trim();
    assert.ok(raw.length > 0, '审计文件应已写入');
    assert.ok(!raw.includes(secret), '文件内不得出现写入明文');
    const lines = raw.split(/\r?\n/);
    const record = JSON.parse(lines[lines.length - 1]);
    assert.equal(record.kind, INBOUND.TERMINAL_INPUT);
    assert.equal(record.role, 'operator');
    assert.equal(record.sessionId, 'sess_1');
    assert.equal(record.ok, true);
    assert.equal(record.textHash, sha256Hex(secret));
    assert.equal(record.textLength, secret.length);
    assert.ok(typeof record.ts === 'number');
    assert.ok(typeof record.timestamp === 'string' && record.timestamp.includes('T'));
    await rc.stop();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
