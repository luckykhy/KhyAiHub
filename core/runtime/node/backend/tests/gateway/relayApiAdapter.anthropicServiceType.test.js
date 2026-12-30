'use strict';

/**
 * relayApiAdapter.anthropicServiceType.test.js — explicit `serviceType:
 * 'anthropic'` (ccSwitch anthopic-wire cards) must produce the Anthropic
 * Messages wire even when the base URL carries no /anthropic suffix.
 *
 * Drives the real adapter against a loopback server: asserts the actual URL,
 * auth header and body it would send upstream.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const relay = require('../../src/services/gateway/adapters/relayApiAdapter');

function startServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch {
        /* keep null */
      }
      requests.push({ url: req.url, headers: req.headers, body });
      handler(req, res);
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        requests,
        close: () =>
          new Promise((done) => {
            if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}

function okJson(res) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify({
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'pong' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 3, output_tokens: 2 },
    })
  );
}

test('serviceType=anthropic builds POST <base>/v1/messages with x-api-key', async () => {
  const srv = await startServer((_req, res) => okJson(res));
  try {
    const result = await relay.generate('hello', {
      model: 'claude-sonnet-5-5',
      apiEndpoint: `http://127.0.0.1:${srv.port}`,
      apiKey: 'sk-test',
      serviceType: 'anthropic',
      system: 'SYS',
      rawMessages: [{ role: 'user', content: 'hello' }],
      maxTokens: 16,
      temperature: 0.2,
    });
    assert.ok(result, 'adapter returned a result');
    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(srv.requests.length, 1);
    const req = srv.requests[0];
    assert.equal(req.url, '/v1/messages');
    assert.equal(req.headers['x-api-key'], 'sk-test');
    assert.equal(req.body.model, 'claude-sonnet-5-5');
    assert.equal(req.body.system, 'SYS');
    assert.equal(req.body.max_tokens, 16);
    assert.deepEqual(req.body.messages.map((m) => m.role), ['user']);
    assert.equal(result.content, 'pong');
  } finally {
    await srv.close();
  }
});

test('base URL already ending in /v1 does not duplicate the segment', async () => {
  const srv = await startServer((_req, res) => okJson(res));
  try {
    const result = await relay.generate('hello', {
      model: 'claude-x',
      apiEndpoint: `http://127.0.0.1:${srv.port}/v1`,
      apiKey: 'sk-test',
      serviceType: 'anthropic',
      rawMessages: [{ role: 'user', content: 'hello' }],
      maxTokens: 8,
    });
    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(srv.requests[0].url, '/v1/messages');
  } finally {
    await srv.close();
  }
});
