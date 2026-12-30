'use strict';

const test = require('node:test');
const { after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const https = require('https');
const vm = require('vm');
const WebSocket = require('ws');

const { createRemoteControl } = require('./index');
const { renderMobilePage } = require('./mobilePage');
const { STATUS, INBOUND, OUTBOUND, ERROR_CODE } = require('./protocol');
const certFixture = require('./__tests__/deviceLinkTestCert');

function fakeCaps() {
  const sent = [];
  return {
    sent,
    async listWorkspaces() {
      return [{ path: '/tmp/ws-a', name: 'ws-a' }];
    },
    async listTasks() {
      return [{ sessionId: 'sess_1', title: '任务一', updatedAt: Date.now() }];
    },
    async loadSession({ sessionId }) {
      return { sessionId, messages: [{ role: 'user', content: '早' }] };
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
}

function client(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/r/ws`);
    const queue = [];
    const waiters = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      const idx = waiters.findIndex((w) => w.type === msg.type);
      if (idx >= 0) waiters.splice(idx, 1)[0].resolve(msg);
      else queue.push(msg);
    });
    ws.on('open', () =>
      resolve({
        ws,
        next(type, ms = 3000) {
          const hit = queue.findIndex((m) => m.type === type);
          if (hit >= 0) return Promise.resolve(queue.splice(hit, 1)[0]);
          return new Promise((res, rej) => {
            const t = setTimeout(() => rej(new Error(`等待 ${type} 超时`)), ms);
            waiters.push({ type, resolve: (m) => (clearTimeout(t), res(m)) });
          });
        },
        send(obj) {
          ws.send(JSON.stringify(obj));
        },
      }),
    );
    ws.on('error', reject);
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

async function withServer(opts = {}) {
  const caps = fakeCaps();
  const pending = [];
  const rc = createRemoteControl({
    port: opts.port || 19413 + Math.floor(Math.random() * 400),
    lanEnabled: opts.lanEnabled,
    capabilities: caps,
    onPairRequest: (r) => pending.push(r),
    ...opts.rc,
  });
  opened.push(rc);
  await rc.start();
  return { rc, caps, pending, port: rc.getStatus().port };
}

test('默认只绑 127.0.0.1，开启局域网开关后才是 0.0.0.0', async () => {
  const { rc, port } = await withServer();
  assert.equal(rc.getStatus().bindHost, '127.0.0.1');
  assert.equal(rc.getStatus().lanEnabled, false);
  assert.match(rc.getStatus().url, new RegExp(`http://127.0.0.1:${port}/r#p=`));
  await rc.stop();
});

test('配对码一次一用：同一码第二次提交拿 SESSION_NOT_FOUND', async () => {
  const { rc, pending, port } = await withServer();
  const code = rc.getStatus().pairCode;
  const a = await client(port);
  a.send({ khy_type: INBOUND.BOOTSTRAP, pairCode: code, deviceInfo: { name: 'A' } });
  const pp = await a.next(OUTBOUND.PAIR_PENDING);
  assert.equal(pp.pairingId, code);
  assert.equal(pending.length, 1);

  const b = await client(port);
  b.send({ khy_type: INBOUND.BOOTSTRAP, pairCode: code, deviceInfo: { name: 'B' } });
  const err = await b.next(OUTBOUND.ERROR);
  assert.equal(err.code, ERROR_CODE.NOT_FOUND);
  await rc.stop();
});

test('viewer 角色不能发消息；operator 可以，且事件能回流到手机', async () => {
  const { rc, caps, pending, port } = await withServer();
  const phone = await client(port);
  phone.send({ khy_type: INBOUND.BOOTSTRAP, pairCode: rc.getStatus().pairCode, deviceInfo: { name: 'Pixel' } });
  const { pairingId } = await phone.next(OUTBOUND.PAIR_PENDING);
  assert.equal(pending[0].pairingId, pairingId);

  const approved = await rc.approvePairing(pairingId, 'viewer');
  assert.equal(approved.ok, true);
  assert.equal(approved.device.role, 'viewer');
  const boot = await phone.next(OUTBOUND.BOOTSTRAP);
  assert.equal(boot.result.role, 'viewer');
  assert.ok(boot.result.token, 'token 随 bootstrap 响应下发一次');
  assert.equal(rc.getStatus().status, STATUS.ACTIVE);

  phone.send({ khy_type: INBOUND.SESSION_SEND, requestId: 'x1', sessionId: 'sess_1', text: 'hi' });
  const denied = await phone.next(OUTBOUND.ERROR);
  assert.equal(denied.code, ERROR_CODE.FORBIDDEN);
  assert.equal(caps.sent.length, 0);

  // 只读通道对 viewer 开放
  phone.send({ khy_type: INBOUND.TASK_LIST, requestId: 'x2' });
  const tasks = await phone.next(OUTBOUND.TASK_LIST);
  assert.equal(tasks.result[0].sessionId, 'sess_1');

  await rc.revokeDevice(approved.device.deviceId);
  const kicked = await phone.next(OUTBOUND.ERROR);
  assert.equal(kicked.code, ERROR_CODE.KICKED);

  // 换 operator 设备：旧码已被上一次扫码消费掉，必须走「刷新二维码」拿新码
  const phone2 = await client(port);
  const code2 = (await rc.refreshQr()).code;
  phone2.send({ khy_type: INBOUND.BOOTSTRAP, pairCode: code2, deviceInfo: { name: 'iPhone' } });
  const p2 = await phone2.next(OUTBOUND.PAIR_PENDING);
  await rc.approvePairing(p2.pairingId, 'operator');
  await phone2.next(OUTBOUND.BOOTSTRAP);
  phone2.send({ khy_type: INBOUND.SESSION_SEND, requestId: 'x3', sessionId: 'sess_1', text: '跑一下' });
  assert.ok(await phone2.next(OUTBOUND.SESSION_SEND));
  assert.deepEqual(caps.sent[0].text, '跑一下');

  rc.broadcastStream({ kind: 'chunk', text: '好的' });
  const stream = await phone2.next(OUTBOUND.STREAM);
  assert.equal(stream.event.text, '好的');
  assert.equal(typeof stream.seq, 'number');
  await rc.stop();
});

test('同一时间只允许一个手机页面：第二个拿 SESSION_CONFLICT', async () => {
  const { rc, pending, port } = await withServer();
  const a = await client(port);
  a.send({ khy_type: INBOUND.BOOTSTRAP, pairCode: rc.getStatus().pairCode, deviceInfo: { name: 'A' } });
  await a.next(OUTBOUND.PAIR_PENDING);
  await rc.approvePairing(pending[0].pairingId, 'operator');
  await a.next(OUTBOUND.BOOTSTRAP);

  const b = await client(port);
  b.send({ khy_type: INBOUND.BOOTSTRAP, token: 'not-a-real-token-but-irrelevant', deviceInfo: { name: 'B' } });
  const err = await b.next(OUTBOUND.ERROR);
  assert.ok([ERROR_CODE.CONFLICT, ERROR_CODE.EXPIRED].includes(err.code), `实际 ${err.code}`);
  await rc.stop();
});

test('刷新二维码作废旧 token 与旧链接', async () => {
  const { rc, pending, port } = await withServer();
  const a = await client(port);
  a.send({ khy_type: INBOUND.BOOTSTRAP, pairCode: rc.getStatus().pairCode, deviceInfo: { name: 'A' } });
  await a.next(OUTBOUND.PAIR_PENDING);
  const ok = await rc.approvePairing(pending[0].pairingId, 'operator');
  await a.next(OUTBOUND.BOOTSTRAP);

  const rotated = await rc.refreshQr();
  assert.match(rotated.code, /^[A-Z0-9]{8}$/, '刷新后给出新配对码');
  const err = await a.next(OUTBOUND.ERROR);
  assert.equal(err.code, ERROR_CODE.KICKED);

  const b = await client(port);
  b.send({ khy_type: INBOUND.BOOTSTRAP, token: 'stale', deviceInfo: { name: 'B' } });
  const e2 = await b.next(OUTBOUND.ERROR);
  assert.equal(e2.code, ERROR_CODE.EXPIRED);
  await rc.stop();
});

test('端口被占用时自动顺延，不崩', async () => {
  const first = await withServer();
  const taken = first.port;
  const second = await withServer({ port: taken });
  assert.ok(second.port > taken, `期望顺延，实际 ${second.port}`);
  assert.equal(second.rc.getStatus().status, STATUS.RUNNING);
  await second.rc.stop();
  await first.rc.stop();
});

test('手机页直出 HTML，/r/health 只回服务名', async () => {
  const { rc, port } = await withServer();
  const html = await fetch(`http://127.0.0.1:${port}/r`).then((r) => r.text());
  assert.match(html, /移动端远程控制/);
  assert.match(html, /khy_bootstrap_request/);
  const health = await fetch(`http://127.0.0.1:${port}/r/health`).then((r) => r.json());
  assert.deepEqual(health, { ok: true, service: 'khy-web-remote' });
  await rc.stop();
});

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

function httpsGetJson(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      { host: '127.0.0.1', port, path: pathname, rejectUnauthorized: false, timeout: 5000 },
      (res) => {
        let raw = '';
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(raw) });
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('https timeout')));
  });
}

