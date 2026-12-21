'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  canArchive,
  canMarkApiTest,
  canPermanentlyDelete,
  sessionProtection,
} = require('./organizerPolicy');

test('收藏 / 置顶 / 重要一律受保护', () => {
  assert.match(sessionProtection({ starred: true }), /收藏/);
  assert.match(sessionProtection({ pinned: true }), /置顶/);
  assert.match(sessionProtection({ important: true }), /重要/);
  assert.equal(canArchive({ starred: true }).ok, false);
  assert.equal(canMarkApiTest({ pinned: true }).ok, false);
  assert.equal(canPermanentlyDelete({ archived: true, important: true }).ok, false);
});

test('普通聊天不能被永久删除；已归档或已标记测试才允许', () => {
  assert.equal(canPermanentlyDelete({}).ok, false);
  assert.equal(canPermanentlyDelete({ archived: true }).ok, true);
  assert.equal(canPermanentlyDelete({ sessionType: 'api_test' }).ok, true);
});

test('归档 / 标记测试的状态冲突被拒绝', () => {
  assert.equal(canArchive({ sessionType: 'api_test' }).ok, false);
  assert.equal(canArchive({ archived: true }).ok, false);
  assert.equal(canMarkApiTest({ archived: true }).ok, false);
  assert.equal(canMarkApiTest({}).ok, true);
});
