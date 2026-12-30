'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataHome = require('../../src/utils/dataHome');
const host = require('../../src/services/crossPlatform/ws/deviceLinkHost');
const wssMod = require('../../src/services/crossPlatform/ws/deviceLinkWss');
const auth = require('../../src/services/crossPlatform/ws/deviceSignatureAuth');
const certFixtureHelper = require('./deviceLinkCertFixture');
const { DEVICE_LINK_CERT_FINGERPRINT_PIN: PIN } = require('../../src/constants/serviceDefaults');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-dl-host-'));
const ENV_KEYS = [
  'KHY_DEVICE_LINK_DATA_DIR', 'KHY_DEVICE_LINK_MIGRATE_FROM', 'KHY_DEVICE_LINK_LEGACY_DIR',
  'KHY_DEVICE_LINK_CERT_DIR', 'KHY_DEVICE_LINK_REGISTRY_FILE', 'KHY_DEVICE_LINK_ALLOW_NEW_CERT',
  'ALLOW_NEW_CERT', 'KHY_PROJECT_DATA_HOME', 'KHY_DATA_HOME', 'KHY_OS_ROOT',
  'KHY_PORTABLE_ROOT', 'KHYQUANT_PORTABLE_ROOT', 'KHY_DEVICE_LINK_AUTOSTART',
];

function withEnv(env, fn) {
  const saved = {};
  for (const key of ENV_KEYS) {
    saved[key] = Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined;
    delete process.env[key];
  }
  for (const [k, v] of Object.entries(env || {})) {
    if (v !== undefined && v !== null) process.env[k] = String(v);
  }
  dataHome._resetStorageCaches();
  auth.setRegistry(null);
  host.resetDeviceLinkHostForTest();
  try {
    return fn();
  } finally {
    host.resetDeviceLinkHostForTest();
    auth.setRegistry(null);
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    dataHome._resetStorageCaches();
  }
}

function makeCertFixture(name, { devices = null } = {}) {
  return certFixtureHelper.writeTestCertFixture(path.join(TMP, name), { registryDevices: devices });
}

function makeMetaOnlyFixture(name, { fingerprint = PIN } = {}) {
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'device-link-cert-meta.json'), JSON.stringify({ v: 1, fingerprint }));
  return dir;
}

function fixturePaths(dir) {
  return {
    ok: true,
    source: 'env-data-dir',
    dataDir: dir,
    certDir: dir,
    registryFile: path.join(dir, 'device-keys.json'),
    fingerprint: certFixtureHelper.TEST_CERT_FINGERPRINT,
    pin: PIN,
    pinMatch: true,
    pin_match: true,
    generated: false,
    warnings: [],
  };
}

