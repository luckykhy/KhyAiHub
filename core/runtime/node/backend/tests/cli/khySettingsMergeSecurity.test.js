'use strict';
/**
 * khySettingsMergeSecurity.test.js - prototype-pollution guard for layered
 * settings resolution.
 *
 * Settings files are untrusted input. A literal "__proto__" key must never be
 * assigned through the merge (bracket assignment would walk the prototype
 * setter), and "constructor"/"prototype" are dropped for the same reason.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('node:assert');

function freshModule() {
  delete require.cache[require.resolve('../../../../../../terminal/src/cli/repl/khySettings')];
  return require('../../../../../../terminal/src/cli/repl/khySettings');
}

describe('Khy Settings merge security', () => {
  let tmp;
  let prevHome;
  let prevUserprofile;
  let prevManaged;
  let projectCwd;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-settings-sec-'));
    prevHome = process.env.HOME;
    prevUserprofile = process.env.USERPROFILE;
    prevManaged = process.env.KHY_MANAGED_SETTINGS;
    const home = path.join(tmp, 'home');
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    fs.mkdirSync(path.join(home, '.khy'), { recursive: true });
    projectCwd = path.join(tmp, 'project');
    fs.mkdirSync(path.join(projectCwd, 'works', 'data', 'khy'), { recursive: true });
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUserprofile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserprofile;
    if (prevManaged === undefined) delete process.env.KHY_MANAGED_SETTINGS; else process.env.KHY_MANAGED_SETTINGS = prevManaged;
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    delete Object.prototype.polluted;
  });

  const userFile = () => path.join(tmp, 'home', '.khy', 'settings.json');
  const sharedFile = () => path.join(projectCwd, 'works', 'data', 'khy', 'settings.json');

  test('_deepMerge drops __proto__ without polluting Object.prototype', () => {
    const k = freshModule();
    const override = JSON.parse('{"__proto__":{"polluted":true},"theme":"dark"}');
    const merged = k._deepMerge({}, override);
    assert.deepEqual(merged, { theme: 'dark' });
    assert.equal({}.polluted, undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(merged, '__proto__'), false);
  });

  test('settings file with __proto__ is sanitized before merge', () => {
    const k = freshModule();
    fs.writeFileSync(userFile(), JSON.stringify({ theme: 'dark' }));
    fs.writeFileSync(sharedFile(), '{"nested":{"__proto__":{"polluted":true},"ok":2}}');
    const merged = k.resolveKhySettings({ cwd: projectCwd });
    assert.equal(merged.theme, 'dark');
    assert.deepEqual(merged.nested, { ok: 2 });
    assert.equal({}.polluted, undefined);
  });

  test('constructor and prototype keys are dropped too', () => {
    const k = freshModule();
    fs.writeFileSync(userFile(), JSON.stringify({ constructor: { x: 1 }, prototype: { y: 2 }, ok: true }));
    const merged = k.resolveKhySettings({ cwd: projectCwd });
    assert.deepEqual(merged, { ok: true });
    assert.equal(Object.prototype.hasOwnProperty.call(merged, 'constructor'), false);
  });

  test('legit nested merge and array replacement still behave as documented', () => {
    const k = freshModule();
    fs.writeFileSync(userFile(), JSON.stringify({ tools: { read: true, write: true }, allow: ['a', 'b'] }));
    fs.writeFileSync(sharedFile(), JSON.stringify({ tools: { write: false, exec: true }, allow: ['c'] }));
    const merged = k.resolveKhySettings({ cwd: projectCwd });
    assert.deepEqual(merged.tools, { read: true, write: false, exec: true });
    assert.deepEqual(merged.allow, ['c']);
  });
});
