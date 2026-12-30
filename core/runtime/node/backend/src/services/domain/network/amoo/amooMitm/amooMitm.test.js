'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { PassThrough } = require('node:stream');
const {
  resolveAmooMitmConfig,
  validateRelayRequest,
  isPublicAddress,
  createPublicLookup,
  createAmooMitmServer,
} = require('./index');
const { readBody } = require('./amooMitmServer');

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

test('public lookup rejects private, loopback and link-local answers', async () => {
  assert.equal(isPublicAddress('8.8.8.8'), true);
  assert.equal(isPublicAddress('127.0.0.1'), false);
  assert.equal(isPublicAddress('10.1.2.3'), false);
  assert.equal(isPublicAddress('169.254.2.3'), false);
  assert.equal(isPublicAddress('::1'), false);
  const lookup = createPublicLookup({
    lookup: (_host, _options, callback) => callback(null, [
      { address: '127.0.0.1', family: 4 },
      { address: '8.8.8.8', family: 4 },
    ]),
  });
  const selected = await new Promise((resolve, reject) => {
    lookup('api.stepos.com', {}, (error, address, family) => {
      if (error) reject(error); else resolve({ address, family });
    });
  });
  assert.deepEqual(selected, { address: '8.8.8.8', family: 4 });
  const blocked = createPublicLookup({
    lookup: (_host, _options, callback) => callback(null, [
      { address: '192.168.1.8', family: 4 },
    ]),
  });
  await assert.rejects(() => new Promise((resolve, reject) => {
    blocked('api.stepos.com', {}, (error) => error ? reject(error) : resolve());
  }), /non_public/);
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
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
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

test('request body limit rejects once and discards later chunks', async () => {
  const stream = new PassThrough();
  const result = readBody(stream, 4);
  stream.write('1234');
  stream.write('5678');
  stream.end('90');
  await assert.rejects(result, /request_too_large/);
});

test('PC relay streams SSE without buffering or inventing Content-Length', async () => {
  const stream = new PassThrough();
  const server = createAmooMitmServer({
    token: TOKEN,
    forward: async () => {
      setImmediate(() => {
        stream.write('data: first\n\n');
        setTimeout(() => stream.end('data: second\n\n'), 10);
      });
      return {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        contentLength: -1,
        stream,
      };
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const response = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: server.address().port,
        method: 'POST',
        path: '/v1/chat',
        headers: headers(),
      }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      });
      req.on('error', reject);
      req.end('{}');
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers['content-length'], undefined);
    assert.equal(response.body, 'data: first\n\ndata: second\n\n');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