function freshProject(name) {
  const root = path.join(TMP, name);
  const projectHome = path.join(root, 'project');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(projectHome, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  return { projectHome, dataDir };
}

function installFakeStart(handler) {
  const original = wssMod.startDeviceLinkServer;
  const calls = [];
  wssMod.startDeviceLinkServer = (opts) => {
    calls.push(opts);
    if (handler) return handler(opts);
    const fake = {
      ok: true,
      closeCalls: 0,
      ready: Promise.resolve({ bound: true, wssPort: 8792, adminPort: 8793 }),
      getActiveClientCount: () => 2,
      getClientCount: () => 2,
      close() { this.closeCalls += 1; },
      state: { devices: new Map() },
    };
    return fake;
  };
  return { calls, restore: () => { wssMod.startDeviceLinkServer = original; } };
}

test('server 与 daemonEntry 都把设备链路宿主接入产品启动链', () => {
  const serverSource = fs.readFileSync(path.resolve(__dirname, '../../server.js'), 'utf8');
  const daemonSource = fs.readFileSync(path.resolve(__dirname, '../../src/services/daemonEntry.js'), 'utf8');
  assert.match(serverSource, /prepareSharedRegistry\(\)/);
  assert.match(serverSource, /startDeviceLinkHost\(/);
  assert.match(daemonSource, /prepareSharedRegistry\(\)/);
  assert.match(daemonSource, /startDeviceLinkHost\(/);
});

test.after(() => {
  auth.setRegistry(null);
  host.resetDeviceLinkHostForTest();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
});

test('AUTOSTART=0 时 host 跳过启动（恢复旧行为）', () => {
  const fake = installFakeStart();
  try {
    withEnv({ KHY_DEVICE_LINK_AUTOSTART: '0' }, () => {
      const r = host.startDeviceLinkHost({ env: process.env });
      assert.equal(r.ok, true);
      assert.equal(r.skipped, true);
      assert.equal(r.reason, 'autostart_disabled');
      assert.equal(r.autostartEnabled, false);
      assert.equal(fake.calls.length, 0);
      assert.equal(host.getActiveClientCount(), 0);
    });
  } finally {
    fake.restore();
  }
});

test('证书缺失：fail-soft 返回 cert_missing，不调 startDeviceLinkServer', () => {
  const { projectHome, dataDir } = freshProject('no-cert');
  const dataFixture = path.join(TMP, 'empty-data-dir');
  fs.mkdirSync(dataFixture, { recursive: true });
  const fake = installFakeStart();
  try {
    withEnv({
      KHY_DEVICE_LINK_DATA_DIR: dataFixture,
      KHY_PROJECT_DATA_HOME: projectHome,
      KHY_DATA_HOME: dataDir,
    }, () => {
      const r = host.startDeviceLinkHost({ env: process.env });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'cert_missing');
      assert.equal(fake.calls.length, 0);
      assert.match(r.guidance, /ALLOW_NEW_CERT/);
    });
  } finally {
    fake.restore();
  }
});

test('证书指纹 != PIN：fail-soft 返回 cert_pin_mismatch，不启动 WSS', () => {
  const fixture = makeCertFixture('mismatch');
  const { projectHome, dataDir } = freshProject('mismatch-proj');
  const fake = installFakeStart();
  try {
    withEnv({
      KHY_DEVICE_LINK_DATA_DIR: fixture,
      KHY_PROJECT_DATA_HOME: projectHome,
      KHY_DATA_HOME: dataDir,
    }, () => {
      const r = host.startDeviceLinkHost({ env: process.env });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'cert_pin_mismatch');
      assert.equal(r.pinMatch, false);
      assert.equal(fake.calls.length, 0);
    });
  } finally {
    fake.restore();
  }
});

test('只剩 meta（PEM/P12 缺失）：host 拒 cert_missing，不启动 WSS', () => {
  const fixture = makeMetaOnlyFixture('meta-only', { fingerprint: PIN });
  const { projectHome, dataDir } = freshProject('meta-only-proj');
  const fake = installFakeStart();
  try {
    withEnv({
      KHY_DEVICE_LINK_DATA_DIR: fixture,
      KHY_PROJECT_DATA_HOME: projectHome,
      KHY_DATA_HOME: dataDir,
    }, () => {
      const r = host.startDeviceLinkHost({ env: process.env });
      assert.equal(r.ok, false, JSON.stringify(r));
      assert.equal(r.code, 'cert_missing');
      assert.equal(r.pinMatch, false);
      assert.equal(fake.calls.length, 0);
      assert.match(r.message, /不完整/);
    });
  } finally {
    fake.restore();
  }
});

test('fake startServer：走共享登记表（不传 registryFile/maxDevices），兼容句柄字段与计数/关闭', async () => {
  const devices = Array.from({ length: 4 }, (_, i) => ({
    deviceId: `aaaaaaaaaaaaaaa${i}`, publicKey: `k${i}`, userId: 'local',
  }));
  const fixture = makeCertFixture('shared', { devices });
  const { projectHome, dataDir } = freshProject('shared-proj');
  const fake = installFakeStart();
  let started = null;
  try {
    await new Promise((resolve, reject) => {
      withEnv({
        KHY_DEVICE_LINK_DATA_DIR: fixture,
        KHY_PROJECT_DATA_HOME: projectHome,
        KHY_DATA_HOME: dataDir,
      }, () => {
        started = host.startDeviceLinkHost({ env: process.env, paths: fixturePaths(fixture) });
        assert.equal(started.ok, true, JSON.stringify(started));
        assert.equal(fake.calls.length, 1);
        const opts = fake.calls[0];
        assert.equal(opts.certDir, fixture);
        assert.equal(opts.pinMatch, true);
        assert.equal(Object.prototype.hasOwnProperty.call(opts, 'registryFile'), false);
        assert.equal(Object.prototype.hasOwnProperty.call(opts, 'maxDevices'), false);
        assert.equal(started.pinMatch, true);
        assert.equal(started.source, 'env-data-dir');
        assert.equal(started.paths.registryFile, path.join(fixture, 'device-keys.json'));
        assert.equal(host.getActiveClientCount(), 2);
        assert.equal(auth.getRegistry().list().length, 4, '共享登记表应加载该成对 registryFile 的 4 台');
        const handle = started;
        started.ready.then((ports) => {
          assert.equal(ports.bound, true);
          handle.close();
          assert.equal(host.getActiveClientCount(), 0);
          assert.equal(host.getDeviceLinkHost(), null);
          resolve();
        }).catch(reject);
      });
    });
  } finally {
    fake.restore();
  }
});

test('ALLOW_NEW_CERT=1：生成证书但 pin_match=false 并带警告，仍启动', () => {
  const fixture = path.join(TMP, 'new-cert-dir');
  fs.mkdirSync(fixture, { recursive: true });
  const { projectHome, dataDir } = freshProject('new-cert-proj');
  const fake = installFakeStart();
  const originalEnsure = wssMod.ensureDeviceLinkCert;
  const warnings = [];
  wssMod.ensureDeviceLinkCert = () => ({ fingerprint: 'b'.repeat(64), generated: true });
  try {
    withEnv({
      KHY_DEVICE_LINK_DATA_DIR: fixture,
      KHY_DEVICE_LINK_ALLOW_NEW_CERT: '1',
      KHY_PROJECT_DATA_HOME: projectHome,
      KHY_DATA_HOME: dataDir,
    }, () => {
      const r = host.startDeviceLinkHost({ env: process.env, warn: (m) => warnings.push(m) });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.pinMatch, false);
      assert.equal(r.generatedCert, true);
      assert.equal(fake.calls.length, 1);
      assert.equal(fake.calls[0].pinMatch, false);
      assert.ok(warnings.some((w) => /pin/.test(w)));
    });
  } finally {
    wssMod.ensureDeviceLinkCert = originalEnsure;
    fake.restore();
  }
});

