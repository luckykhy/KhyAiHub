'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const registry = require('./backendRegistry');
const { normalizeAll } = require('./elementModel');

const el = normalizeAll([
  { role: 'ControlType.Pane', name: 'Bg', x: 0, y: 0, w: 20, h: 10, rid: '1.2', aid: 'btn', hwnd: 777, window: 'Demo' },
])[0];

test('Windows invoke builder passes locator args and hwnd', () => {
  const b = registry.backendsFor('win32', 'invoke')[0];
  assert.equal(b.id, 'windows-uia-invoke');
  const built = b.ops.invoke(el, { targetName: 'Demo' });
  assert.equal(built.cmd, 'powershell');
  assert.ok(built.args.join(' ').includes('win-uia-act.ps1'));
  for (const flag of ['-Action', 'invoke', '-TargetName', 'Demo', '-Rid', '1.2', '-Aid', 'btn', '-Hwnd', '777']) {
    assert.ok(built.args.includes(flag), `missing ${flag}`);
  }
  const set = b.ops.setValue(el, 'hi', { targetName: 'Demo' });
  assert.ok(set.args.includes('-Value'));
  assert.ok(set.args.includes('hi'));
});

test('macOS and Linux invoke builders exist; Linux uses pyatspi argv', () => {
  const mac = registry.backendsFor('darwin', 'invoke')[0];
  assert.equal(mac.id, 'macos-ax-invoke');
  assert.equal(mac.ops.invoke(el, {}).cmd, 'osascript');
  const linux = registry.backendsFor('linux', 'invoke')[0];
  assert.equal(linux.id, 'linux-atspi-invoke');
  const built = linux.ops.invoke(el, { targetName: 'Demo' });
  assert.equal(built.cmd, 'python3');
  assert.ok(built.args.includes('invoke'));
  assert.ok(built.args.includes('Demo'));
});

test('parseJsonElements tolerates array/single/empty/garbage', () => {
  const p = registry._internals._parseJsonElements;
  assert.deepEqual(p('[{"a":1}]'), [{ a: 1 }]);
  assert.deepEqual(p('{"a":1}'), [{ a: 1 }]);
  assert.deepEqual(p(''), []);
  assert.deepEqual(p('not json'), []);
});
