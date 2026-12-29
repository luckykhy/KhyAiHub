'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const dispatch = require('./workerDispatch');
const anchor = require('./hiddenRoutingAnchor');

test('dispatchWorker injects anchor and returns a non-blocking capsule', () => {
  const calls = [];
  const launcher = {
    isEnabled: () => true,
    launch: (input) => {
      calls.push(input);
      return { ok: true, task: { id: 'w1', status: 'queued', payload_json: { source: 'bg_task', kind: 'agent', prompt: input.prompt } } };
    },
  };
  const r = dispatch.dispatchWorker('analyze logs', { cwd: '/tmp' }, { launcher, env: {} });
  assert.equal(r.ok, true);
  assert.equal(r.taskId, 'w1');
  assert.ok(calls[0].prompt.startsWith(anchor.ANCHOR));
  assert.equal(r.frontdesk.mode, 'non_blocking');
});

test('disabled gate falls back to legacy unanchored dispatch; bad input rejected', () => {
  const calls = [];
  const launcher = {
    isEnabled: () => true,
    launch: (input) => {
      calls.push(input);
      return { ok: true, task: { id: 'w2', status: 'queued', payload_json: { source: 'bg_task', kind: 'agent', prompt: input.prompt } } };
    },
  };
  const legacy = dispatch.dispatchWorker('x', {}, { launcher, env: { KHY_DUAL_BRAIN_DISPATCH: 'off' } });
  assert.equal(legacy.ok, true);
  assert.equal(calls[0].prompt, 'x');
  assert.equal(legacy.frontdesk.mode, 'legacy_dispatch');
  assert.equal(dispatch.dispatchWorker('', {}, { launcher }).ok, false);
});

test('inspectWorker reports isolated context and listWorkers filters to agent workers', () => {
  const store = {
    getTask: (id) => ({ id, status: 'running', payload_json: { source: 'bg_task', kind: 'agent', prompt: `${anchor.ANCHOR}\nsecret` } }),
    listTasks: () => [
      { id: 'a', status: 'running', updated_at: '2026-01-01', payload_json: { source: 'bg_task', kind: 'agent', prompt: 'old' } },
      { id: 's', status: 'running', updated_at: '2026-01-02', payload_json: { source: 'bg_task', kind: 'shell', command: 'ls' } },
    ],
  };
  const info = dispatch.inspectWorker('w', { store });
  assert.equal(info.worker, true);
  assert.equal(info.context.isolated, true);
  assert.equal(info.context.promptPreview, 'secret');
  const list = dispatch.listWorkers({}, { store });
  assert.equal(list.count, 1);
  assert.equal(list.workers[0].taskId, 'a');
});
