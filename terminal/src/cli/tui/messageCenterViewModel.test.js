'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('./messageCenterViewModel');

test('messageCenterViewModel exports pure row builders', () => {
  assert.equal(typeof vm.buildMessageCenterRows, 'function');
  assert.deepEqual(vm.buildMessageCenterRows({ sessions: [] }, { width: 80 }), []);
});
