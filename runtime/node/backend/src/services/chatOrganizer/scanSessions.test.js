'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { scanSessions } = require('./scanSessions');

const now = Date.now();

function rowsOf(ids) {
  return ids.map((id, i) => ({
    sessionId: id,
    title: '你好',
    messageCount: 1,
    createdAt: now - i * 1000,
    updatedAt: now - i * 1000,
  }));
}

test('重复的「你好」被分到同一重复组，组内保留主条', async () => {
  const rows = rowsOf(['d1', 'd2', 'd3']);
  const result = await scanSessions({
    rows,
    readMessages: async () => [{ role: 'user', content: '你好' }],
    now,
    cache: {},
  });
  assert.equal(result.items.length, 3);
  const primaries = result.items.filter((i) => i.isDuplicatePrimary);
  assert.equal(primaries.length, 1);
  assert.equal(result.items.filter((i) => i.category === 'duplicate').length, 2);
});

test('取消后不产出任何建议', async () => {
  let n = 0;
  const result = await scanSessions({
    rows: rowsOf(['c1', 'c2', 'c3', 'c4']),
    readMessages: async () => [{ role: 'user', content: '你好' }],
    now,
    cache: {},
    batchSize: 1,
    shouldCancel: () => {
      n += 1;
      return n > 2;
    },
  });
  assert.equal(result.cancelled, true);
  assert.equal(result.items.length, 0);
});

test('缓存命中后不再读取消息', async () => {
  const rows = rowsOf(['k1', 'k2']);
  const cache = {};
  let reads = 0;
  const run = () => scanSessions({
    rows,
    readMessages: async () => {
      reads += 1;
      return [{ role: 'user', content: '你好' }];
    },
    now,
    cache,
  });
  await run();
  await run();
  assert.equal(reads, 2);
});

test('助手样板回复不会把无关短对话并进同一重复组', async () => {
  const boilerplate = '好的，这是回答。'.repeat(80);
  const result = await scanSessions({
    rows: [
      { sessionId: 'x1', title: '笑话', messageCount: 2, createdAt: now, updatedAt: now },
      { sessionId: 'x2', title: '测试', messageCount: 2, createdAt: now, updatedAt: now },
    ],
    readMessages: async (id) => [
      { role: 'user', content: id === 'x1' ? '笑话' : '测试' },
      { role: 'assistant', content: boilerplate },
    ],
    now,
    cache: {},
  });
  assert.equal(result.items.length, 2);
  assert.ok(result.items.every((i) => i.duplicateSize === 0), '用户侧文本不同，不得判为重复');
});
