'use strict';

/**
 * loopbackPreflight.test.js — 本机桥接端点挂起预检（2026-12-10 报障「迟迟无响应」）。
 *
 * 实测根因：amoo-api（127.0.0.1:8899，adb forward → 手机侧服务）挂起时，
 * callOpenAI 单次 120s HTTP 超时 × 6 次重试预算 = 几分钟才结算失败。预检用
 * 短超时先探测，挂起/拒连立即抛带指引的错误。这里用真 HTTP 服务器钉住四类
 * 行为（不 mock 网络层）。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { preflightLoopbackEndpoint, isLoopbackHost } = require('./loopbackPreflight');

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

test('非回环端点不触发预检（直接放行）', async () => {
  assert.equal(await preflightLoopbackEndpoint('https://api.openai.com'), false);
  assert.equal(await preflightLoopbackEndpoint('https://opencode.ai/zen/v1'), false);
});

test('非法 URL / 门关时放行（逐字节回退今日行为）', async () => {
  assert.equal(await preflightLoopbackEndpoint('not a url'), false);
  assert.equal(
    await preflightLoopbackEndpoint('http://127.0.0.1:1', { KHY_LOOPBACK_PREFLIGHT: '0' }),
    false,
    '门关时即便端口不可达也不预检',
  );
});

test('isLoopbackHost 覆盖四种回环写法', () => {
  for (const h of ['127.0.0.1', 'localhost', '::1', '[::1]']) assert.ok(isLoopbackHost(h), h);
  assert.ok(!isLoopbackHost('192.168.2.56'));
  assert.ok(!isLoopbackHost(''));
});

test('应答中的回环服务（404 也算活）→ 放行', async () => {
  const server = http.createServer((req, res) => { res.statusCode = 404; res.end(); });
  const port = await listen(server);
  try {
    assert.equal(await preflightLoopbackEndpoint(`http://127.0.0.1:${port}`), false);
  } finally {
    server.close();
  }
});

test('挂起端点（接受连接永不回数据）→ 快速抛出带指引错误', async () => {
  const server = http.createServer(() => { /* 故意不 end：模拟手机侧挂起 */ });
  const port = await listen(server);
  try {
    const started = Date.now();
    await assert.rejects(
      () => preflightLoopbackEndpoint(`http://127.0.0.1:${port}`, { KHY_LOOPBACK_PREFLIGHT_TIMEOUT_MS: '400' }),
      /预检无响应.*换用其它通道/s,
    );
    assert.ok(Date.now() - started < 5000, `预检必须秒级失败，实测 ${Date.now() - started}ms`);
  } finally {
    server.close();
  }
});

test('拒连端口 → 快速抛出', async () => {
  await assert.rejects(
    () => preflightLoopbackEndpoint('http://127.0.0.1:1', { KHY_LOOPBACK_PREFLIGHT_TIMEOUT_MS: '400' }),
    /预检无响应/,
  );
});
