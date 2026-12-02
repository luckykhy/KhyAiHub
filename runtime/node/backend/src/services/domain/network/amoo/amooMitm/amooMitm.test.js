'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const {
  resolveAmooMitmConfig,
  validateRelayRequest,
  createAmooMitmServer,
} = require('./index');

const TOKEN = 'unit-test-relay-token';

function headers(overrides = {}) {
  return {
    authorization: `Bearer ${TOKEN}`,
    'x-khy-amoo-mitm': '1',
    'x-khy-amoo-host': 'api.stepos.com',
    'x-khy-amoo-port': '443',
    ...overrides,
  };
}

test('config defaults to loopback 8443 and never invents a token', () => {
  const config = resolveAmooMitmConfig({});
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 8443);
  assert.equal(config.token, '');
});

test('relay policy authenticates and rejects targets outside Amoo domains', () => {
  assert.equal(validateRelayRequest({ headers: headers(), token: TOKEN }).ok, true);
  assert.equal(validateRelayRequest({ headers: headers(), token: 'wrong' }).status, 401);
  assert.equal(validateRelayRequest({
    headers: headers({ 'x-khy-amoo-host': '127.0.0.1' }),
    token: TOKEN,
  }).status, 403);
  assert.equal(validateRelayRequest({
    headers: headers({ 'x-khy-amoo-host': 'stepos.com.evil.test' }),
    token: TOKEN,
  }).status, 403);
});

test('PC relay validates bearer, restores original auth and forwards only allowed hosts', async () => {
  const seen = [];
  const server = createAmooMitmServer({
    token: TOKEN,
    forward: async (request) => {
      seen.push(request);
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from('{"ok":true}'),
      };
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const call = (overrides = {}, path = '/v1/chat') => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path,
      headers: headers({
        'content-length': 2,
        'x-khy-amoo-original-authorization': 'Bearer origin-token',
        ...overrides,
      }),
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end('{}');
  });

  try {
    assert.equal((await call({ authorization: 'Bearer wrong' })).status, 401);
    assert.equal((await call({ 'x-khy-amoo-host': 'example.com' })).status, 403);
    const ok = await call();
    assert.equal(ok.status, 200);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].host, 'api.stepos.com');
    assert.equal(seen[0].path, '/v1/chat');
    assert.equal(seen[0].headers.authorization, 'Bearer origin-token');
    assert.equal(seen[0].headers['x-khy-amoo-mitm'], undefined);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
