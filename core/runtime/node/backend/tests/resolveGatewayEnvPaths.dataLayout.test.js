'use strict';

/**
 * 数据与源码分离 B2.1：锁 gateway .env 写手的外置落点、逃生门回退与「不写源码目录」。
 * 与 resolveGatewayEnvPaths.test.js 的 legacy 口径互补，不重复覆盖 KHY_ENV_FILE 分支。
 */

const fs = require('fs');
const assert = require('node:assert');
const test = require('node:test');
const os = require('os');
const path = require('path');

const gatewayEnvFile = require('../src/services/gatewayEnvFile');
const resolveGatewayEnvPaths = require('../src/utils/resolveGatewayEnvPaths');

const LEGACY_CANONICAL = path.resolve(__dirname, '..', '.env');
const LEGACY_MIRROR = path.resolve(__dirname, '..', '..', '.env');
const KEYS = [
  'KHY_ENV_FILE',
  'KHY_ENV_SYNC_ROOT',
  'APP_ENV',
  'APP_DATA_DIR',
  'APP_CONFIG_DIR',
  'APP_STRICT_DATA_HOME',
];

function withEnv(patch, fn) {
  const saved = {};
  for (const k of KEYS) saved[k] = process.env[k];
  for (const k of KEYS) delete process.env[k];
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined) process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

function externalRoots(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-b21-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  return {
    APP_ENV: 'test',
    APP_DATA_DIR: path.join(tmp, 'data'),
    APP_CONFIG_DIR: path.join(tmp, 'config'),
  };
}

test('外置模式：canonical = <APP_CONFIG_DIR>/<APP_ENV>/.env 且不追加仓内 mirror', (t) => {
  const roots = externalRoots(t);
  withEnv(roots, () => {
    const { canonicalPath, targets } = resolveGatewayEnvPaths();
    assert.strictEqual(canonicalPath, path.join(roots.APP_CONFIG_DIR, 'test', '.env'));
    assert.deepStrictEqual(targets, [canonicalPath]);
    assert.ok(!targets.includes(LEGACY_CANONICAL));
    assert.ok(!targets.includes(LEGACY_MIRROR));
  });
});

test('APP_STRICT_DATA_HOME=0 逃生门：回退旧路径并打 warning', (t) => {
  const roots = externalRoots(t);
  const warnings = [];
  const original = console.warn;
  console.warn = (msg) => warnings.push(String(msg));
  try {
    withEnv({ ...roots, APP_STRICT_DATA_HOME: '0' }, () => {
      const { canonicalPath, targets } = resolveGatewayEnvPaths();
      assert.strictEqual(canonicalPath, LEGACY_CANONICAL);
      assert.strictEqual(targets[0], canonicalPath);
      assert.ok(warnings.some((w) => w.includes('APP_STRICT_DATA_HOME=0')));
    });
  } finally {
    console.warn = original;
  }
});

test('KHY_ENV_FILE 显式覆盖仍优先于外置落点', (t) => {
  const roots = externalRoots(t);
  const explicit = path.join(os.tmpdir(), `khy-b21-explicit-${process.pid}.env`);
  withEnv({ ...roots, KHY_ENV_FILE: explicit, KHY_ENV_SYNC_ROOT: 'false' }, () => {
    const { canonicalPath, targets } = resolveGatewayEnvPaths();
    assert.strictEqual(canonicalPath, path.resolve(explicit));
    assert.deepStrictEqual(targets, [canonicalPath]);
  });
});

test('写手不写源码目录：只落外置 .env', (t) => {
  const roots = externalRoots(t);
  const before = {
    canonical: fs.existsSync(LEGACY_CANONICAL) ? fs.readFileSync(LEGACY_CANONICAL, 'utf8') : null,
    mirror: fs.existsSync(LEGACY_MIRROR) ? fs.readFileSync(LEGACY_MIRROR, 'utf8') : null,
  };
  withEnv(roots, () => {
    gatewayEnvFile.writeEnvMap({ KHY_B21_PROBE: '1' });
    try {
      const external = path.join(roots.APP_CONFIG_DIR, 'test', '.env');
      assert.match(fs.readFileSync(external, 'utf8'), /KHY_B21_PROBE=1/);
      const afterCanonical = fs.existsSync(LEGACY_CANONICAL)
        ? fs.readFileSync(LEGACY_CANONICAL, 'utf8')
        : null;
      const afterMirror = fs.existsSync(LEGACY_MIRROR)
        ? fs.readFileSync(LEGACY_MIRROR, 'utf8')
        : null;
      assert.strictEqual(afterCanonical, before.canonical);
      assert.strictEqual(afterMirror, before.mirror);
    } finally {
      delete process.env.KHY_B21_PROBE;
    }
  });
});
