'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { EventEmitter } = require('events');
const WebSocket = require('ws');

const { TrafficStream, WS_PATH } = require('./traffic-stream');

function fakeLogger() {
  const logger = new EventEmitter();
  logger.query = () => [{ method: 'GET', path: '/seed' }];
  logger.getStats = () => ({ total: 1 });
  return logger;
}

function waitFor(pred, timeoutMs = 2000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (pred()) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error('timeout waiting for condition'));
      setTimeout(tick, 10);
    };
    tick();
  });
}

test('attachToUpgrade 接管 /ws/traffic：快照、实时广播、未知路径不升级', async () => {
  const logger = fakeLogger();
  const stream = new TrafficStream({ trafficLogger: logger });
  assert.strictEqual(stream.attachToUpgrade(), true);
  assert.strictEqual(stream.attachToUpgrade(), false, '重复挂载应被拒绝');

  const server = http.createServer((req, res) => {
    res.writeHead(404);
    res.end();
  });
  server.on('upgrade', (req, socket, head) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname === WS_PATH && stream.handleUpgrade(req, socket, head)) {
      return;
    }
    socket.destroy();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${WS_PATH}`);
    const messages = [];
    ws.on('message', (data) => messages.push(JSON.parse(String(data))));
    await new Promise((resolve, reject) => {
      ws.on('open', resolve);
      ws.on('error', reject);
    });

    await waitFor(() => messages.some((m) => m.type === 'snapshot'));
    const snapshot = messages.find((m) => m.type === 'snapshot');
    assert.deepStrictEqual(snapshot.payload.entries, [{ method: 'GET', path: '/seed' }]);
    assert.deepStrictEqual(snapshot.payload.stats, { total: 1 });

    logger.emit('traffic', { method: 'POST', path: '/live' });
    await waitFor(() => messages.some((m) => m.type === 'traffic'));
    assert.strictEqual(messages.find((m) => m.type === 'traffic').payload.path, '/live');

    const closed = new Promise((resolve) => ws.on('close', resolve));
    ws.close();
    await closed;

    const bad = new WebSocket(`ws://127.0.0.1:${port}/ws/other`);
    const outcome = await new Promise((resolve) => {
      bad.on('error', () => resolve('error'));
      bad.on('open', () => {
        bad.close();
        resolve('open');
      });
    });
    assert.strictEqual(outcome, 'error', '未知路径必须被宿主销毁，不能升级成功');
  } finally {
    stream.stop();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('enabled=false 时 attachToUpgrade 不建服务，handleUpgrade 返回 false', () => {
  const stream = new TrafficStream({ trafficLogger: fakeLogger(), enabled: false });
  assert.strictEqual(stream.attachToUpgrade(), false);
  assert.strictEqual(stream.handleUpgrade({}, {}, Buffer.alloc(0)), false);
});
