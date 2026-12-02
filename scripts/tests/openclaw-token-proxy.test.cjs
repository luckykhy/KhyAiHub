'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { createProxyServer } = require('../openclaw-token-proxy.cjs');

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function get(port, pathname, authorization) {
  return new Promise((resolve, reject) => {
    const req = http.get({
      hostname: '127.0.0.1',
      port,
      path: pathname,
      headers: authorization ? { authorization } : {},
    }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
  });
}

test('8899 proxy injects token and forwards /v1/models', async () => {
  let seenAuth = '';
  let seenPath = '';
  const upstream = http.createServer((req, res) => {
    seenAuth = req.headers.authorization || '';
    seenPath = req.url;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [] }));
  });
  const upstreamPort = await listen(upstream);
  const proxy = createProxyServer({ token: 'sk-real-token', upstream: `http://127.0.0.1:${upstreamPort}` });
  const proxyPort = await listen(proxy);
  try {
    const res = await get(proxyPort, '/v1/models');
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).object, 'list');
    assert.equal(seenAuth, 'Bearer sk-real-token');
    assert.equal(seenPath, '/v1/models');
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('proxy rejects non-v1 paths without touching upstream', async () => {
  let calls = 0;
  const upstream = http.createServer((req, res) => { calls += 1; res.end('{}'); });
  const upstreamPort = await listen(upstream);
  const proxy = createProxyServer({ token: 'sk-real-token', upstream: `http://127.0.0.1:${upstreamPort}` });
  const proxyPort = await listen(proxy);
  try {
    const res = await get(proxyPort, '/health');
    assert.equal(res.status, 404);
    assert.equal(calls, 0);
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('proxy rejects a wrong presented token instead of silently replacing it', async () => {
  let calls = 0;
  const upstream = http.createServer((req, res) => { calls += 1; res.end('{}'); });
  const upstreamPort = await listen(upstream);
  const proxy = createProxyServer({ token: 'sk-real-token', upstream: `http://127.0.0.1:${upstreamPort}` });
  const proxyPort = await listen(proxy);
  try {
    const res = await get(proxyPort, '/v1/models', 'Bearer sk-wrong');
    assert.equal(res.status, 401);
    assert.equal(calls, 0);
  } finally {
    await close(proxy);
    await close(upstream);
  }
});

test('proxy refuses to start without a token', () => {
  assert.throws(() => createProxyServer({ env: {}, token: '', upstream: 'http://127.0.0.1:1' }), /token 未配置/);
});
