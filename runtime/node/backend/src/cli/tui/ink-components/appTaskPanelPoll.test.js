'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { _readMergedTaskLinesPolled, _resetTaskPollCacheForTest } = require('./appTaskPanelPoll');

test('task panel escape hatch returns no rows and reset stays idempotent', () => {
  const previous = process.env.KHY_TASK_PANEL;
  try {
    process.env.KHY_TASK_PANEL = '0';
    assert.deepEqual(_readMergedTaskLinesPolled(), []);
    assert.doesNotThrow(() => {
      _resetTaskPollCacheForTest();
      _resetTaskPollCacheForTest();
    });
  } finally {
    if (previous === undefined) delete process.env.KHY_TASK_PANEL;
    else process.env.KHY_TASK_PANEL = previous;
  }
});
