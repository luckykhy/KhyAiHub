'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { enrichToolUseBlocksFromCalls } = require('../../src/services/tool/loop/toolUseBlockHistory');

test('text-protocol history blocks recover executable params from resolved calls', () => {
  const aiResult = {
    toolUseBlocks: [
      { type: 'tool_use', id: 't1', name: 'Read', input: {} },
      { type: 'tool_use', id: 't2', name: 'Bash', input: {} },
    ],
  };
  const calls = [
    { name: 'readFile', params: { file_path: 'src/math.js' } },
    { name: 'shell_command', params: { command: 'npm test' } },
  ];
  enrichToolUseBlocksFromCalls(aiResult, calls);
  assert.deepEqual(aiResult.toolUseBlocks[0].input, { file_path: 'src/math.js' });
  assert.deepEqual(aiResult.toolUseBlocks[1].input, { command: 'npm test' });
});

test('tool_call placeholders are rebuilt as real registry tools with params', () => {
  const aiResult = {
    toolUseBlocks: [
      { type: 'tool_use', id: 'p1', name: 'tool_call', input: {} },
      { type: 'tool_use', id: 'p2', name: 'tool_call', input: {} },
    ],
  };
  enrichToolUseBlocksFromCalls(aiResult, [
    { name: 'readFile', params: { file_path: 'src/math.js' } },
    { name: 'shell_command', params: { command: 'npm test' } },
  ]);
  assert.deepEqual(aiResult.toolUseBlocks, [
    { type: 'tool_use', id: 'p1', name: 'Read', input: { file_path: 'src/math.js' } },
    { type: 'tool_use', id: 'p2', name: 'shellCommand', input: { command: 'npm test' } },
  ]);
});

test('existing non-empty native input is never overwritten', () => {
  const block = { name: 'Read', input: { file_path: 'native.js' } };
  const aiResult = { toolUseBlocks: [block] };
  enrichToolUseBlocksFromCalls(aiResult, [{ name: 'readFile', params: { file_path: 'other.js' } }]);
  assert.deepEqual(block.input, { file_path: 'native.js' });
});

test('duplicate tool names consume resolved calls in order', () => {
  const aiResult = {
    toolUseBlocks: [
      { name: 'Read', input: {} },
      { name: 'Read', input: {} },
    ],
  };
  enrichToolUseBlocksFromCalls(aiResult, [
    { name: 'readFile', params: { file_path: 'a.js' } },
    { name: 'readFile', params: { file_path: 'b.js' } },
  ]);
  assert.equal(aiResult.toolUseBlocks[0].input.file_path, 'a.js');
  assert.equal(aiResult.toolUseBlocks[1].input.file_path, 'b.js');
});

test('the tool loop invokes history recovery after resolving calls', () => {
  const core = fs.readFileSync(path.join(__dirname, '../../src/services/tool/toolUseLoopCore.js'), 'utf8');
  assert.match(core, /enrichToolUseBlocksFromCalls\(aiResult, toolCalls\)/);
});

test('missing or malformed inputs are a no-op', () => {
  const aiResult = { toolUseBlocks: [{ name: 'Read', input: {} }] };
  assert.equal(enrichToolUseBlocksFromCalls(null, []), null);
  assert.equal(enrichToolUseBlocksFromCalls(aiResult, null), aiResult);
  assert.deepEqual(aiResult.toolUseBlocks[0].input, {});
});
