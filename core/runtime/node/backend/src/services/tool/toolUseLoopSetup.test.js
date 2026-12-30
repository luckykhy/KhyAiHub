'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setupToolUseLoop } = require('./toolUseLoopSetup');

test('setup module keeps FSM publication and state handoff explicit', () => {
  assert.equal(typeof setupToolUseLoop, 'function');
  const source = fs.readFileSync(path.join(__dirname, 'toolUseLoopSetup.js'), 'utf8');
  assert.match(source, /ctx\._lastLoopFsm = _loopFsm/);
  assert.match(source, /__loopControl/);
  assert.match(source, /state:/);
  assert.doesNotMatch(source, /while\s*\(/);
});
