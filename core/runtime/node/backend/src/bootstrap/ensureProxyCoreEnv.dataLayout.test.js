'use strict';

const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { ensureProxyCoreEnv, _overlayPath, _setDeps, FLAG } = require('./ensureProxyCoreEnv');

function withExternalEnv(t, envOverrides) {
  const keys = ['APP_ENV', 'APP_DATA_DIR', 'APP_CONFIG_DIR', 'APP_STRICT_DATA_HOME'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

function fakeWriter() {
  const writes = [];
  const restore = _setDeps({
    fs: {
      readFileSync() {
        const e = new Error('ENOENT');
        e.code = 'ENOENT';
        throw e;
      },
    },
    writeEnvMap: (envMap, options) => writes.push({ envMap, options }),
  });
  return { writes, restore };
}

test('external mode seeds overlay into APP_CONFIG_DIR/<APP_ENV>/.env, never APP_DATA_DIR', (t) => {
  const base = path.join(os.tmpdir(), 'khy-overlay-test');
  const configDir = path.join(base, 'config');
  const dataDir = path.join(base, 'data');
  withExternalEnv(t, {
    APP_ENV: 'dev',
    APP_DATA_DIR: dataDir,
    APP_CONFIG_DIR: configDir,
    APP_STRICT_DATA_HOME: undefined,
  });

  const expected = path.join(configDir, 'dev', '.env');
  assert.equal(_overlayPath(), expected);
  assert.notEqual(_overlayPath(), path.join(dataDir, 'dev', '.env'));

  const h = fakeWriter();
  t.after(h.restore);
  const r = ensureProxyCoreEnv({ env: {} });
  assert.equal(r.action, 'seeded');
  assert.equal(r.path, expected);
  assert.equal(h.writes.length, 1);
  assert.deepEqual(h.writes[0].envMap, { [FLAG]: '1' });
  assert.equal(h.writes[0].options.envPath, expected);
});

test('external mode respects APP_ENV=test isolation', (t) => {
  const base = path.join(os.tmpdir(), 'khy-overlay-test');
  const configDir = path.join(base, 'config');
  withExternalEnv(t, {
    APP_ENV: 'test',
    APP_DATA_DIR: path.join(base, 'data'),
    APP_CONFIG_DIR: configDir,
    APP_STRICT_DATA_HOME: undefined,
  });
  assert.equal(_overlayPath(), path.join(configDir, 'test', '.env'));
});
