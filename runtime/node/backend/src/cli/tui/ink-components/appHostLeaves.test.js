'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  _pickCurrentTaskLine,
  _resolveBannerProps,
  _resolvePickerDefault,
  buildSidebarTools,
} = require('./appHostLeaves');

test('banner props use injected package data and safe defaults', () => {
  const props = _resolveBannerProps({ model: 'auto', contextLimit: 1000, adapter: 'ollama' }, {
    pkg: { version: '9.9.9' }, updateLine: 'update', bridge: { enabled: true },
  });
  assert.equal(props.version, '9.9.9');
  assert.equal(props.model, '★ Auto');
  assert.equal(props.updateLine, 'update');
  assert.equal(props.bridge.enabled, true);
});

test('picker default preserves explicit env selection', () => {
  assert.deepEqual(_resolvePickerDefault({ GATEWAY_PREFERRED_ADAPTER: 'api', GATEWAY_PREFERRED_MODEL: 'm' }), {
    adapter: 'api', model: 'm',
  });
});

test('current task line prefers running work over errors', () => {
  const lines = ['error: failed', 'running: active', 'pending: later'];
  const status = (line) => {
    const value = line.split(':')[0];
    return value === 'running' ? 'in_progress' : value;
  };
  assert.equal(_pickCurrentTaskLine(lines, status), 'running: active');
  assert.equal(_pickCurrentTaskLine(['error: failed'], status), 'error: failed');
});

test('sidebar tool summary distinguishes done, failed and running tools', () => {
  const rows = buildSidebarTools({ tools: [
    { name: 'read', result: {} },
    { name: 'write', result: { isError: true } },
    { name: 'bash' },
  ] });
  assert.deepEqual(rows.map((row) => row.summary), ['done', 'error', 'running']);
});
