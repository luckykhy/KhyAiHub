'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('../../../../../../../terminal/src/cli/tui/messageCenterViewModel');

test('session rows expose source, unread count, preview, and selection', () => {
  const rows = vm.buildSessionRows([
    { session_id: 's1', source_kind: 'cli', title: 'Build', lastMessage: 'hello', unreadCount: 2 },
    { session_id: 's2', source_kind: 'web', title: 'Web', lastMessage: '', unreadCount: 0 },
  ], 's1', 80);
  assert.match(rows[0].text, /CLI \[2\]/);
  assert.match(rows[0].text, /Build — hello/);
  assert.match(rows[0].text, /^›/);
  assert.match(rows[1].text, /Web/);
});

test('session filtering matches title, preview, and source', () => {
  const sessions = [
    { title: 'Build', lastMessage: 'compile', source_kind: 'cli' },
    { title: 'Web', lastMessage: 'deploy', source_kind: 'web' },
  ];
  assert.equal(vm.filterSessions(sessions, 'compile').length, 1);
  assert.equal(vm.filterSessions(sessions, 'web').length, 1);
});

test('thread rows keep sender attribution and multiline bodies', () => {
  const rows = vm.buildThreadRows([
    { message_id: 'm1', sender_name: 'Worker', created_at: 1, body_text: 'line one\nline two' },
  ], 80);
  assert.equal(rows.length, 3);
  assert.match(rows[0].text, /Worker/);
  assert.match(rows[1].text, /line one/);
  assert.match(rows[2].text, /line two/);
});

test('CJK clipping never exceeds the requested display width', () => {
  const clipped = vm.clip('消息中心消息中心消息中心', 8);
  assert.ok(vm.displayWidth(clipped) <= 8);
  assert.match(clipped, /…$/);
});