test('keytool 失败 / startServer 抛错都 fail-soft，不把主进程带崩', () => {
  const fixture = path.join(TMP, 'fail-cert-dir');
  fs.mkdirSync(fixture, { recursive: true });
  const { projectHome, dataDir } = freshProject('fail-proj');
  const fake = installFakeStart(() => { throw new Error('start boom'); });
  const originalEnsure = wssMod.ensureDeviceLinkCert;
  try {
    wssMod.ensureDeviceLinkCert = () => { throw new Error('keytool 未找到'); };
    withEnv({
      KHY_DEVICE_LINK_DATA_DIR: fixture,
      KHY_DEVICE_LINK_ALLOW_NEW_CERT: '1',
      KHY_PROJECT_DATA_HOME: projectHome,
      KHY_DATA_HOME: dataDir,
    }, () => {
      const r = host.startDeviceLinkHost({ env: process.env });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'cert_generation_failed');
      assert.equal(fake.calls.length, 0);
    });

    wssMod.ensureDeviceLinkCert = originalEnsure;
    const certFixture = makeCertFixture('boom');
    withEnv({
      KHY_DEVICE_LINK_DATA_DIR: certFixture,
      KHY_PROJECT_DATA_HOME: projectHome,
      KHY_DATA_HOME: dataDir,
    }, () => {
      const r = host.startDeviceLinkHost({ env: process.env, paths: fixturePaths(certFixture) });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'start_failed');
      assert.equal(fake.calls.length, 1);
    });
  } finally {
    wssMod.ensureDeviceLinkCert = originalEnsure;
    fake.restore();
  }
});

test('WSS 绑定失败：ready 后 handle.ok=false，不启动发现并告警', async () => {
  const fixture = makeCertFixture('bind-fail');
  const warnings = [];
  const original = wssMod.startDeviceLinkServer;
  wssMod.startDeviceLinkServer = () => ({
    ok: true,
    ready: Promise.resolve({
      bound: false,
      wssPort: null,
      adminPort: 18793,
      code: 'wss_bind_failed',
      message: '出向链路 WSS 端口绑定失败：无可用端口',
    }),
    closeCalls: 0,
    close() { this.closeCalls += 1; },
    getActiveClientCount: () => 0,
    getClientCount: () => 0,
    state: { devices: new Map() },
    actualPorts: { wssPort: null, adminPort: 18793 },
  });
  try {
    auth.setRegistry(null);
    host.resetDeviceLinkHostForTest();
    const handle = host.startDeviceLinkHost({
      env: { KHY_DEVICE_LINK_AUTOSTART: '1', KHY_DEVICE_LINK_DISCOVERY: '1' },
      paths: fixturePaths(fixture),
      warn: (m) => warnings.push(m),
    });
    assert.equal(handle.ok, true);
    await handle.ready;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(handle.ok, false);
    assert.equal(handle.code, 'wss_bind_failed');
    assert.equal(handle.discovery, null);
    assert.equal(host.getDiscoverySummary().running, false);
    assert.ok(warnings.some((w) => /WSS/.test(w) && /未监听/.test(w)), warnings.join('\n'));
    assert.ok(warnings.some((w) => /局域网发现未启动/.test(w)), warnings.join('\n'));
    handle.close();
  } finally {
    wssMod.startDeviceLinkServer = original;
    host.resetDeviceLinkHostForTest();
    auth.setRegistry(null);
  }
});
