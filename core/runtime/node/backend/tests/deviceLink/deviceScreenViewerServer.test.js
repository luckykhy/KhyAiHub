'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { WebSocket } = require('ws');
const { createDeviceScreenViewerServer } = require('../../src/services/crossPlatform/ws/deviceScreenViewerServer');

function httpGet(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname, timeout: 3000 }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
  });
}

function fakeScreen() {
  const calls = [];
  let subscriber = null;
  return {
    calls,
    subscribe(fn) { subscriber = fn; return () => { subscriber = null; }; },
    push(event) { if (subscriber) subscriber(event); },
    startSession(input) {
      calls.push(['startSession', input]);
      return { ok: true, statusCode: 200, session: { sessionId: 'sess-1', state: 'starting', format: input.format || 'mjpeg', width: 720, height: 1280, fps: input.fps || 10 } };
    },
    stopSession(input) { calls.push(['stopSession', input]); return { ok: true }; },
    removeViewer(input) { calls.push(['removeViewer', input]); return { ok: true }; },
    addViewer(input) { calls.push(['addViewer', input]); return { ok: true }; },
    getSummary: () => ({ count: 1 }),
  };
}

function fakeControl() {
  const calls = [];
  return {
    calls,
    startControl(input) { calls.push(['startControl', input]); return { ok: true, session: { sessionId: 'ctl-1', state: 'requested' } }; },
    stopControl(input) { calls.push(['stopControl', input]); return { ok: true }; },
    submitInput(input) { calls.push(['submitInput', input]); return { ok: true, seq: 5 }; },
    getSummary: () => ({ count: 1 }),
  };
}

function waitForMessage(ws, predicate, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.off('message', onMsg); reject(new Error('timeout waiting for message')); }, timeoutMs);
    function onMsg(data, isBinary) {
      let parsed;
      try { parsed = isBinary ? data : JSON.parse(String(data)); } catch { return; }
      if (!predicate(parsed, isBinary)) return;
      clearTimeout(timer);
      ws.off('message', onMsg);
      resolve({ data, isBinary });
    }
    ws.on('message', onMsg);
  });
}

test('viewer serves page, devices API, and rejects cross-origin websocket', async () => {
  const screen = fakeScreen();
  const control = fakeControl();
  const srv = createDeviceScreenViewerServer({
    port: 0,
    screenService: screen,
    controlService: control,
    getDevices: () => [{ deviceId: 'dev-1', name: 'test' }],
  });
  const ready = await srv.ready;
  assert.equal(ready.ok, true);
  const base = `http://127.0.0.1:${ready.port}`;
  const page = await httpGet(ready.port, '/');
  assert.equal(page.status, 200);
  const html = page.body;
  assert.ok(html.includes('手机屏幕镜像'));
  assert.ok(html.includes('申请控制权限'));
  const api = JSON.parse((await httpGet(ready.port, '/api/devices')).body);
  assert.equal(api.ok, true);
  assert.equal(api.devices[0].deviceId, 'dev-1');

  const badWs = new WebSocket(`ws://127.0.0.1:${ready.port}/ws`, { headers: { Origin: 'http://evil.example' } });
  const badOutcome = await new Promise((resolve) => {
    const timer = setTimeout(() => { try { badWs.terminate(); } catch { /* noop */ } resolve('timeout'); }, 1500);
    const done = (v) => { clearTimeout(timer); resolve(v); };
    badWs.on('error', () => done('error'));
    badWs.on('unexpected-response', (_req, res) => done(res && res.statusCode));
    badWs.on('open', () => { try { badWs.terminate(); } catch { /* noop */ } done('open'); });
    badWs.on('close', () => done('closed'));
  });
  assert.notEqual(badOutcome, 'open', 'cross-origin upgrade must not succeed');
  srv.close();
});

test('viewer websocket: view start, binary frame relay, operator control, input ack, close cleanup', async () => {
  const screen = fakeScreen();
  const control = fakeControl();
  const srv = createDeviceScreenViewerServer({
    port: 0,
    screenService: screen,
    controlService: control,
    getDevices: () => [{ deviceId: 'dev-2' }],
  });
  const ready = await srv.ready;
  assert.equal(ready.ok, true);
  const ws = new WebSocket(`ws://127.0.0.1:${ready.port}/ws`, { headers: { Origin: `http://127.0.0.1:${ready.port}` } });
  await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });

  ws.send(JSON.stringify({ type: 'view:start', deviceId: 'dev-2', format: 'mjpeg', fps: 8 }));
  const stateMsg = await waitForMessage(ws, (m, isBinary) => !isBinary && m.type === 'view:state');
  const stateObj = JSON.parse(String(stateMsg.data));
  assert.equal(stateObj.ok, true);
  assert.equal(stateObj.sessionId, 'sess-1');
  assert.equal(screen.calls[0][0], 'startSession');
  assert.equal(screen.calls[0][1].viewerId.startsWith('viewer-'), true);

  const binary = Buffer.from([0x4b, 0x48, 0x59, 0x42, 1, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 9, 0xff, 0xd8]);
  screen.push({ type: 'frame', sessionId: 'sess-1', binary, seq: 1 });
  const frame = await waitForMessage(ws, (_m, isBinary) => isBinary);
  assert.ok(Buffer.compare(Buffer.from(frame.data), binary) === 0);

  ws.send(JSON.stringify({ type: 'control:start' }));
  const ctlMsg = await waitForMessage(ws, (m, isBinary) => !isBinary && m.type === 'control:state');
  const ctlObj = JSON.parse(String(ctlMsg.data));
  assert.equal(ctlObj.ok, true);
  assert.equal(control.calls[0][0], 'startControl');
  assert.equal(control.calls[0][1].role, 'operator');

  ws.send(JSON.stringify({ type: 'input', kind: 'tap', x: 0.5, y: 0.5 }));
  const ackMsg = await waitForMessage(ws, (m, isBinary) => !isBinary && m.type === 'input:ack');
  assert.equal(JSON.parse(String(ackMsg.data)).ok, true);
  const inputCall = control.calls.find((c) => c[0] === 'submitInput');
  assert.ok(inputCall);
  assert.equal(inputCall[1].kind, 'tap');
  assert.equal(inputCall[1].role, 'operator');

  ws.terminate();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(screen.calls.some((c) => c[0] === 'removeViewer'));
  assert.ok(control.calls.some((c) => c[0] === 'stopControl'));
  srv.close();
  await new Promise((resolve) => setTimeout(resolve, 50));
});
