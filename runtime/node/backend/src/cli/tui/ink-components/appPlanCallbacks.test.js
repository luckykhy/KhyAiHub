'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHandlePlanCommand } = require('./appPlanCallbacks');

test('plan command reads context lazily', () => {
  let reads = 0;
  const handle = createHandlePlanCommand(() => {
    reads += 1;
    throw new Error('context read');
  });
  assert.equal(reads, 0);
  assert.throws(() => handle('?'), /context read/);
  assert.equal(reads, 1);
});

test('plan help command emits the approval grammar without mutating a plan', () => {
  const messages = [];
  const handle = createHandlePlanCommand(() => ({
    currentPlan: null,
    query: {
      setMessages(update) {
        messages.push(update(messages));
      },
    },
  }));
  handle('?');
  assert.equal(messages.length, 1);
  assert.equal(messages[0][0].role, 'notice');
  assert.match(messages[0][0].content, /skip 2/);
});
