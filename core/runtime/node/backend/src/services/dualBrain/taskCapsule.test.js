'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const capsule = require('./taskCapsule');

test('builds semantic progress and surface projections from a task', () => {
  const task = { id: 't1', status: 'running', progress_pct: 40, payload_json: { kind: 'agent', prompt: 'do x' } };
  const c = capsule.buildTaskCapsule(task);
  assert.equal(c.taskId, 't1');
  assert.equal(c.statusLabel, '执行中');
  assert.match(c.semanticProgress, /40%/);
  assert.deepEqual(c.actions, ['pause', 'cancel', 'logs']);
  assert.equal(capsule.buildTaskCapsule(task, { surface: 'widget' }).deepLink, 'khy://tasks/t1');
  assert.equal(capsule.buildTaskCapsule(task, { surface: 'line' }).line, '[执行中] 执行中（40%）：do x');
});

test('failed/dead-letter states use natural language; null input is null', () => {
  const failed = capsule.buildTaskCapsule({ id: 'f', status: 'failed', last_error: { message: 'boom' }, payload_json: { prompt: 'x' } });
  assert.match(failed.semanticProgress, /失败：boom/);
  const dead = capsule.buildTaskCapsule({ id: 'd', status: 'dead_letter', payload_json: { prompt: 'x' } });
  assert.match(dead.semanticProgress, /已停止重试/);
  assert.equal(capsule.buildTaskCapsule(null), null);
});
