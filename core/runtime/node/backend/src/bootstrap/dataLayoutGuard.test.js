'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { run } = require('./dataLayoutGuard');

function fixture(t, overrides = {}) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-layout-guard-'));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const env = {
    APP_ENV: 'dev',
    APP_DATA_DIR: path.join(tempRoot, 'data'),
    APP_CONFIG_DIR: path.join(tempRoot, 'config'),
    APP_STRICT_DATA_HOME: '1',
    ...overrides,
  };
  return { tempRoot, env, sourceRoot: path.join(tempRoot, 'repo') };
}

test('missing APP_DATA_DIR / APP_CONFIG_DIR fails fast with code and hint', (t) => {
  const { env, sourceRoot } = fixture(t);
  delete env.APP_DATA_DIR;
  assert.throws(
    () => run({ env, sourceRoot }),
    (e) => e.code === 'DATA_DIR_NOT_INJECTED' && /APP_DATA_DIR/.test(e.message)
  );
  env.APP_DATA_DIR = path.join(env.APP_CONFIG_DIR, '..', 'data');
  delete env.APP_CONFIG_DIR;
  assert.throws(
    () => run({ env, sourceRoot }),
    (e) => e.code === 'DATA_DIR_NOT_INJECTED' && /APP_CONFIG_DIR/.test(e.message)
  );
});

test('DATA_DIR_INSIDE_SOURCE is rejected for both roots', (t) => {
  const { env, sourceRoot } = fixture(t);
  env.APP_DATA_DIR = path.join(sourceRoot, 'in-repo-data');
  assert.throws(
    () => run({ env, sourceRoot }),
    (e) => e.code === 'DATA_DIR_INSIDE_SOURCE'
  );
});

test('successful run initializes roots and backwrites legacy KHY_* variables', (t) => {
  const { env, sourceRoot } = fixture(t);
  const res = run({ env, sourceRoot });
  assert.equal(res.degraded, undefined);
  assert.equal(env.KHY_DATA_HOME, res.paths.root);
  assert.equal(env.KHY_PROJECT_DATA_HOME, res.paths.root);
  assert.equal(env.KHY_ARCHIVE_HOME, res.paths.resolve('T3-archives'));
  assert.equal(env.KHY_TRANSIENT_HOME, res.paths.resolve('T4-transient'));
  assert.equal(env.KHY_CACHE_HOME, res.paths.resolve('cache'));
  assert.equal(env.KHY_LOG_HOME, res.paths.resolve('logs'));
  assert.equal(env.KHY_TEMP_HOME, res.paths.resolve('tmp'));
  assert.equal(fs.statSync(res.paths.secretsDir).isDirectory(), true);
  assert.equal(res.paths.secretsDir, path.join(res.paths.configDir, 'secrets'));
});

test('APP_STRICT_DATA_HOME=0 degrades to warning without backwriting legacy vars', (t) => {
  const { env, sourceRoot } = fixture(t, { APP_STRICT_DATA_HOME: '0' });
  for (const key of [
    'APP_DATA_DIR',
    'APP_CONFIG_DIR',
    'APP_SECRETS_DIR',
    'APP_LOG_DIR',
    'APP_TMP_DIR',
    'APP_ARCHIVE_DIR',
    'APP_TRANSIENT_DIR',
  ]) {
    delete env[key];
  }
  const warnings = [];
  const res = run({ env, sourceRoot, warn: (m) => warnings.push(m) });
  assert.equal(res.degraded, true);
  assert.equal(res.error.code, 'DATA_DIR_NOT_INJECTED');
  assert.equal(env.KHY_DATA_HOME, undefined);
  assert.equal(warnings.length, 1);
});

test('CLI flags are injected before config resolution and are not validated by applyCliArgs', (t) => {
  const { env, sourceRoot, tempRoot } = fixture(t);
  const flagData = path.join(tempRoot, 'flag-data');
  const argv = [
    '--env',
    'prod',
    '--data-dir',
    flagData,
    '--config-dir',
    path.join(tempRoot, 'flag-config'),
  ];
  const res = run({ env, sourceRoot, argv });
  assert.equal(env.APP_ENV, 'prod');
  assert.equal(env.APP_DATA_DIR, flagData);
  assert.equal(res.paths.root, path.join(flagData, 'prod'));
});

test('injected external log and archive roots are honored and never duplicate APP_ENV', (t) => {
  const { env, sourceRoot, tempRoot } = fixture(t);
  env.APP_LOG_DIR = path.join(tempRoot, 'ext-logs');
  env.APP_ARCHIVE_DIR = path.join(tempRoot, 'ext-archive');
  const res = run({ env, sourceRoot });
  assert.equal(res.paths.resolve('logs'), path.resolve(env.APP_LOG_DIR));
  assert.equal(
    res.paths.resolve('audit-trajectory'),
    path.join(env.APP_ARCHIVE_DIR, 'audit-trajectory')
  );
  assert.equal(env.KHY_LOG_HOME, path.resolve(env.APP_LOG_DIR));
});
