'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 数据家必须在 require 之前定好（dataHome 首次解析即缓存）。
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-organizer-store-'));
process.env.KHY_PROJECT_DATA_HOME = home;
process.env.KHY_DATA_HOME = home;

const store = require('./organizerStore');

test('撤销日志：追加 → 最近一条 → 标记已撤销后不再作为最近记录', () => {
  const appended = store.appendJournalEntry({
    op: 'archive',
    sessionIds: ['s1'],
    undoPatches: [{ sessionId: 's1', patch: { archived: false }, expect: { archived: true } }],
  });
  assert.equal(appended.ok, true);
  const latest = store.latestJournalEntry();
  assert.equal(latest.id, appended.entry.id);
  assert.equal(store.markJournalUndone(appended.entry.id), true);
  assert.equal(store.latestJournalEntry(), null);
  assert.ok(store.findJournalEntry(appended.entry.id));
});

test('指纹缓存可原子写回并读回，超限按 updatedAt 保留最新', () => {
  const entries = {};
  for (let i = 0; i < store.CACHE_LIMIT + 5; i += 1) {
    entries[`s${i}`] = { updatedAt: i, features: {}, fingerprint: {} };
  }
  assert.equal(store.writeFingerprintCache(entries), true);
  const back = store.readFingerprintCache();
  assert.equal(Object.keys(back).length, store.CACHE_LIMIT);
  assert.ok(back[`s${store.CACHE_LIMIT + 4}`], '最新条目必须保留');
  assert.ok(!back.s0, '最旧条目必须被淘汰');
});

test('last-scan 读写保留统计与 auto 标记', () => {
  store.writeLastScan({ at: 123, summary: { actionable: 2 }, scope: 'all', auto: true });
  const back = store.readLastScan();
  assert.equal(back.at, 123);
  assert.equal(back.summary.actionable, 2);
  assert.equal(back.auto, true);
});
