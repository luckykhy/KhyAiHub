'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('MessageCenterPanel mounts after Ink is loaded', async () => {
  const rt = require('../inkRuntime');
  await rt.loadInk();
  const { MessageCenterPanel } = require('./MessageCenterPanel');
  assert.equal(typeof MessageCenterPanel, 'object');
});
