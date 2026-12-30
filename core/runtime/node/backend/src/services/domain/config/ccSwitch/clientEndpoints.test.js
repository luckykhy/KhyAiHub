'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { endpointForApp, ORIGIN_APPS } = require('./clientEndpoints');

const ORIGIN = 'http://127.0.0.1:9100';

test('ORIGIN_APPS 只含需要裸 origin 的客户端', () => {
  assert.deepEqual([...ORIGIN_APPS].sort(), ['claude-code', 'gemini']);
});

test('claude-code / gemini 拿裸 origin（客户端自己拼 /v1/messages、/v1beta/...）', () => {
  assert.equal(endpointForApp('claude-code', ORIGIN), ORIGIN);
  assert.equal(endpointForApp('gemini', ORIGIN), ORIGIN);
});

test('codex 与其他 app 拿 origin + /v1', () => {
  assert.equal(endpointForApp('codex', ORIGIN), `${ORIGIN}/v1`);
  assert.equal(endpointForApp('opencode', ORIGIN), `${ORIGIN}/v1`);
  assert.equal(endpointForApp('unknown-app', ORIGIN), `${ORIGIN}/v1`);
});

test('origin 尾部斜杠被剥掉，只留一个', () => {
  assert.equal(endpointForApp('codex', `${ORIGIN}/`), `${ORIGIN}/v1`);
  assert.equal(endpointForApp('codex', `${ORIGIN}///`), `${ORIGIN}/v1`);
  assert.equal(endpointForApp('claude-code', `${ORIGIN}/`), ORIGIN);
});

test('origin 两端空白被 trim', () => {
  assert.equal(endpointForApp('codex', `  ${ORIGIN}  `), `${ORIGIN}/v1`);
});

test('已带 /vN 的 base 不再重复追加', () => {
  assert.equal(endpointForApp('codex', `${ORIGIN}/v1`), `${ORIGIN}/v1`);
  assert.equal(endpointForApp('other', `${ORIGIN}/v2`), `${ORIGIN}/v2`);
});

test('空 origin 返回空串（调用方据此判不可用，而不是拼出 /v1）', () => {
  assert.equal(endpointForApp('codex', ''), '');
  assert.equal(endpointForApp('codex', undefined), '');
  assert.equal(endpointForApp('codex', '   '), '');
});

test('app 缺失按「其他 app」处理', () => {
  assert.equal(endpointForApp(undefined, ORIGIN), `${ORIGIN}/v1`);
});
