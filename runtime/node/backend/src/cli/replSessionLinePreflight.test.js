'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runLinePreflight } = require('./replSessionLinePreflight');

test('preflight drops nested inquirer input before routing', async () => {
  const ctx = {
    _setLiveHudWorkingMode: () => {},
    _tuiCtrl: null,
    _slashPickerActive: false,
    _slashRenderedLines: 0,
    _atPickerActive: false,
    _atRenderedLines: 0,
    line: '/model',
    INTERNAL_LINE_PREFIX: '\0khy:',
    _frameRendered: false,
    global: {},
    _inquirerActive: true,
  };

  const result = await runLinePreflight(ctx);

  assert.deepEqual(result, { __replReturn: true, value: undefined });
});
