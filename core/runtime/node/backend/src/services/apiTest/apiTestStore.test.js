'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  STORE_VERSION,
  DEFAULT_RETENTION_MS,
  _sanitizeRecord,
  _isValidRecord,
  _redactSecrets,
} = require('./apiTestStore');

test('_redactSecrets: 遮掉 sk- / Bearer / api key 形态', () => {
  const raw = 'key sk-1234567890abcdef Authorization: Bearer abcdefgh12345678 x-api-key: zzzzzzzzzz';
  const out = _redactSecrets(raw);
  assert.ok(!out.includes('1234567890abcdef'));
  assert.ok(!out.includes('abcdefgh12345678'));
  assert.ok(!out.includes('zzzzzzzzzz'));
  assert.match(out, /sk-\*\*\*/);
  assert.match(out, /Bearer \*\*\*/);
});

test('_sanitizeRecord: 白名单字段，未知 testType 归 text，默认值稳定', () => {
  const rec = _sanitizeRecord({ id: 'x1', createdAt: 1000, testType: 'weird', secret: 'nope', ok: true });
  assert.equal(rec.id, 'x1');
  assert.equal(rec.kind, 'api_test');
  assert.equal(rec.createdAt, 1000);
  assert.equal(rec.testType, 'text');
  assert.equal(rec.ok, true);
  assert.equal(rec.important, false);
  assert.equal(rec.archived, false);
  assert.equal(Object.prototype.hasOwnProperty.call(rec, 'secret'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(rec, 'key'), false);
});

test('_isValidRecord: 只认带 id / kind=api_test / createdAt 的记录', () => {
  assert.equal(_isValidRecord({ id: 'a', kind: 'api_test', createdAt: 1 }), true);
  assert.equal(_isValidRecord({ id: 'a', kind: 'api_test', createdAt: '1' }), true);
  assert.equal(_isValidRecord({ id: '', kind: 'api_test', createdAt: 1 }), false);
  assert.equal(_isValidRecord({ id: 'a', kind: 'chat', createdAt: 1 }), false);
  assert.equal(_isValidRecord({ id: 'a', kind: 'api_test', createdAt: 'oops' }), false);
  assert.equal(_isValidRecord(null), false);
});

test('apiTestStore 常量', () => {
  assert.equal(STORE_VERSION, 1);
  assert.ok(DEFAULT_RETENTION_MS > 0);
});
