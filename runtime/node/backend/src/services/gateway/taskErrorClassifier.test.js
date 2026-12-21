'use strict';

// taskErrorClassifier — unified error taxonomy contract.
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  CODES,
  classifyError,
  classifyFailureResult,
  isRetryableCode,
  labelFor,
  suggestionFor,
} = require('./taskErrorClassifier');

test('user cancel: AbortError with user signal is user_cancelled and non-retryable', () => {
  const c = classifyError(
    { name: 'AbortError', message: 'Interrupted by user' },
    { userInitiated: true }
  );
  assert.equal(c.code, CODES.USER_CANCELLED);
  assert.equal(c.retryable, false);
  assert.equal(c.message, '已取消（用户中断）');
  assert.ok(c.raw.includes('Interrupted by user'));
  assert.equal(isRetryableCode(c.code), false);
});

test('timeout abort is client_timeout and retryable (never lumped into cancelled)', () => {
  const c = classifyError({
    name: 'AbortError',
    message: 'cli tool aborted: adapter commandcode first-byte timeout (30000ms)',
  });
  assert.equal(c.code, CODES.CLIENT_TIMEOUT);
  assert.equal(c.retryable, true);
  assert.match(labelFor(c.code), /超时/);
});

test('bare upstream cancel is retryable network, not user_cancelled', () => {
  const c = classifyError({ message: 'cancelled' });
  assert.equal(c.code, CODES.NETWORK);
  assert.equal(c.retryable, true);
  assert.equal(isRetryableCode(c.code), true);
});

test('HTTP / rate limit / semantic classes map per taxonomy', () => {
  assert.equal(classifyError({ statusCode: 429, message: 'too many requests' }).code, CODES.RATE_LIMIT);
  assert.equal(classifyError({ statusCode: 400, message: 'bad request' }).code, CODES.HTTP_4XX);
  assert.equal(classifyError({ statusCode: 401, message: 'unauthorized' }).retryable, false);
  assert.equal(classifyError({ statusCode: 500, message: 'server exploded' }).code, CODES.HTTP_5XX);
  assert.equal(classifyError({ statusCode: 503, message: 'unavailable' }).retryable, true);
  assert.equal(classifyError({ errorType: 'semantic_failure', message: 'empty response' }).code, CODES.SEMANTIC);
  assert.equal(classifyError({ errorType: 'semantic_failure', message: 'empty response' }).retryable, true);
  assert.equal(classifyError({ message: 'econnreset socket hang up' }).code, CODES.NETWORK);
  assert.equal(classifyError({ message: 'totally unknown' }).code, CODES.UNKNOWN);
  assert.equal(classifyError({ message: 'totally unknown' }).retryable, false);
});

test('classifyFailureResult reads gateway attempts and preserves raw', () => {
  const c = classifyFailureResult({
    errorType: 'cancelled',
    cancelled: true,
    abortReason: 'Interrupted by user',
    attempts: [{ adapterKey: 'commandcode', success: false, errorType: 'cancelled', error: 'aborted' }],
  });
  assert.equal(c.code, CODES.USER_CANCELLED);
  assert.equal(c.retryable, false);
  assert.ok(c.message.length > 0);
});

test('suggestions are class-specific', () => {
  assert.match(suggestionFor(CODES.CLIENT_TIMEOUT), /gateway status/);
  assert.match(suggestionFor(CODES.HTTP_4XX), /换模型/);
  assert.notEqual(suggestionFor(CODES.USER_CANCELLED), suggestionFor(CODES.CLIENT_TIMEOUT));
});
