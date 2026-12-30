'use strict';
/**
 * khySettingsManagedFailClosed.test.js — opt-in strict / fail-closed handling of
 * the managed (enterprise policy) settings layer.
 *
 * Contract under test:
 *   - Default resolveKhySettings keeps its historical non-throwing behavior: a
 *     malformed managed file is treated as absent (byte-identical result).
 *   - resolveKhySettingsWithProvenance surfaces the managed failure as
 *     `managedError` (message + path) instead of silently dropping it.
 *   - resolveKhySettingsStrict throws KhySettingsManagedError ONLY when the
 *     managed file exists but is invalid. Missing/valid managed files never throw.
 *   - A malformed USER layer must not affect default startup (only the managed
 *     layer is fail-closed; user errors stay non-fatal as before).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('node:assert');
const { test, beforeEach, afterEach } = require('node:test');

function freshModule() {
  delete require.cache[require.resolve('../../../../../../terminal/src/cli/repl/khySettings')];
  return require('../../../../../../terminal/src/cli/repl/khySettings');
}

let tmp;
let prevHome;
let prevUserprofile;
let prevManaged;
let projectCwd;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-settings-strict-'));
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
});

const userFile = () => path.join(tmp, 'home', '.khy', 'settings.json');
const managedPath = () => path.join(tmp, 'managed.json');

function writeManagedRaw(raw) {
  process.env.KHY_MANAGED_SETTINGS = managedPath();
  fs.writeFileSync(managedPath(), raw, 'utf8');
}

test('invalid managed: strict throws, default returns with provenance.managedError set', () => {
  const k = freshModule();
  fs.writeFileSync(userFile(), JSON.stringify({ theme: 'dark' }), 'utf8');
  writeManagedRaw('{ "telemetry": false, '); // malformed JSON

  // Default reader: non-throwing, invalid managed treated as absent.
  const merged = k.resolveKhySettings({ cwd: projectCwd });
  assert.deepEqual(merged, { theme: 'dark' });

  // Provenance surfaces the failure with message + path.
  const prov = k.resolveKhySettingsWithProvenance({ cwd: projectCwd });
  assert.deepEqual(prov.value, { theme: 'dark' });
  assert.ok(prov.managedError, 'managedError should be reported');
  assert.equal(prov.managedError.path, managedPath());
  assert.ok(typeof prov.managedError.message === 'string' && prov.managedError.message.length > 0);

  // Strict reader fails closed with a typed error.
  assert.throws(
    () => k.resolveKhySettingsStrict({ cwd: projectCwd }),
    (err) => {
      assert.ok(err instanceof k.KhySettingsManagedError);
      assert.equal(err.name, 'KhySettingsManagedError');
      assert.equal(err.code, 'KHY_MANAGED_SETTINGS_INVALID');
      assert.equal(err.managedPath, managedPath());
      return true;
    },
  );
});

test('invalid user layer does not affect default startup (and strict does not throw)', () => {
  const k = freshModule();
  fs.writeFileSync(userFile(), '{ this is not json', 'utf8'); // malformed user layer
  writeManagedRaw(JSON.stringify({ telemetry: false }));

  // Default startup stays healthy: user error ignored, managed still applies.
  assert.doesNotThrow(() => k.resolveKhySettings({ cwd: projectCwd }));
  assert.deepEqual(k.resolveKhySettings({ cwd: projectCwd }), { telemetry: false });

  // Strict only guards the managed layer, so a broken user file never throws.
  assert.deepEqual(k.resolveKhySettingsStrict({ cwd: projectCwd }), { telemetry: false });

  const prov = k.resolveKhySettingsWithProvenance({ cwd: projectCwd });
  assert.equal(prov.managedError, null);
});

test('valid managed file is unchanged under both default and strict readers', () => {
  const k = freshModule();
  fs.writeFileSync(userFile(), JSON.stringify({ theme: 'dark', telemetry: true }), 'utf8');
  writeManagedRaw(JSON.stringify({ telemetry: false }));

  const expected = { theme: 'dark', telemetry: false };
  assert.deepEqual(k.resolveKhySettings({ cwd: projectCwd }), expected);
  assert.deepEqual(k.resolveKhySettingsStrict({ cwd: projectCwd }), expected);

  const prov = k.resolveKhySettingsWithProvenance({ cwd: projectCwd });
  assert.deepEqual(prov.value, expected);
  assert.equal(prov.managedError, null);
  assert.equal(prov.sources.telemetry, 'managed');
});

test('non-object managed JSON stays fail-closed after a default read warms the cache', () => {
  const k = freshModule();
  fs.writeFileSync(userFile(), JSON.stringify({ theme: 'dark' }), 'utf8');
  writeManagedRaw('[1,2,3]'); // valid JSON, but not a settings object

  // A non-strict read first: it treats the file as absent and caches that.
  assert.deepEqual(k.resolveKhySettings({ cwd: projectCwd }), { theme: 'dark' });

  // The warm cache must not hide the invalid managed layer from strict readers.
  assert.throws(
    () => k.resolveKhySettingsStrict({ cwd: projectCwd }),
    (err) => err instanceof k.KhySettingsManagedError,
  );
  assert.ok(k.resolveKhySettingsWithProvenance({ cwd: projectCwd }).managedError);
});

test('absent managed file never throws in strict mode', () => {
  const k = freshModule();
  fs.writeFileSync(userFile(), JSON.stringify({ theme: 'dark' }), 'utf8');
  // Point at a path that does not exist.
  process.env.KHY_MANAGED_SETTINGS = path.join(tmp, 'no-such-managed.json');

  assert.deepEqual(k.resolveKhySettingsStrict({ cwd: projectCwd }), { theme: 'dark' });
  assert.equal(
    k.resolveKhySettingsWithProvenance({ cwd: projectCwd }).managedError,
    null,
  );
});
