'use strict';

/**
 * proxyAdoption.start.test.js — EACCES/EADDRINUSE 时收养已有健康代理的端到端回归。
 *
 * 不碰真实 9100：用临时 dataHome + 一个随机端口上假的 /health 服务，
 * 让 proxyServer.start({port}) 命中端口冲突，然后必须返回 adopted:true，
 * 而不是抛错或递增到下一个端口起重复实例。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-proxy-adopt-'));
process.env.KHY_DATA_HOME = TMP;
process.env.KHY_PROJECT_DATA_HOME = path.join(TMP, 'project');
process.env.KHY_CACHE_HOME = path.join(TMP, 'cache');

const proxy = require('../../src/services/gateway/proxyServer');

function listenHealth() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'ok',
            bootId: 'adopt-test',
            runtime: { pid: 999999, host: '127.0.0.1', port: server.address().port, endpoint: `http://127.0.0.1:${server.address().port}` },
          })
        );
        return;
      }
      res.writeHead(404);
      res.end('no');
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

test('端口上的服务拒绝本地 token → 明确报冲突，不递增端口起第二实例', async () => {
  const existing = http.createServer((req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Unauthorized — use Authorization: Bearer <khy-...>' } }));
  });
  await new Promise((resolve) => existing.listen(0, '127.0.0.1', resolve));
  const port = existing.address().port;
  try {
    await assert.rejects(
      () => proxy.start({ port }),
      /rejects this auth token|Refusing to start a duplicate/
    );
  } finally {
    await new Promise((r) => existing.close(r));
    await proxy.stop().catch(() => {});
  }
});

test('端口已被健康 Khy 代理占用 → start 收养，不抛错、不起第二实例', async () => {
  const existing = await listenHealth();
  const port = existing.address().port;
  let result;
  try {
    result = await proxy.start({ port });
  } finally {
    await new Promise((r) => existing.close(r));
    await proxy.stop().catch(() => {});
  }
  assert.equal(result.adopted, true, '应返回 adopted:true');
  assert.equal(result.port, port, '应留在原端口，不得递增到 port+1');
  assert.equal(proxy.isRunning(), false, '收养者不拥有该 server（stop 不会误杀原代理）');
});
