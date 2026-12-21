'use strict';

/**
 * proxyAdoption.test.js — 9100 端口冲突时的「收养已有代理」探测。
 *
 * 历史：Windows 在端口被另一进程独占时可能返回 EACCES（不是 EADDRINUSE），
 * 旧实现直接抛错，看门狗每 30s 重启一次，日志里 60 次 EACCES。
 * 修复：EACCES/EADDRINUSE 时先 GET /health；若已有健康 Khy 代理 → 收养，
 * 不再起重复实例。
 *
 * 本测试只覆盖只读探测 `_probeExistingProxy`（不需要真的占用 9100）。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');

const { _probeExistingProxy } = require('../../src/services/gateway/proxyServer');

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function close(server) {
  return new Promise((resolve) => {
    try {
      server.closeAllConnections?.();
    } catch {
      /* ignore */
    }
    server.close(() => resolve());
  });
}

test('健康 Khy 代理 /health 200 {status:ok} → 可收养', async () => {
  const server = await listen((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', bootId: 'b1', runtime: { port: server.address().port } }));
  });
  const port = server.address().port;
  const probe = await _probeExistingProxy('127.0.0.1', port);
  await close(server);
  assert.equal(probe.ok, true);
  assert.equal(probe.health.status, 'ok');
});

test('200 但不是 Khy health（status=starting）→ 不收养', async () => {
  const server = await listen((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'starting' }));
  });
  const port = server.address().port;
  const probe = await _probeExistingProxy('127.0.0.1', port);
  await close(server);
  assert.equal(probe.ok, false);
});

test('HTTP 503 → 不收养', async () => {
  const server = await listen((req, res) => {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok' }));
  });
  const port = server.address().port;
  const probe = await _probeExistingProxy('127.0.0.1', port);
  await close(server);
  assert.equal(probe.ok, false);
});

test('HTTP 401 → 标记 unauthorized（调用方不得换端口起重复实例）', async () => {
  const server = await listen((req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Unauthorized' } }));
  });
  const port = server.address().port;
  const probe = await _probeExistingProxy('127.0.0.1', port);
  await close(server);
  assert.equal(probe.ok, false);
  assert.equal(probe.unauthorized, true);
});

test('探针把本地 token 作为 Bearer 发给已有网关', async () => {
  const server = await listen((req, res) => {
    const ok = req.headers.authorization === 'Bearer khy-test-token';
    res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
    res.end(JSON.stringify(ok ? { status: 'ok' } : { error: { message: 'Unauthorized' } }));
  });
  const port = server.address().port;
  const probe = await _probeExistingProxy('127.0.0.1', port, 900, 'khy-test-token');
  await close(server);
  assert.equal(probe.ok, true);
});

test('非 JSON 响应 → 不收养', async () => {
  const server = await listen((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('hello');
  });
  const port = server.address().port;
  const probe = await _probeExistingProxy('127.0.0.1', port);
  await close(server);
  assert.equal(probe.ok, false);
});

test('端口无人监听 → 不收养', async () => {
  const server = await listen((req, res) => res.end('x'));
  const port = server.address().port;
  await close(server);
  const probe = await _probeExistingProxy('127.0.0.1', port);
  assert.equal(probe.ok, false);
});
