'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const contract = require('./activeTaskContract');

test('active task contract normalizes scope and decisions', () => {
  contract.clear();
  const value = contract.set({
    taskId: 'T-1',
    scopeGuard: [' core/runtime/node/backend ', ''],
    openDecisions: [
      { id: 'D-1', status: 'pending', question: 'ship?' },
      { id: 'D-2', status: 'rejected', question: 'old?' },
      { id: 'D-3', status: 'confirmed', question: 'done' },
    ],
  });
  assert.deepEqual(value.scopeGuard, ['core/runtime/node/backend']);
  assert.deepEqual(value.pendingDecisions, [{ id: 'D-1', question: 'ship?' }]);
  assert.deepEqual(value.rejectedDecisions, [{ id: 'D-2', question: 'old?' }]);
  assert.equal(contract.get().taskId, 'T-1');
});

test('disabled guard and invalid contracts clear visibility', () => {
  contract.set({ taskId: 'T-1' });
  assert.equal(contract.get({ KHY_GOAL_DRIFT_GUARD: '0' }), null);
  assert.equal(contract.get({ KHY_GOAL_DRIFT_GUARD: 'false' }), null);
  assert.equal(contract.set(null), null);
  assert.equal(contract.get(), null);
});
