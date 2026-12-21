'use strict';

/**
 * claudeAuthFailure.test.js — CLI 把 401 当正文输出时不得报告成功。
 *
 * 现场：桥接模式 spawn 的 claude 退出码 0，正文是
 * `Failed to authenticate. API Error: 401 Invalid bearer token`，
 * 旧实现 buildSuccess(content) 把 401 当成模型回答返回给用户。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const claude = require('../../src/services/gateway/adapters/claudeAdapter');

const detect = claude.__test__._detectClaudeCliAuthFailure;

test('Failed to authenticate + 401 invalid bearer token → 识别为认证失败', () => {
  const r = detect('Failed to authenticate. API Error: 401 Invalid bearer token', []);
  assert.ok(r);
  assert.match(r.message, /401/);
});

test('Not logged in · Please run /login → 识别为认证失败', () => {
  const r = detect('Not logged in · Please run /login', []);
  assert.ok(r);
});

test('带 tool_use 块 → 不按认证失败处理（工具轮是正常应答）', () => {
  const r = detect('Failed to authenticate. API Error: 401 Invalid bearer token', [
    { type: 'tool_use', name: 'Read' },
  ]);
  assert.equal(r, null);
});

test('长回答里讨论 401 → 不误判', () => {
  const long =
    'HTTP 401 means the request lacks valid authentication credentials. ' +
    'In this gateway, a 401 from the upstream usually means the API key is invalid or expired. ' +
    'You should check the key configuration and retry. '.repeat(4);
  assert.equal(detect(long, []), null);
});

test('普通短回答 → 不误判', () => {
  assert.equal(detect('OK', []), null);
  assert.equal(detect('收到', []), null);
});
