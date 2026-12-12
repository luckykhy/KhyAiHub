'use strict';

/**
 * sharedGatewayAccess.test.js — 「进程外前端共用网关」的解析层测试（node:test）。
 *
 * 只验证可离线判定的三件事：树解析、.env 注入语义、实例面存在。
 * 不打真网络 —— generate() 的渠道级联属 aiGateway 自身职责，另有其测试覆盖。
 */

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const shared = require('./sharedGatewayAccess');

test('resolveOsRoot：从本文件所在目录上溯能找到仓库根（含 aiGateway 入口）', () => {
  const root = shared.resolveOsRoot(__dirname);
  assert.ok(root, '未找到 khy-os 根');
  assert.ok(
    fs.statSync(path.join(root, 'runtime', 'node', 'backend', 'src', 'services', 'gateway', 'aiGateway.js')).isFile(),
    '根目录缺 aiGateway.js'
  );
});

test('resolveOsRoot：KHY_OS_DIR 显式覆盖优先', () => {
  const root = shared.resolveOsRoot(__dirname);
  const prev = process.env.KHY_OS_DIR;
  process.env.KHY_OS_DIR = root;
  try {
    assert.strictEqual(shared.resolveOsRoot(os.tmpdir()), root);
  } finally {
    if (prev === undefined) delete process.env.KHY_OS_DIR;
    else process.env.KHY_OS_DIR = prev;
  }
});

test('resolveOsRoot：树外目录（temp）→ 空串，交调用方降级', () => {
  const prevDir = process.env.KHY_OS_DIR;
  const prevRoot = process.env.KHY_OS_ROOT;
  delete process.env.KHY_OS_DIR;
  delete process.env.KHY_OS_ROOT;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-shared-gw-'));
  try {
    assert.strictEqual(shared.resolveOsRoot(tmp), '');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    if (prevDir !== undefined) process.env.KHY_OS_DIR = prevDir;
    if (prevRoot !== undefined) process.env.KHY_OS_ROOT = prevRoot;
  }
});

test('loadGatewayEnv：缺 .env → missing=true，不抛', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-shared-gw-'));
  try {
    const out = shared.loadGatewayEnv(tmp);
    assert.strictEqual(out.missing, true);
    assert.strictEqual(out.loaded, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('loadGatewayEnv：不覆盖已存在 env，去引号，普通行生效', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-shared-gw-'));
  const envDir = path.join(tmp, 'runtime', 'node', 'backend');
  fs.mkdirSync(envDir, { recursive: true });
  fs.writeFileSync(path.join(envDir, '.env'), [
    '# comment',
    'KHY_TEST_SHARED_GW_KEEP=from_file',
    'KHY_TEST_SHARED_GW_NEW="quoted value"',
    '',
  ].join('\n'));
  const prevKeep = process.env.KHY_TEST_SHARED_GW_KEEP;
  process.env.KHY_TEST_SHARED_GW_KEEP = 'from_env';
  try {
    const before = process.env.KHY_TEST_SHARED_GW_NEW;
    const out = shared.loadGatewayEnv(tmp);
    assert.strictEqual(out.missing, false);
    assert.strictEqual(process.env.KHY_TEST_SHARED_GW_KEEP, 'from_env', '不得覆盖已存在变量');
    assert.strictEqual(process.env.KHY_TEST_SHARED_GW_NEW, 'quoted value');
    assert.strictEqual(out.loaded, 1, '只注入新变量');
    if (before === undefined) delete process.env.KHY_TEST_SHARED_GW_NEW;
    else process.env.KHY_TEST_SHARED_GW_NEW = before;
  } finally {
    if (prevKeep === undefined) delete process.env.KHY_TEST_SHARED_GW_KEEP;
    else process.env.KHY_TEST_SHARED_GW_KEEP = prevKeep;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('getSharedGateway：返回与终端同源的实例（有 generate/init 面）', () => {
  const gateway = shared.getSharedGateway(__dirname);
  assert.strictEqual(typeof gateway.generate, 'function');
  assert.strictEqual(typeof gateway.init, 'function', 'aiGateway 懒初始化入口应存在');
});
