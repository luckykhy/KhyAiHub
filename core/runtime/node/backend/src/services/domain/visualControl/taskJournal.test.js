'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const journal = require('./taskJournal');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-visual-journal-'));
  return { root, opts: { getDataDir: () => root }, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('task journal merges updates and isolates owners', () => {
  const fx = fixture();
  try {
    assert.equal(journal.recordTask('owner-a', { taskId: 'task-1', status: 'running', goal: 'secret goal' }, fx.opts).ok, true);
    assert.equal(journal.recordTask('owner-a', { taskId: 'task-1', status: 'passed' }, fx.opts).ok, true);
    const task = journal.getTask('owner-a', 'task-1', fx.opts);
    assert.equal(task.status, 'passed');
    assert.equal(task.goalHash.length, 16);
    assert.equal(Object.hasOwn(task, 'goal'), false);
    assert.equal(journal.getTask('owner-b', 'task-1', fx.opts), null);
    assert.equal(journal.listForOwner('owner-a', fx.opts).tasks.length, 1);
  } finally {
    fx.cleanup();
  }
});

test('task journal fails soft for missing ids and unavailable stores', async () => {
  const fx = fixture();
  try {
    assert.equal(journal.recordTask('owner', {}, fx.opts).ok, false);
    assert.deepEqual(journal.listForOwner('missing', fx.opts), { tasks: [] });
    assert.equal((await journal.mirrorGuiEvalRun(null, {})).ok, false);
  } finally {
    fx.cleanup();
  }
});
