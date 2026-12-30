'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-dl-runtime-'));
process.env.KHY_PROJECT_DATA_HOME = path.join(TMP, 'project');
process.env.KHY_DATA_HOME = path.join(TMP, 'data');
const dataHome = require('../../src/utils/dataHome');
dataHome._resetStorageCaches();
const runtime = require('../../src/utils/deviceLinkRuntime');

test.after(() => {
  runtime.clearDeviceLinkRuntime();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
});

test('runtime 文件统一落 getProjectDataPath(bridge, device-link-runtime.json)', () => {
  const file = runtime.runtimeFilePath();
  assert.equal(file, path.join(process.env.KHY_PROJECT_DATA_HOME, 'T1-domains', '_unsorted', 'bridge', 'device-link-runtime.json'));
  runtime.writeDeviceLinkRuntime({
    adminPort: 18793,
    wssPort: 18792,
    adminToken: 'tok-secret-abc',
    fingerprint: 'abc',
    publicKeyB64: 'pub',
    pinMatch: true,
    pid: process.pid,
    startedAt: '2026-12-23T00:00:00.000Z',
  });
  const read = runtime.readDeviceLinkRuntime();
  assert.equal(read.adminPort, 18793);
  assert.equal(read.wssPort, 18792);
  assert.equal(read.adminToken, 'tok-secret-abc');
  const conn = runtime.readAdminConnection({});
  assert.equal(conn.adminPort, 18793);
  assert.equal(conn.adminToken, 'tok-secret-abc');
  const headers = runtime.adminHeaders({ 'content-type': 'application/json' });
  assert.equal(headers['x-khy-admin-token'], 'tok-secret-abc');
  assert.equal(headers['content-type'], 'application/json');
});

test('publicRuntimeView / 公共出口不暴露 adminToken；merge 不覆盖未声明字段；clear 幂等', () => {
  runtime.writeDeviceLinkRuntime({
    adminPort: 8793,
    wssPort: 8792,
    adminToken: 'tok-secret-xyz',
    fingerprint: 'fff',
    pinMatch: false,
    pid: process.pid,
  });
  const view = runtime.publicRuntimeView();
  assert.equal(view.adminPort, 8793);
  assert.equal(view.wssPort, 8792);
  assert.equal(view.pinMatch, false);
  assert.equal(JSON.stringify(view).includes('tok-secret-xyz'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(view, 'adminToken'), false);

  const merged = runtime.mergeDeviceLinkRuntime({ wssPort: 18888 });
  assert.equal(merged.wssPort, 18888);
  assert.equal(merged.adminToken, 'tok-secret-xyz');
  assert.equal(runtime.readDeviceLinkRuntime().wssPort, 18888);

  // 写/读全程不向 stdout/stderr 打印 token
  const logs = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origErr = console.error;
  console.log = (...a) => logs.push(a.join(' '));
  console.warn = (...a) => logs.push(a.join(' '));
  console.error = (...a) => logs.push(a.join(' '));
  try {
    runtime.writeDeviceLinkRuntime({ ...runtime.readDeviceLinkRuntime(), adminToken: 'tok-never-logged' });
    runtime.readAdminConnection({});
    runtime.publicRuntimeView();
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origErr;
  }
  assert.equal(logs.join('\n').includes('tok-'), false);

  assert.equal(runtime.clearDeviceLinkRuntime(process.pid), true);
  assert.equal(runtime.readDeviceLinkRuntime(), null);
  assert.equal(runtime.clearDeviceLinkRuntime(process.pid), false);
});
