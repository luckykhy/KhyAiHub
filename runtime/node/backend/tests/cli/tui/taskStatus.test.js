'use strict';

// taskStatus — single TaskStatus source for main / sidebar / footer.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const BE = path.resolve(__dirname, '../../..');
const ts = require(path.join(BE, 'src/cli/tui/taskStatus'));
const { arrangeNotifications } = require(path.join(BE, 'src/cli/tui/notificationDisplay'));
const previewSidebar = require(path.join(BE, 'src/cli/tui/previewSidebar'));

test('TASK_STATUS enum is the fixed six-value vocabulary', () => {
  assert.deepEqual(Object.values(ts.TASK_STATUS).sort(), [
    'cancelled',
    'failed',
    'partial',
    'running',
    'succeeded',
    'waiting_permission',
  ]);
});

test('resolveTaskStatus: permission pending beats running, idle defaults null', () => {
  assert.equal(ts.resolveTaskStatus({ streaming: true, controlRequest: { tool: 'bash' } }), 'waiting_permission');
  assert.equal(ts.resolveTaskStatus({ streaming: true }), 'running');
  assert.equal(ts.resolveTaskStatus({ status: 'streaming' }), 'running');
  assert.equal(ts.resolveTaskStatus({ status: 'idle' }), null);
});

test('resolveTaskStatus derives failure / cancelled / success from the same result', () => {
  assert.equal(
    ts.resolveTaskStatus({ outcome: { result: { errorType: 'cancelled', cancelled: true, abortReason: 'Interrupted by user' } } }),
    'cancelled'
  );
  assert.equal(
    ts.resolveTaskStatus({ outcome: { result: { errorType: 'timeout', taskErrorClass: 'client_timeout', success: false } } }),
    'failed'
  );
  assert.equal(ts.resolveTaskStatus({ outcome: { result: { reply: 'hi' } } }), 'succeeded');
  assert.equal(ts.resolveTaskStatus({ outcome: { result: { success: false, loopStoppedByLimit: true } } }), 'partial');
});

test('labels align sidebar/current and previous collapse on the same source', () => {
  assert.equal(ts.taskStatusLabel('failed', 'cancelled'), '✗ 本轮失败（cancelled）');
  assert.equal(ts.taskStatusLabel('failed', 'timeout'), '✗ 本轮失败（timeout）');
  assert.equal(ts.taskStatusLabel('succeeded'), '✓ 本轮完成');
  assert.equal(ts.previousTurnLabel('succeeded'), '上一轮 ✓ 完成');
  assert.equal(ts.previousTurnLabel('failed'), '上一轮 ✗ 失败');
});

test('notification arrangement puts current turn first and collapses previous', () => {
  const out = arrangeNotifications([
    { type: 'turn_complete', title: 'old', taskStatus: 'succeeded', timestamp: 1 },
    { type: 'turn_complete', title: 'old2', taskStatus: 'succeeded', timestamp: 2 },
    { type: 'turn_complete', title: 'x', taskStatus: 'failed', errorCode: 'cancelled', timestamp: 3 },
    { type: 'model_switch', title: '模型已切换', detail: 'a → b', timestamp: 4 },
  ]);
  assert.equal(out[0].title, '✗ 本轮失败（cancelled）');
  assert.equal(out[1].title, '上一轮 ✓ 完成');
  assert.equal(out[2].type, 'model_switch');
});

test('permission label is 询问中 only while a permission request is pending', () => {
  const withPending = previewSidebar.buildPreviewSidebarLines({
    permissionMode: 'default',
    pendingPermission: true,
    totalCols: 160,
    contextTokens: 100,
    contextLimit: 1000,
    turnSteps: 1,
    turnDurationMs: 1000,
  });
  const withoutPending = previewSidebar.buildPreviewSidebarLines({
    permissionMode: 'default',
    pendingPermission: false,
    totalCols: 160,
    contextTokens: 100,
    contextLimit: 1000,
    turnSteps: 1,
    turnDurationMs: 1000,
  });
  const a = withPending.lines.map((l) => l.text).join('\n');
  const b = withoutPending.lines.map((l) => l.text).join('\n');
  assert.ok(/权限\s+询问中/.test(a), a);
  assert.ok(/权限\s+询问(\s|$)/.test(b), b);
  assert.ok(!/权限\s+询问中/.test(b), b);
});

test('turnElapsedMs and formatElapsed share one clock', () => {
  assert.equal(ts.turnElapsedMs({ startedAt: 1000, endedAt: 32000, nowTick: 99999 }), 31000);
  assert.equal(ts.turnElapsedMs({ startedAt: 1000, endedAt: 0, nowTick: 32000 }), 31000);
  assert.equal(ts.formatElapsed(1100), '1.1s');
  assert.equal(ts.formatElapsed(31000), '31s');
});
