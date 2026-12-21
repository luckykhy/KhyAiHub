'use strict';

const test = require('node:test');
const assert = require('node:assert');
const mm = require('../../../src/cli/tui/mouseMode');

test('mouseMode defaults to terminal; explicit env opts into app', () => {
  assert.equal(mm.initialMouseMode({}), 'terminal');
  assert.equal(mm.initialMouseMode({ KHY_MOUSE_MODE: 'app' }), 'app');
  assert.equal(mm.initialMouseMode({ KHY_MOUSE_MODE: 'terminal' }), 'terminal');
  assert.equal(mm.initialMouseMode({ KHY_MOUSE: 'click' }), 'app');
  assert.equal(mm.initialMouseMode({ KHY_MOUSE: 'off' }), 'terminal');
  assert.equal(mm.initialMouseMode({ KHY_MOUSE_MODE: 'app', KHY_MOUSE: 'off' }), 'app');
  assert.equal(mm.initialMouseMode({ KHY_MOUSE_BUTTONS: '1' }), 'app');
});

test('toggle and footer labels', () => {
  assert.equal(mm.toggleMouseMode('terminal'), 'app');
  assert.equal(mm.toggleMouseMode('app'), 'terminal');
  assert.equal(mm.mouseModeFooterLabel('app'), '鼠标: 应用 · Shift+拖选可复制');
  assert.equal(mm.mouseModeFooterLabel('terminal'), '鼠标: 终端');
  assert.equal(mm.normalizeMouseMode('应用'), 'app');
  assert.equal(mm.normalizeMouseMode('终端'), 'terminal');
});
