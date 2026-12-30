'use strict';

/**
 * proxyRuntimeStatus — discovery contract for external agents.
 *
 * Pins the `endpoint` field consumed by ccSwitch/proxyAccess.resolveProxyAccess():
 * an origin without a trailing slash and without a `/v1` suffix.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const {
  buildRuntimeStatus,
  buildRuntimePayload,
  resolveRuntimeEndpoint,
} = require('../../src/services/gateway/proxyRuntimeStatus');

describe('proxyRuntimeStatus endpoint', () => {
  test('http-only exposes the http origin without trailing slash', () => {
    const runtime = buildRuntimeStatus(
      { host: '127.0.0.1', http: { enabled: true, port: 9100 } },
      ''
    );
    assert.equal(runtime.mode, 'http-only');
    assert.equal(resolveRuntimeEndpoint(runtime), 'http://127.0.0.1:9100');
  });

  test('dual prefers http so local CLI clients avoid self-signed TLS', () => {
    const runtime = buildRuntimeStatus(
      {
        host: '127.0.0.1',
        http: { enabled: true, port: 9100 },
        https: { enabled: true, port: 9101 },
      },
      ''
    );
    assert.equal(runtime.mode, 'dual');
    assert.equal(resolveRuntimeEndpoint(runtime), 'http://127.0.0.1:9100');
  });

  test('https-only falls back to the https origin', () => {
    const runtime = buildRuntimeStatus(
      { host: '127.0.0.1', https: { enabled: true, port: 9101 } },
      ''
    );
    assert.equal(runtime.mode, 'https-only');
    assert.equal(resolveRuntimeEndpoint(runtime), 'https://127.0.0.1:9101');
  });

  test('no listener yields an empty endpoint', () => {
    const runtime = buildRuntimeStatus({ host: '127.0.0.1' }, '');
    assert.equal(resolveRuntimeEndpoint(runtime), '');
  });
});

describe('proxyRuntimeStatus payload', () => {
  test('keeps legacy fields and adds endpoint', () => {
    const runtime = buildRuntimeStatus(
      { host: '127.0.0.1', http: { enabled: true, port: 9100 } },
      'khy-abc'
    );
    const payload = buildRuntimePayload(runtime, 1700000000000);
    assert.equal(payload.host, '127.0.0.1');
    assert.equal(payload.port, 9100);
    assert.equal(payload.httpPort, 9100);
    assert.equal(payload.httpsPort, null);
    assert.equal(payload.httpsEnabled, false);
    assert.equal(payload.httpsOnly, false);
    assert.equal(payload.mode, 'http-only');
    assert.equal(payload.endpoint, 'http://127.0.0.1:9100');
    assert.equal(payload.startedAt, 1700000000000);
    assert.ok(payload.updatedAt > 0);
  });

  test('https-only payload reports null httpPort', () => {
    const runtime = buildRuntimeStatus(
      {
        host: '127.0.0.1',
        https: { enabled: true, port: 9101 },
      },
      ''
    );
    const payload = buildRuntimePayload(runtime, 0);
    assert.equal(payload.httpPort, null);
    assert.equal(payload.httpsPort, 9101);
    assert.equal(payload.httpsOnly, true);
    assert.equal(payload.endpoint, 'https://127.0.0.1:9101');
  });
});
