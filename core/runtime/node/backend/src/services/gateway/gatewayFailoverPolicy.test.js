'use strict';

// gatewayFailoverPolicy + backend availability — retryable failover contract.
const test = require('node:test');
const assert = require('node:assert/strict');
const { planRetryableFailover, MAX_FAILOVER, buildFailoverNotice } = require('./gatewayFailoverPolicy');
const { summarizeBackendAvailability } = require('./gatewayBackendAvailability');
const { CODES } = require('./taskErrorClassifier');

const ADAPTERS = [
  { key: 'commandcode', enabled: true, available: true },
  { key: 'api', enabled: true, available: true },
  { key: 'claude', enabled: true, available: true },
];

function plan(overrides = {}) {
  return planRetryableFailover({
    errorType: 'cancelled',
    statusCode: 0,
    message: 'cli tool aborted: adapter commandcode first-byte timeout (30000ms)',
    abortInfo: { aborted: true, reason: 'adapter commandcode first-byte timeout (30000ms)' },
    externalAborted: false,
    entryKey: 'commandcode',
    failoverCount: 0,
    orderedAdapters: ADAPTERS,
    adapterIdx: 0,
    triedKeys: new Set(['commandcode']),
    elapsedMs: 30000,
    nextModel: 'deepseek/deepseek-v4.1-flash',
    ...overrides,
  });
}

test('client timeout from commandcode enters failover with system card notice', () => {
  const p = plan();
  assert.equal(p.classification.code, CODES.CLIENT_TIMEOUT);
  assert.equal(p.gatewayErrorType, 'timeout');
  assert.equal(p.allowFailover, true);
  assert.equal(p.dropStrict, true);
  assert.equal(p.nextEntry.key, 'api');
  assert.match(p.notice, /^⚠ commandcode 超时 30s → 切换到 api\//);
});

test('user cancellation ends immediately with no failover', () => {
  const p = plan({
    errorType: 'cancelled',
    message: 'Interrupted by user',
    abortInfo: { aborted: true, reason: 'Interrupted by user' },
    externalAborted: true,
  });
  assert.equal(p.classification.code, CODES.USER_CANCELLED);
  assert.equal(p.userCancelled, true);
  assert.equal(p.allowFailover, false);
  assert.equal(p.notice, '');
});

test('http_5xx is retryable; http_4xx is not', () => {
  const p500 = plan({ errorType: 'server_error', message: 'HTTP 500', statusCode: 500, abortInfo: null });
  assert.equal(p500.classification.code, CODES.HTTP_5XX);
  assert.equal(p500.allowFailover, true);
  const p400 = plan({ errorType: 'bad_request', message: 'HTTP 400', statusCode: 400, abortInfo: null });
  assert.equal(p400.classification.code, CODES.HTTP_4XX);
  assert.equal(p400.allowFailover, false);
});

test('failover stops at MAX_FAILOVER=2', () => {
  const p2 = plan({ failoverCount: MAX_FAILOVER });
  assert.equal(p2.allowFailover, false);
  assert.equal(p2.stopForLimit, true);
  assert.equal(p2.notice, '');
});

test('network/rate_limit/semantic are retryable', () => {
  assert.equal(plan({ errorType: 'network', message: 'socket hang up', abortInfo: null }).allowFailover, true);
  assert.equal(plan({ errorType: 'rate_limit', message: '429', statusCode: 429, abortInfo: null }).allowFailover, true);
  assert.equal(plan({ errorType: 'semantic_failure', message: 'empty response', abortInfo: null }).allowFailover, true);
});

test('no next adapter -> no failover notice (caller shows availability block)', () => {
  const p = plan({ orderedAdapters: [ADAPTERS[0]], triedKeys: new Set(['commandcode']) });
  assert.equal(p.allowFailover, false);
  assert.equal(p.nextEntry, null);
  assert.equal(p.notice, '');
});

test('availability summarizes usable / disabled / circuit-open', () => {
  const s = summarizeBackendAvailability({
    adapters: [
      { key: 'commandcode', enabled: true, available: true },
      { key: 'api', enabled: false, available: true },
      { key: 'claude', enabled: true, available: false },
      { key: 'codex', enabled: true, available: true },
    ],
    getRecentFastFail: (k) => (k === 'codex' ? { circuitOpen: true } : null),
  });
  assert.equal(s.usableCount, 1);
  assert.deepEqual(s.usableNames, ['commandcode']);
  assert.equal(s.disabledCount, 2);
  assert.equal(s.circuitOpenCount, 1);
  assert.equal(s.line, '可用后端：仅 1 个（commandcode）；未启用 2 个；熔断中 1 个');
});

test('failover notice builder uses classification label + elapsed', () => {
  assert.equal(
    buildFailoverNotice({ code: 'network', elapsedMs: 1200, fromAdapter: 'a', nextAdapter: 'b' }),
    '⚠ a 网络异常 1.2s → 切换到 b'
  );
});