test('opts.tls：HTTPS 与 HTTP 并存，pairUrl 优先 https，/r/health 与 WS 均可走 TLS', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-wr-tls-'));
  certFixture.writeFixture(tmp);
  const tlsPort = await freePort();
  const { rc, pending, port } = await withServer({
    rc: {
      tls: {
        p12Path: path.join(tmp, 'device-link.p12'),
        passphrase: certFixture.PASSPHRASE,
        fingerprint: certFixture.FINGERPRINT,
        tlsPort,
      },
    },
  });
  try {
    const s = rc.getStatus();
    assert.equal(s.tls.enabled, true, 'TLS 应启用');
    assert.equal(s.tls.port, tlsPort);
    assert.equal(s.tlsError, null);
    assert.equal(s.tls.fingerprint, certFixture.FINGERPRINT);
    assert.match(s.url, new RegExp(`^https://127\\.0\\.0\\.1:${tlsPort}/r#p=[A-Z0-9]{8}$`));

    // HTTP 9413 路径仍可用（浏览器兜底），HTTPS 同端口对外提供同样的 `/r` 与健康检查。
    const httpHealth = await fetch(`http://127.0.0.1:${port}/r/health`).then((r) => r.json());
    assert.deepEqual(httpHealth, { ok: true, service: 'khy-web-remote' });
    const tlsHealth = await httpsGetJson(tlsPort, '/r/health');
    assert.equal(tlsHealth.status, 200);
    assert.deepEqual(tlsHealth.body, { ok: true, service: 'khy-web-remote' });

    const ws = new WebSocket(`wss://127.0.0.1:${tlsPort}/r/ws`, { rejectUnauthorized: false });
    const got = [];
    ws.on('message', (raw) => got.push(JSON.parse(String(raw))));
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    ws.send(JSON.stringify({
      khy_type: INBOUND.BOOTSTRAP,
      pairCode: rc.getStatus().pairCode,
      deviceInfo: { name: 'TLS-Phone' },
    }));
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.ok(got.some((m) => m.type === OUTBOUND.PAIR_PENDING), 'HTTPS 上的 WS 应与 HTTP 共享同一连接状态机');
    assert.equal(pending.length, 1);
    await rc.approvePairing(pending[0].pairingId, 'operator');
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.ok(got.some((m) => m.type === OUTBOUND.BOOTSTRAP && m.ok === true && m.result.token), '同意后经 TLS 下发 token');
    ws.close();
  } finally {
    await rc.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('opts.tls 材料坏口令：禁用 TLS 并保留 HTTP，status 说明原因', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-wr-tls-bad-'));
  certFixture.writeFixture(tmp);
  const tlsPort = await freePort();
  const { rc, port } = await withServer({
    rc: {
      tls: {
        p12Path: path.join(tmp, 'device-link.p12'),
        passphrase: 'wrong-passphrase',
        fingerprint: certFixture.FINGERPRINT,
        tlsPort,
      },
    },
  });
  try {
    const s = rc.getStatus();
    assert.equal(s.tls.enabled, false);
    assert.equal(s.tls.port, 0);
    assert.ok(s.tlsError && /HTTPS|证书|口令/i.test(s.tlsError), `应说明 TLS 失败原因，实际 ${s.tlsError}`);
    assert.match(s.detail, /HTTPS 未启用/);
    assert.match(s.url, /^http:\/\/127\.0\.0\.1:\d+\/r#p=/);
    const health = await fetch(`http://127.0.0.1:${port}/r/health`).then((r) => r.json());
    assert.deepEqual(health, { ok: true, service: 'khy-web-remote' });
  } finally {
    await rc.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('opts.tls：tlsPort 被占用时禁用 TLS 并报原因，HTTP 照常运行', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-wr-tls-busy-'));
  certFixture.writeFixture(tmp);
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const busyPort = blocker.address().port;
  const { rc, port } = await withServer({
    rc: {
      tls: {
        p12Path: path.join(tmp, 'device-link.p12'),
        passphrase: certFixture.PASSPHRASE,
        fingerprint: certFixture.FINGERPRINT,
        tlsPort: busyPort,
      },
    },
  });
  try {
    const s = rc.getStatus();
    assert.equal(s.tls.enabled, false);
    assert.match(String(s.tlsError), /被占用|EADDRINUSE/);
    assert.match(s.url, /^http:\/\//);
    const health = await fetch(`http://127.0.0.1:${port}/r/health`).then((r) => r.json());
    assert.equal(health.ok, true);
  } finally {
    await rc.stop();
    await new Promise((resolve) => blocker.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function runPageScript(overrides = {}) {
  const html = renderMobilePage({ heartbeatIntervalMs: 1000 });
  const match = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(match, '页面应包含脚本');
  const node = (tag) => ({
    tagName: tag,
    className: '',
    textContent: '',
    style: {},
    scrollTop: 0,
    scrollHeight: 120,
    value: '',
    disabled: false,
    placeholder: '',
    children: [],
    firstChild: null,
    appendChild(child) {
      this.children.push(child);
      this.firstChild = this.children[0] || null;
      return child;
    },
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      this.firstChild = this.children[0] || null;
    },
    remove() {},
  });
  const elements = {
    view: node('div'),
    bar: Object.assign(node('footer'), { classList: { remove() {}, add() {} } }),
    box: Object.assign(node('input'), { value: '', disabled: false }),
    status: node('span'),
    send: Object.assign(node('button'), { onclick: null, disabled: false }),
    termTab: Object.assign(node('button'), { onclick: null }),
    terminal: node('section'),
    termSession: Object.assign(node('select'), { onchange: null }),
    termState: node('span'),
    termRefresh: Object.assign(node('button'), { onclick: null }),
    termOutput: node('pre'),
    termHint: node('div'),
    termErr: node('div'),
    termInput: Object.assign(node('input'), { onkeydown: null }),
    termSend: Object.assign(node('button'), { onclick: null }),
    termInterrupt: Object.assign(node('button'), { onclick: null }),
  };
  elements.status.textContent = '';
  elements.view.firstChild = null;
  const sent = [];
  const sockets = [];
  const timeouts = [];
  const storage = new Map();
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      sockets.push(this);
    }
    send(raw) { this.sent.push(JSON.parse(raw)); }
    close() { this.readyState = 3; if (typeof this.onclose === 'function') this.onclose(); }
  }
  const sandbox = {
    console,
    JSON,
    Date,
    Math,
    String,
    Object,
    Boolean,
    RegExp,
    document: {
      getElementById(id) { return elements[id] || node('div'); },
      createElement(tag) { return node(tag); },
    },
    navigator: { userAgent: 'khy-f03-test Android' },
    location: {
      protocol: 'https:',
      host: '192.168.1.9:9417',
      origin: 'https://192.168.1.9:9417',
      pathname: '/r',
      hash: '#p=ABCD1234',
    },
    matchMedia: () => ({ matches: false }),
    sessionStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: (fn, ms) => { timeouts.push({ fn, ms }); return timeouts.length; },
    clearTimeout: () => {},
    WebSocket: FakeWebSocket,
    ...overrides,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(match[1], sandbox, { filename: 'mobilePage.js' });
  return { sandbox, elements, sent, sockets, timeouts, storage };
}

test('mobilePage：无桥（浏览器）不抛异常，bootstrap 用 #p= 配对码', () => {
  const { sockets } = runPageScript();
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].url, 'wss://192.168.1.9:9417/r/ws');
  sockets[0].readyState = 1;
  sockets[0].onopen();
  assert.equal(sockets[0].sent[0].khy_type, 'khy_bootstrap_request');
  assert.equal(sockets[0].sent[0].pairCode, 'ABCD1234');
  assert.equal(sockets[0].sent[0].token, undefined);
  // 无桥时 bootstrap 下发 token / 错误清 token 的桥调用路径都必须无异常。
  assert.doesNotThrow(() => {
    sockets[0].onmessage({
      data: JSON.stringify({ type: 'khy_bootstrap_response', ok: true, result: { role: 'viewer', token: 'browser-token' } }),
    });
  });
  assert.doesNotThrow(() => {
    sockets[0].onmessage({ data: JSON.stringify({ type: 'khy_error', code: 'SESSION_EXPIRED', message: '已过期' }) });
  });
});

test('mobilePage：桥方法缺失/抛错判空不崩，继续用配对码', () => {
  const calls = [];
  const brokenBridge = {
    getStoredToken() { calls.push('getStoredToken'); throw new Error('bridge down'); },
  };
  const { sockets } = runPageScript({ KhyRemote: brokenBridge });
  assert.deepEqual(calls, ['getStoredToken']);
  sockets[0].readyState = 1;
  sockets[0].onopen();
  assert.equal(sockets[0].sent[0].pairCode, 'ABCD1234');
  assert.equal(sockets[0].sent[0].token, undefined);
});

test('mobilePage：优先 stored token；成功 storeToken；SESSION_EXPIRED 清 token 并 reportState 要求重扫', () => {
  const calls = [];
  const states = [];
  const bridge = {
    getStoredToken() { calls.push('getStoredToken'); return 'stored-token-1'; },
    storeToken(t) { calls.push(['storeToken', t]); },
    clearToken() { calls.push('clearToken'); },
    reportState(json) { states.push(JSON.parse(json)); },
  };
  const { sockets, timeouts } = runPageScript({ KhyRemote: bridge });
  assert.ok(calls.some((c) => c === 'getStoredToken'));
  assert.equal(sockets.length, 1);
  sockets[0].readyState = 1;
  sockets[0].onopen();
  const bootReq = sockets[0].sent[0];
  assert.equal(bootReq.token, 'stored-token-1', '有 stored token 时优先于 #p=');
  assert.equal(bootReq.pairCode, undefined);

  // 配对成功：下发的 token 写入桥存储，并上送 active 状态（不含 token/pairCode）。
  sockets[0].onmessage({
    data: JSON.stringify({ type: 'khy_bootstrap_response', ok: true, result: { role: 'operator', token: 'fresh-token-2' } }),
  });
  const storeCall = calls.find((c) => Array.isArray(c) && c[0] === 'storeToken');
  assert.ok(storeCall, 'bootstrap 下发的 token 应经桥 storeToken 保存');
  const saved = JSON.parse(storeCall[1]);
  assert.equal(saved.token, 'fresh-token-2');
  assert.equal(saved.role, 'operator', 'storeToken 必须带 role，避免把 operator 降级成 viewer');
  assert.ok(typeof saved.savedAtMs === 'number');
  const activeState = states.find((s) => s.state === 'active');
  assert.ok(activeState);
  assert.equal(activeState.role, 'operator');
  assert.equal(activeState.tokenPresent, true);
  assert.ok(!JSON.stringify(activeState).includes('fresh-token-2'), 'reportState 不得带 token');
  assert.ok(!JSON.stringify(activeState).includes('ABCD1234'), 'reportState 不得带配对码');

  // token 失效：清存储 + 明确过期状态 + 提示重扫（不再自动拿旧码死循环）。
  const beforeTimeouts = timeouts.length;
  sockets[0].onmessage({
    data: JSON.stringify({
      type: 'khy_error',
      code: 'SESSION_EXPIRED',
      message: '配对会话已失效（SESSION_EXPIRED）：桌面端重启或刷新二维码后旧 token 作废。请回到桌面端重新生成二维码后扫码。',
    }),
  });
  assert.ok(calls.includes('clearToken'), 'SESSION_EXPIRED 必须清桥存储 token');
  const expiredState = states.find((s) => s.state === 'expired');
  assert.ok(expiredState, '应上送 expired 状态');
  assert.equal(expiredState.code, 'SESSION_EXPIRED');
  assert.equal(expiredState.needsRescan, true);
  assert.equal(timeouts.length, beforeTimeouts, '凭据失效后不得继续自动重连');
});

test('mobilePage：SESSION_NOT_FOUND / UNAUTHORIZED 也清 token 并上送可操作状态', () => {
  for (const [code, expectedState] of [['SESSION_NOT_FOUND', 'expired'], ['UNAUTHORIZED', 'unauthorized']]) {
    const calls = [];
    const states = [];
    const bridge = {
      getStoredToken() { return 't'; },
      storeToken() {},
      clearToken() { calls.push('clearToken'); },
      reportState(json) { states.push(JSON.parse(json)); },
    };
    const { sockets } = runPageScript({ KhyRemote: bridge });
    sockets[0].onmessage({ data: JSON.stringify({ type: 'khy_error', code, message: `测试错误 ${code}` }) });
    assert.ok(calls.includes('clearToken'), `${code} 应 clearToken`);
    const st = states.find((s) => s.state === expectedState);
    assert.ok(st, `${code} 应上送 ${expectedState}`);
    assert.equal(st.needsRescan, true);
  }
});

test('mobilePage：viewer 角色降级原因可见，不因错误码文案缺失而崩', () => {
  const states = [];
  const bridge = {
    getStoredToken() { return 'viewer-token'; },
    storeToken() {},
    clearToken() {},
    reportState(json) { states.push(JSON.parse(json)); },
  };
  const { sockets, elements } = runPageScript({ KhyRemote: bridge });
  sockets[0].readyState = 1;
  sockets[0].onopen();
  sockets[0].onmessage({
    data: JSON.stringify({ type: 'khy_bootstrap_response', ok: true, result: { role: 'viewer', token: 'viewer-token' } }),
  });
  assert.equal(elements.box.disabled, true);
  assert.match(elements.box.placeholder, /viewer/);
  sockets[0].onmessage({
    data: JSON.stringify({
      type: 'khy_error',
      code: 'FORBIDDEN',
      message: '权限不足（FORBIDDEN）：当前是 viewer 角色，不支持 khy_session_send_request。需要发消息请在桌面端设备列表把角色改为 operator 后重试。',
    }),
  });
  assert.ok(elements.view.children.some((c) => /FORBIDDEN/.test(c.textContent)));
  const active = states.filter((s) => s.state === 'active').pop();
  assert.equal(active.code, 'FORBIDDEN');
  assert.equal(active.role, 'viewer');
});

test('mobilePage：终端面板按角色+写入授权启用，渲染 state/output 且未知状态显式提示', () => {
  const states = [];
  const bridge = {
    getStoredToken() { return 'tok-op'; },
    storeToken() {},
    clearToken() {},
    reportState(json) { states.push(JSON.parse(json)); },
  };
  const { sockets, elements } = runPageScript({ KhyRemote: bridge });
  sockets[0].readyState = 1;
  sockets[0].onopen();
  sockets[0].onmessage({
    data: JSON.stringify({
      type: 'khy_bootstrap_response',
      ok: true,
      result: {
        role: 'operator',
        token: 'tok-op',
        allowWrite: false,
        terminal: { available: true, writeGranted: false, maxInputChars: 4096 },
      },
    }),
  });
  sockets[0].onmessage({
    data: JSON.stringify({
      type: 'khy_task_list_response',
      result: [{ sessionId: 'sess_1', title: '任务一' }],
    }),
  });
  assert.ok(states.some((s) => s.state === 'active' && s.terminalAvailable === true), '桥上报终端可用');

  // 打开终端页签 → 自动订阅当前/首个会话，事件走既有 WS 协议。
  elements.termTab.onclick();
  const sub = sockets[0].sent.find((m) => m.khy_type === 'khy_terminal_subscribe_request');
  assert.ok(sub, '应发送 khy_terminal_subscribe_request');
  assert.equal(sub.sessionId, 'sess_1');
  assert.equal(elements.termTab.textContent, '返回任务');

  // 已订阅但未授权：输入/中断/发送全禁用，提示写明缺 allowWrite 及下一步。
  sockets[0].onmessage({
    data: JSON.stringify({
      type: 'khy_terminal_state',
      sessionId: 'sess_1',
      state: 'subscribed',
      writeGranted: false,
      mode: 'readonly',
    }),
  });
  assert.equal(elements.termInput.disabled, true);
  assert.equal(elements.termSend.disabled, true);
  assert.equal(elements.termInterrupt.disabled, true);
  assert.match(elements.termHint.textContent, /未授权|allowWrite/);
  assert.match(elements.termState.textContent, /已订阅.*只读/);

  // 只读输出照常渲染并自动滚动到底部。
  sockets[0].onmessage({
    data: JSON.stringify({ type: 'khy_terminal_output', sessionId: 'sess_1', seq: 1, text: 'hello terminal' }),
  });
  assert.match(elements.termOutput.textContent, /hello terminal/);
  assert.equal(elements.termOutput.scrollTop, elements.termOutput.scrollHeight);
  // 别的会话输出不串台。
  sockets[0].onmessage({
    data: JSON.stringify({ type: 'khy_terminal_output', sessionId: 'sess_other', seq: 1, text: 'OTHER' }),
  });
  assert.equal(elements.termOutput.textContent.includes('OTHER'), false);

  // 桌面端授权到达：operator + writeGranted → 输入/中断启用。
  sockets[0].onmessage({
    data: JSON.stringify({ type: 'khy_terminal_state', sessionId: null, state: 'grant', writeGranted: true }),
  });
  assert.equal(elements.termInput.disabled, false);
  assert.equal(elements.termSend.disabled, false);
  assert.equal(elements.termInterrupt.disabled, false);
  assert.ok(states.some((s) => s.terminalWriteGranted === true), '授权状态经桥上报');

  elements.termInput.value = 'ls -la';
  elements.termSend.onclick();
  const inputFrame = sockets[0].sent.find((m) => m.khy_type === 'khy_terminal_input_request');
  assert.ok(inputFrame, '应发送终端输入帧');
  assert.equal(inputFrame.sessionId, 'sess_1');
  assert.equal(inputFrame.text, 'ls -la');
  assert.equal(elements.termInput.value, '');
  elements.termInterrupt.onclick();
  assert.ok(sockets[0].sent.find((m) => m.khy_type === 'khy_terminal_interrupt_request'), '应发送终端中断帧');

  // 未识别状态必须明说，不静默假装可用。
  sockets[0].onmessage({
    data: JSON.stringify({ type: 'khy_terminal_state', sessionId: 'sess_1', state: 'mystery-state' }),
  });
  assert.match(elements.termErr.textContent, /终端状态未知|mystery-state/);
});

test('mobilePage：viewer 终端只读、老桌面端缺终端能力时入口给出可操作说明', () => {
  const states = [];
  const bridge = {
    getStoredToken() { return 'tok-viewer'; },
    storeToken() {},
    clearToken() {},
    reportState(json) { states.push(JSON.parse(json)); },
  };
  const { sockets, elements } = runPageScript({ KhyRemote: bridge });
  sockets[0].readyState = 1;
  sockets[0].onopen();
  // 老桌面端 bootstrap 不带 terminal：按不支持明说，不假装能写。
  sockets[0].onmessage({
    data: JSON.stringify({ type: 'khy_bootstrap_response', ok: true, result: { role: 'viewer', token: 'tok-viewer' } }),
  });
  assert.match(elements.termHint.textContent, /不支持|未提供终端流能力|UNSUPPORTED_ACTION|更新/);
  assert.equal(elements.termInput.disabled, true);

  // viewer + 桌面端下发 writeGranted=true 也不能写（角色闸门先于授权）。
  sockets[0].onmessage({
    data: JSON.stringify({
      type: 'khy_bootstrap_response',
      ok: true,
      result: {
        role: 'viewer',
        token: 'tok-viewer',
        terminal: { available: true, writeGranted: true },
      },
    }),
  });
  sockets[0].onmessage({
    data: JSON.stringify({ type: 'khy_task_list_response', result: [{ sessionId: 'sess_v', title: '只读任务' }] }),
  });
  elements.termTab.onclick();
  sockets[0].onmessage({
    data: JSON.stringify({ type: 'khy_terminal_state', sessionId: 'sess_v', state: 'subscribed', writeGranted: true }),
  });
  assert.equal(elements.termInput.disabled, true);
  assert.equal(elements.termSend.disabled, true);
  assert.match(elements.termHint.textContent, /viewer|只读/);
  elements.termInput.value = 'rm -rf /';
  elements.termSend.onclick();
  assert.equal(
    sockets[0].sent.some((m) => m.khy_type === 'khy_terminal_input_request'),
    false,
    'viewer 页面侧也拦住输入',
  );
  assert.match(elements.termErr.textContent, /viewer|只读/);
});
