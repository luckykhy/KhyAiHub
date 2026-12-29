'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const actuator = require('./backgroundActuator');

const { normalizeAll } = require('./elementModel');
const el = normalizeAll([
  { role: 'ControlType.Button', name: '提交', x: 0, y: 0, w: 10, h: 10, rid: '1.2', window: 'Demo' },
])[0];

test('unsupported when backend/locator missing', async () => {
  const noBackend = await actuator.invoke(el, { platform: 'aix' });
  assert.equal(noBackend.success, false);
  assert.equal(noBackend.unsupported, true);
  const noLoc = await actuator.invoke({ name: 'x', locator: null }, { platform: 'win32' }, {
    resolveBackend: () => ({ id: 'fake', ops: { invoke: () => ({ cmd: 'x', args: [] }) } }),
  });
  assert.equal(noLoc.unsupported, true);
  assert.equal(actuator.isSupported('aix'), false);
  assert.equal(actuator.isSupported('linux'), true);
});

test('invoke parses ok result and surfaces element-not-found', async () => {
  const backend = { id: 'fake', ops: { invoke: () => ({ cmd: 'x', args: [] }), setValue: () => ({ cmd: 'x', args: [] }) } };
  const ok = await actuator.invoke(el, { platform: 'win32' }, {
    backend,
    execFile: (_c, _a, _o, cb) => cb(null, JSON.stringify({ ok: true, method: 'uia-invoke', name: '提交' }), ''),
  });
  assert.equal(ok.success, true);
  assert.equal(ok.background, true);
  assert.equal(ok.method, 'uia-invoke');
  const miss = await actuator.invoke(el, { platform: 'win32' }, {
    backend,
    execFile: (_c, _a, _o, cb) => cb(null, JSON.stringify({ ok: false, error: 'element-not-found' }), ''),
  });
  assert.equal(miss.success, false);
  assert.equal(miss.elementNotFound, true);
});

test('setValue success and non-JSON failure', async () => {
  const backend = { id: 'fake', ops: { setValue: () => ({ cmd: 'x', args: [] }) } };
  const ok = await actuator.setValue(el, 'hi', { platform: 'win32' }, {
    backend,
    execFile: (_c, _a, _o, cb) => cb(null, JSON.stringify({ ok: true, method: 'uia-setvalue' }), ''),
  });
  assert.equal(ok.success, true);
  assert.equal(ok.valueLength, 2);
  const bad = await actuator.setValue(el, 'hi', { platform: 'win32' }, {
    backend,
    execFile: (_c, _a, _o, cb) => cb(null, 'garbage', ''),
  });
  assert.equal(bad.success, false);
});

test('normalize keeps hwnd locator and Windows invoke builder passes -Hwnd', () => {
  const legacy = normalizeAll([
    { role: 'ControlType.Pane', name: 'Bg', x: 0, y: 0, w: 20, h: 10, rid: '9.9', hwnd: 12345, window: 'Demo' },
  ])[0];
  assert.equal(legacy.locator.hwnd, 12345);
  assert.equal(legacy.background, true);
  const registry = require('./backendRegistry');
  const built = registry.backendsFor('win32', 'invoke')[0].ops.invoke(legacy, { targetName: 'Demo' });
  assert.ok(built.args.includes('-Hwnd'));
  assert.ok(built.args.includes('12345'));
});

// Windows-only smoke: syntax-check the two PowerShell scripts if the file itself changed.
test('win-uia scripts exist with UTF-8 output preamble', () => {
  const fs = require('fs');
  const path = require('path');
  const dir = path.join(__dirname, 'scripts');
  for (const f of ['win-uia-tree.ps1', 'win-uia-act.ps1']) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    assert.ok(src.includes('[Console]::OutputEncoding'));
  }
});

after(() => {
  Module.syncBuiltinESMExports?.();
});
