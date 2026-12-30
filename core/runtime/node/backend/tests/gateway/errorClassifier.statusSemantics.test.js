'use strict';

/**
 * errorClassifier.statusSemantics.test.js — 状态码语义优先于「瞬态=网络」的回归。
 *
 * 2026-12-15 实测：VectorTide 返回 HTTP 429 + `VectorTide_week_limit_exceeded`，
 * classifyAdapterError 先命中 TRANSIENT_STATUS_CODES（含 429）→ 归成 'network'，
 * 用户看到「网络连接失败，请检查网络与代理（/proxy）」，而上游其实是配额墙。
 * 同一路径也把 5xx 归成网络错误。
 *
 * 锁定契约：429 一律 rate_limit；5xx 一律 server_error；真正的传输错误（无 HTTP
 * 状态、消息含 fetch failed/ECONNRESET 等）仍是 network。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  classifyAdapterError,
} = require('../../src/services/gateway/adapters/_errorClassifiers');

test('HTTP 429 → rate_limit（即使消息像网络错误）', () => {
  assert.equal(classifyAdapterError({ message: 'fetch failed' }, { statusCode: 429 }), 'rate_limit');
  assert.equal(
    classifyAdapterError(
      { message: 'VectorTide_week_limit_exceeded: 本周的套餐请求额度已用完' },
      { statusCode: 429 }
    ),
    'rate_limit'
  );
});

test('HTTP 5xx → server_error（而不是 network）', () => {
  for (const status of [500, 502, 503, 504]) {
    assert.equal(
      classifyAdapterError({ message: `upstream failed ${status}` }, { statusCode: status }),
      'server_error',
      `status ${status}`
    );
  }
  assert.equal(
    classifyAdapterError({ message: 'socket hang up' }, { statusCode: 502 }),
    'server_error'
  );
});

test('无状态码的传输错误仍然是 network', () => {
  assert.equal(classifyAdapterError({ message: 'fetch failed' }, { statusCode: 0 }), 'network');
  assert.equal(
    classifyAdapterError({ message: 'read ECONNRESET' }, { statusCode: 0 }),
    'network'
  );
});

test('既有分类不回归：401/404/400', () => {
  assert.equal(classifyAdapterError({ message: 'unauthorized' }, { statusCode: 401 }), 'auth');
  assert.equal(classifyAdapterError({ message: 'not here' }, { statusCode: 404 }), 'unavailable');
  assert.equal(
    classifyAdapterError({ message: 'invalid request payload' }, { statusCode: 400 }),
    'bad_request'
  );
});
