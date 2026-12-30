'use strict';

/**
 * B2.2：读取面 .env 落点护栏。与 resolveGatewayEnvPaths.dataLayout.test.js 互补：
 * 那边锁写面，这边锁读面(外置优先 / fallback 只读 / 逃生门 / 不写源码目录)。
 */

const fs = require('fs');
const assert = require('node:assert');
const test = require('node:test');
const os = require('os');
const path = require('path');

const resolveReadEnvPath = require('../src/utils/resolveReadEnvPath');
const { _resetWarnings } = resolveReadEnvPath;

const KEYS = ['KHY_ENV_FILE', 'APP_ENV', 'APP_DATA_DIR', 'APP_CONFIG_DIR', 'APP_STRICT_DATA_HOME'];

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

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-b22-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const legacy = path.join(tmp, 'legacy', '.env');
  fs.mkdirSync(path.dirname(legacy), { recursive: true });
  fs.writeFileSync(legacy, 'KHY_B22_LEGACY=1\n', 'utf8');
  return {
    legacy,
    roots: {
      APP_ENV: 'test',
      APP_DATA_DIR: path.join(tmp, 'data'),
      APP_CONFIG_DIR: path.join(tmp, 'config'),
    },
    externalEnv: path.join(tmp, 'config', 'test', '.env'),
  };
}

function captureWarnings(fn) {
  const warnings = [];
  const original = console.warn;
  console.warn = (msg) => warnings.push(String(msg));
  try {
    return { value: fn(), warnings };
  } finally {
    console.warn = original;
  }
}

test('外置优先：外置 .env 存在时返回 <APP_CONFIG_DIR>/<APP_ENV>/.env', (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.dirname(f.externalEnv), { recursive: true });
  fs.writeFileSync(f.externalEnv, 'KHY_B22_EXTERNAL=1\n', 'utf8');
  _resetWarnings();
  withEnv(f.roots, () => {
    const { value, warnings } = captureWarnings(() => resolveReadEnvPath(f.legacy));
    assert.strictEqual(value, f.externalEnv);
    assert.strictEqual(warnings.length, 0);
  });
});

test('fallback 只读：外置缺失回退旧路径并只打一次 warning', (t) => {
  const f = fixture(t);
  const before = fs.readFileSync(f.legacy);
  const statBefore = fs.statSync(f.legacy);
  _resetWarnings();
  withEnv(f.roots, () => {
    const { value, warnings } = captureWarnings(() => {
      const first = resolveReadEnvPath(f.legacy);
      resolveReadEnvPath(f.legacy);
      resolveReadEnvPath(f.legacy);
      return first;
    });
    assert.strictEqual(value, f.legacy);
    assert.strictEqual(warnings.length, 1);
    assert.match(warnings[0], /回退源码目录\(只读\)/);
    assert.match(warnings[0], /APP_STRICT|外置落点/);
    // helper 只读，不碰旧文件字节与时间戳
    assert.deepStrictEqual(fs.readFileSync(f.legacy), before);
    assert.strictEqual(fs.statSync(f.legacy).mtimeMs, statBefore.mtimeMs);
  });
});

test('APP_STRICT_DATA_HOME=0 逃生门：旧行为且无 warning', (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.dirname(f.externalEnv), { recursive: true });
  fs.writeFileSync(f.externalEnv, 'KHY_B22_EXTERNAL=1\n', 'utf8');
  _resetWarnings();
  withEnv({ ...f.roots, APP_STRICT_DATA_HOME: '0' }, () => {
    const { value, warnings } = captureWarnings(() => resolveReadEnvPath(f.legacy));
    assert.strictEqual(value, f.legacy);
    assert.strictEqual(warnings.length, 0);
  });
});

test('不写源码目录：strict 外置模式不创建也不改旧仓内 .env', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-b22-nw-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const legacy = path.join(tmp, 'legacy', '.env');
  _resetWarnings();
  withEnv(
    {
      APP_ENV: 'test',
      APP_DATA_DIR: path.join(tmp, 'data'),
      APP_CONFIG_DIR: path.join(tmp, 'config'),
    },
    () => {
      const external = path.join(tmp, 'config', 'test', '.env');
      fs.mkdirSync(path.dirname(external), { recursive: true });
      fs.writeFileSync(external, 'KHY_B22_EXTERNAL=1\n', 'utf8');
      const { value } = captureWarnings(() => resolveReadEnvPath(legacy));
      assert.strictEqual(value, external);
      assert.strictEqual(fs.existsSync(legacy), false);
    }
  );
});

test('KHY_ENV_FILE 显式覆盖优先于外置与逃生门', (t) => {
  const f = fixture(t);
  const explicit = path.join(os.tmpdir(), `khy-b22-explicit-${process.pid}.env`);
  _resetWarnings();
  withEnv({ ...f.roots, KHY_ENV_FILE: explicit }, () => {
    const { value, warnings } = captureWarnings(() => resolveReadEnvPath(f.legacy));
    assert.strictEqual(value, path.resolve(explicit));
    assert.strictEqual(warnings.length, 0);
  });
});

test('未注入 APP_*：保持旧路径且无 warning', (t) => {
  const f = fixture(t);
  _resetWarnings();
  withEnv({}, () => {
    const { value, warnings } = captureWarnings(() => resolveReadEnvPath(f.legacy));
    assert.strictEqual(value, f.legacy);
    assert.strictEqual(warnings.length, 0);
  });
});
