'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { buildEditAfterFailureNudge } = require('../../src/services/tool/loop/editAfterFailureNudge');

const failedTest = {
  tool: 'shell_command',
  params: { command: 'npm test' },
  result: { success: false, output: '1 test failed: expected 5, got -1' },
};

test('failed test without an edit produces a one-shot action directive', () => {
  const message = buildEditAfterFailureNudge({ toolCallLog: [failedTest], actionTask: true });
  assert.match(message, /no file edit has been attempted/);
  assert.match(message, /make the smallest Edit or Write now/);
});

test('non-action tasks and already-used nudges are ignored', () => {
  assert.equal(buildEditAfterFailureNudge({ toolCallLog: [failedTest], actionTask: false }), null);
  assert.equal(buildEditAfterFailureNudge({ toolCallLog: [failedTest], actionTask: true, alreadyUsed: true }), null);
});

test('an attempted edit suppresses the directive even when other tools failed', () => {
  const log = [failedTest, { tool: 'editFile', result: { success: false, error: 'bad range' } }];
  assert.equal(buildEditAfterFailureNudge({ toolCallLog: log, actionTask: true }), null);
});

test('the tool loop wires the one-shot directive after tool execution', () => {
  const core = fs.readFileSync(path.join(__dirname, '../../src/services/tool/toolUseLoopCore.js'), 'utf8');
  assert.match(core, /buildEditAfterFailureNudge\(\{/);
  assert.match(core, /nudge: 'editAfterFailure'/);
});

test('permission failures and successful test runs do not trigger', () => {
  assert.equal(buildEditAfterFailureNudge({
    toolCallLog: [{ tool: 'shell_command', result: { success: false, error: 'permission denied' } }],
    actionTask: true,
  }), null);
  assert.equal(buildEditAfterFailureNudge({
    toolCallLog: [{ tool: 'shell_command', result: { success: true, output: 'tests passed' } }],
    actionTask: true,
  }), null);
});
