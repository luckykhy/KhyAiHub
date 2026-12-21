'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  classifySuspect,
  findSuspects,
  normalizePhrase,
  TEST_PHRASES,
  SUSPECT_MAX_MESSAGES,
} = require('./apiTestSuspects');

test('normalizePhrase: 去空白/标点并转小写', () => {
  assert.equal(normalizePhrase(' 测试一下！ '), '测试一下');
  assert.equal(normalizePhrase('Hello, World!'), 'helloworld');
  assert.equal(normalizePhrase(null), '');
});

test('classifySuspect: 只认首条消息为精确测试用语且消息数不超过上限', () => {
  const hit = classifySuspect({ messageCount: 2, firstUserMessage: '测试一下' });
  assert.equal(hit.suspect, true);
  assert.match(hit.reason, /首条消息/);

  assert.equal(classifySuspect({ messageCount: 3, firstUserMessage: '测试一下' }).suspect, false);
  assert.equal(classifySuspect({ messageCount: 2, firstUserMessage: '你好，帮我改一下登录页' }).suspect, false);
  assert.equal(classifySuspect({ messageCount: 0, firstUserMessage: '' }).suspect, false);
});

test('findSuspects: 过滤并保留原顺序，支持 limit', () => {
  const rows = [
    { id: 'a', messageCount: 2, firstUserMessage: '你好' },
    { id: 'b', messageCount: 2, firstUserMessage: '帮我写周报' },
    { id: 'c', messageCount: 1, firstUserMessage: 'ping' },
  ];
  const all = findSuspects(rows);
  assert.deepEqual(all.map((r) => r.id), ['a', 'c']);
  assert.ok(all[0].suspectReason);
  const limited = findSuspects(rows, { limit: 1 });
  assert.deepEqual(limited.map((r) => r.id), ['a']);
});

test('apiTestSuspects 常量', () => {
  assert.equal(SUSPECT_MAX_MESSAGES, 2);
  assert.ok(TEST_PHRASES.has('测试一下'));
});
