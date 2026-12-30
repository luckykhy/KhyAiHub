'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataHome = require('../../src/utils/dataHome');
const paths = require('../../src/services/crossPlatform/ws/deviceLinkPaths');
const wssMod = require('../../src/services/crossPlatform/ws/deviceLinkWss');
const certFixture = require('./deviceLinkCertFixture');

const {
  DEVICE_LINK_CERT_FINGERPRINT_PIN: PIN,
  resolveDeviceLinkPaths,
  legacyDeviceLinkDir,
  REGISTRY_FILENAME,
} = paths;
const TEST_PIN = certFixture.TEST_CERT_FINGERPRINT;

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-dl-paths-'));
const ENV_KEYS = [
  'KHY_DEVICE_LINK_DATA_DIR',
  'KHY_DEVICE_LINK_MIGRATE_FROM',
  'KHY_DEVICE_LINK_LEGACY_DIR',
  'KHY_DEVICE_LINK_CERT_DIR',
  'KHY_DEVICE_LINK_REGISTRY_FILE',
  'KHY_DEVICE_LINK_KEYS_FILE',
  'KHY_DEVICE_LINK_ALLOW_NEW_CERT',
  'ALLOW_NEW_CERT',
  'KHY_PROJECT_DATA_HOME',
  'KHY_DATA_HOME',
  'KHY_OS_ROOT',
  'KHY_PORTABLE_ROOT',
  'KHYQUANT_PORTABLE_ROOT',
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
  try {
    return fn();
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    dataHome._resetStorageCaches();
  }
}

function resolveWithTestPin() {
  return resolveDeviceLinkPaths(process.env, { pin: TEST_PIN });
}

function makeMetaOnlyFixture(name, { fingerprint = PIN, passphrase = 'test-pass' } = {}) {
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'device-link-cert-meta.json'),
    JSON.stringify({ v: 1, fingerprint, passphrase }, null, 2),
  );
  return dir;
}

function writeCertFixture(name, { registryDevices = null } = {}) {
  return certFixture.writeTestCertFixture(path.join(TMP, name), { registryDevices });
}

function freshProject(name) {
  const root = path.join(TMP, name);
  fs.mkdirSync(root, { recursive: true });
  const projectHome = path.join(root, 'project');
  fs.mkdirSync(projectHome, { recursive: true });
  const dataHomeDir = path.join(root, 'data');
  fs.mkdirSync(dataHomeDir, { recursive: true });
  return { root, projectHome, dataHomeDir };
}

test.after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
});

test('legacy 夹具（完整证书 + 4 台 userId=local 登记）整对复用', () => {
  const devices = Array.from({ length: 4 }, (_, i) => ({
    deviceId: `aaaaaaaaaaaaaaa${i}`,
    publicKey: `key${i}`,
    userId: 'local',
    platform: 'android',
    deviceName: `phone-${i}`,
  }));
  const fixture = writeCertFixture('legacy-fixture', { registryDevices: devices });
  const { projectHome, dataHomeDir } = freshProject('p-legacy');
  withEnv({
    KHY_DEVICE_LINK_LEGACY_DIR: fixture,
    KHY_PROJECT_DATA_HOME: projectHome,
    KHY_DATA_HOME: dataHomeDir,
  }, () => {
    const r = resolveWithTestPin();
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.source, 'legacy-portable');
    assert.equal(r.dataDir, fixture);
    assert.equal(r.certDir, fixture);
    assert.equal(r.registryFile, path.join(fixture, REGISTRY_FILENAME));
    assert.equal(r.fingerprint, TEST_PIN);
    assert.equal(r.pinMatch, true);
    const reg = JSON.parse(fs.readFileSync(r.registryFile, 'utf8'));
    assert.equal(reg.devices.length, 4);
    assert.ok(reg.devices.every((d) => d.userId === 'local'));
  });
});

test('KHY_DEVICE_LINK_DATA_DIR 显式单一目录：证书/登记表同目录成对', () => {
  const fixture = writeCertFixture('data-dir');
  const { projectHome, dataHomeDir } = freshProject('p-datadir');
  withEnv({
    KHY_DEVICE_LINK_DATA_DIR: fixture,
    KHY_PROJECT_DATA_HOME: projectHome,
    KHY_DATA_HOME: dataHomeDir,
  }, () => {
    const r = resolveWithTestPin();
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.source, 'env-data-dir');
    assert.equal(r.dataDir, fixture);
    assert.equal(r.certDir, fixture);
    assert.equal(r.registryFile, path.join(fixture, REGISTRY_FILENAME));
    assert.equal(r.pinMatch, true);
  });
});

test('KHY_DEVICE_LINK_MIGRATE_FROM 校验 PIN 后原子复制 p12/pem/meta/登记表到项目数据家', () => {
  const source = writeCertFixture('migrate-src', {
    registryDevices: [{ deviceId: 'bbbbbbbbbbbbbbbb', publicKey: 'k', userId: 'local' }],
  });
  const { projectHome, dataHomeDir } = freshProject('p-migrate');
  withEnv({
    KHY_DEVICE_LINK_MIGRATE_FROM: source,
    KHY_PROJECT_DATA_HOME: projectHome,
    KHY_DATA_HOME: dataHomeDir,
  }, () => {
    const r = resolveWithTestPin();
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.source, 'migrate-from');
    assert.equal(r.dataDir, path.join(projectHome, 'T1-domains', '_unsorted', 'bridge', 'device-link'));
    assert.equal(r.certDir, r.dataDir);
    assert.equal(r.registryFile, path.join(r.dataDir, REGISTRY_FILENAME));
    assert.equal(r.fingerprint, TEST_PIN);
    assert.equal(r.pinMatch, true);
    for (const name of ['device-link.p12', 'device-link-cert.pem', 'device-link-cert-meta.json', REGISTRY_FILENAME]) {
      assert.ok(fs.existsSync(path.join(r.dataDir, name)), `应复制 ${name}`);
      assert.ok(fs.existsSync(path.join(source, name)), `源 ${name} 保留`);
    }
    const reg = JSON.parse(fs.readFileSync(r.registryFile, 'utf8'));
    assert.equal(reg.devices[0].deviceId, 'bbbbbbbbbbbbbbbb');
    const leftovers = fs.readdirSync(r.dataDir).filter((n) => n.includes('.tmp-'));
    assert.deepEqual(leftovers, []);
  });
});

test('KHY_DEVICE_LINK_MIGRATE_FROM 源指纹不符 PIN 时拒 cert_pin_mismatch 且不复制', () => {
  const source = writeCertFixture('migrate-bad', {
    registryDevices: [{ deviceId: 'cccccccccccccccc', publicKey: 'k', userId: 'local' }],
  });
  const { projectHome, dataHomeDir } = freshProject('p-migrate-bad');
  withEnv({
    KHY_DEVICE_LINK_MIGRATE_FROM: source,
    KHY_PROJECT_DATA_HOME: projectHome,
    KHY_DATA_HOME: dataHomeDir,
  }, () => {
    const r = resolveDeviceLinkPaths();
    assert.equal(r.ok, false);
    assert.equal(r.code, 'cert_pin_mismatch');
    const target = path.join(projectHome, 'T1-domains', '_unsorted', 'bridge', 'device-link');
    assert.equal(fs.existsSync(path.join(target, REGISTRY_FILENAME)), false);
  });
});

test('拆分配置拒 registry_cert_split（证书/登记表各指一处）', () => {
  const a = writeCertFixture('split-a');
  const b = writeCertFixture('split-b');
  freshProject('p-split');
  withEnv({
    KHY_DEVICE_LINK_DATA_DIR: a,
    KHY_DEVICE_LINK_CERT_DIR: b,
  }, () => {
    const r = resolveDeviceLinkPaths();
    assert.equal(r.ok, false);
    assert.equal(r.code, 'registry_cert_split');
  });
  withEnv({
    KHY_DEVICE_LINK_DATA_DIR: a,
    KHY_DEVICE_LINK_REGISTRY_FILE: path.join(b, REGISTRY_FILENAME),
  }, () => {
    const r = resolveDeviceLinkPaths();
    assert.equal(r.ok, false);
    assert.equal(r.code, 'registry_cert_split');
  });
  withEnv({
    KHY_DEVICE_LINK_DATA_DIR: a,
    KHY_DEVICE_LINK_REGISTRY_FILE: path.join(a, 'other-keys.json'),
  }, () => {
    const r = resolveDeviceLinkPaths();
    assert.equal(r.ok, false);
    assert.equal(r.code, 'registry_cert_split');
  });
});

test('证书指纹 != PIN 拒 cert_pin_mismatch', () => {
  const fixture = writeCertFixture('wrong-pin');
  freshProject('p-wrongpin');
  withEnv({ KHY_DEVICE_LINK_DATA_DIR: fixture }, () => {
    const r = resolveDeviceLinkPaths();
    assert.equal(r.ok, false);
    assert.equal(r.code, 'cert_pin_mismatch');
    assert.equal(r.fingerprint, TEST_PIN);
    assert.equal(r.pin, PIN);
    assert.equal(r.pinMatch, false);
  });
});

test('无证书默认 cert_missing 含交付指引，且不调 keytool/证书生成', () => {
  const { projectHome, dataHomeDir } = freshProject('p-nocert');
  const originalEnsure = wssMod.ensureDeviceLinkCert;
  let called = false;
  wssMod.ensureDeviceLinkCert = () => { called = true; throw new Error('should not be called'); };
  try {
    withEnv({
      KHY_PROJECT_DATA_HOME: projectHome,
      KHY_DATA_HOME: dataHomeDir,
    }, () => {
      const r = resolveDeviceLinkPaths();
      assert.equal(r.ok, false);
      assert.equal(r.code, 'cert_missing');
      assert.equal(called, false);
      assert.match(r.guidance, /KHY_DEVICE_LINK_MIGRATE_FROM/);
      assert.match(r.guidance, /ALLOW_NEW_CERT/);
      assert.equal(r.registryFile.endsWith(REGISTRY_FILENAME), true);
      assert.equal(r.dataDir, path.dirname(r.registryFile));
      assert.equal(r.certDir, r.dataDir);
    });
  } finally {
    wssMod.ensureDeviceLinkCert = originalEnsure;
  }
});

test('只剩 meta（PEM/P12 缺失）不得判 ok/pinMatch，返回 cert_missing', () => {
  const dir = makeMetaOnlyFixture('meta-only', { fingerprint: PIN });
  withEnv({ KHY_DEVICE_LINK_DATA_DIR: dir }, () => {
    const r = resolveDeviceLinkPaths();
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.code, 'cert_missing');
    assert.equal(r.pinMatch, false);
    assert.equal(r.pin_match, false);
    assert.equal(r.fingerprint, null);
    assert.match(r.message, /不完整/);
  });
});

test('只剩 meta 的 legacy 目录不算有证书，不判 ok', () => {
  const fixture = makeMetaOnlyFixture('legacy-meta-only', { fingerprint: PIN });
  const { projectHome, dataHomeDir } = freshProject('p-meta-only-legacy');
  withEnv({
    KHY_DEVICE_LINK_LEGACY_DIR: fixture,
    KHY_PROJECT_DATA_HOME: projectHome,
    KHY_DATA_HOME: dataHomeDir,
  }, () => {
    const r = resolveDeviceLinkPaths();
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.code, 'cert_missing');
    assert.equal(r.pinMatch, false);
  });
});

test('证书材料不完整：缺 p12 或 meta 口令均拒 cert_missing', () => {
  const noP12 = writeCertFixture('incomplete-no-p12');
  fs.unlinkSync(path.join(noP12, 'device-link.p12'));
  withEnv({ KHY_DEVICE_LINK_DATA_DIR: noP12 }, () => {
    const r = resolveWithTestPin();
    assert.equal(r.ok, false);
    assert.equal(r.code, 'cert_missing');
    assert.equal(r.pinMatch, false);
    assert.match(r.message, /device-link\.p12/);
  });

  const noPass = writeCertFixture('incomplete-no-pass');
  const metaPath = path.join(noPass, 'device-link-cert-meta.json');
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  delete meta.passphrase;
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8');
  withEnv({ KHY_DEVICE_LINK_DATA_DIR: noPass }, () => {
    const r = resolveWithTestPin();
    assert.equal(r.ok, false);
    assert.equal(r.code, 'cert_missing');
    assert.equal(r.pinMatch, false);
    assert.match(r.message, /passphrase/);
  });
});

test('ALLOW_NEW_CERT=1 生成持久证书但 pin_match=false 并警告两端同步改 pin', () => {
  const { projectHome, dataHomeDir } = freshProject('p-newcert');
  const dataDir = path.join(projectHome, 'cert');
  const originalEnsure = wssMod.ensureDeviceLinkCert;
  let calledWith = null;
  wssMod.ensureDeviceLinkCert = ({ dir }) => {
    calledWith = dir;
    return { fingerprint: 'a'.repeat(64), generated: true, passphrase: 'p' };
  };
  try {
    withEnv({
      KHY_DEVICE_LINK_DATA_DIR: dataDir,
      KHY_DEVICE_LINK_ALLOW_NEW_CERT: '1',
      KHY_PROJECT_DATA_HOME: projectHome,
      KHY_DATA_HOME: dataHomeDir,
    }, () => {
      const r = resolveDeviceLinkPaths();
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(calledWith, dataDir);
      assert.equal(r.generated, true);
      assert.equal(r.source, 'generated');
      assert.equal(r.fingerprint, 'a'.repeat(64));
      assert.equal(r.pinMatch, false);
      assert.ok(r.warnings.some((w) => /pin/.test(w) && /重建/.test(w)));
    });
  } finally {
    wssMod.ensureDeviceLinkCert = originalEnsure;
  }
});

test('ALLOW_NEW_CERT=1 但 keytool/证书生成失败时 fail-soft（不抛）', () => {
  const { projectHome, dataHomeDir } = freshProject('p-keytool-fail');
  const originalEnsure = wssMod.ensureDeviceLinkCert;
  wssMod.ensureDeviceLinkCert = () => { throw new Error('keytool 未找到'); };
  try {
    withEnv({
      KHY_PROJECT_DATA_HOME: projectHome,
      KHY_DATA_HOME: dataHomeDir,
      ALLOW_NEW_CERT: '1',
    }, () => {
      const r = resolveDeviceLinkPaths();
      assert.equal(r.ok, false);
      assert.equal(r.code, 'cert_generation_failed');
      assert.match(r.message, /keytool/);
      assert.equal(r.pinMatch, false);
    });
  } finally {
    wssMod.ensureDeviceLinkCert = originalEnsure;
  }
});

test('KHY_OS_ROOT / KHY_PROJECT_DATA_HOME 变化：便携条件才认 legacy 目录', () => {
  const root = path.join(TMP, 'portable-root');
  const projectHome = path.join(root, 'works', 'data', 'khy');
  fs.mkdirSync(projectHome, { recursive: true });
  fs.writeFileSync(path.join(root, '.portable'), '');
  const legacy = writeCertFixture('portable-root/works/data/khy/mobile-link', {
    registryDevices: [{ deviceId: 'dddddddddddddddd', publicKey: 'k', userId: 'local' }],
  });
  withEnv({
    KHY_OS_ROOT: root,
    KHY_PROJECT_DATA_HOME: projectHome,
  }, () => {
    assert.equal(legacyDeviceLinkDir(), legacy);
    const r = resolveWithTestPin();
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.source, 'legacy-portable');
    assert.equal(r.dataDir, legacy);
    assert.equal(r.registryFile, path.join(legacy, REGISTRY_FILENAME));
  });

  // 非便携（无 .portable 标记）时同样目录存在也不认
  const root2 = path.join(TMP, 'nonportable-root');
  const projectHome2 = path.join(root2, 'works', 'data', 'khy');
  fs.mkdirSync(projectHome2, { recursive: true });
  writeCertFixture('nonportable-root/works/data/khy/mobile-link');
  withEnv({
    KHY_OS_ROOT: root2,
    KHY_PROJECT_DATA_HOME: projectHome2,
  }, () => {
    assert.equal(legacyDeviceLinkDir(), null);
    const r = resolveWithTestPin();
    assert.equal(r.ok, false);
    assert.equal(r.code, 'cert_missing');
    assert.equal(r.dataDir, path.join(projectHome2, 'T1-domains', '_unsorted', 'bridge', 'device-link'));
  });
});

test('MIGRATE_FROM 幂等：目标已有完整证书后保留新登记设备，源失效仍可用目标启动', () => {
  const devices = Array.from({ length: 4 }, (_, i) => ({
    deviceId: `aaaaaaaaaaaaaaa${i}`,
    publicKey: `key${i}`,
    userId: 'local',
  }));
  const source = writeCertFixture('migrate-idem-src', { registryDevices: devices });
  const { projectHome, dataHomeDir } = freshProject('p-migrate-idem');
  withEnv({
    KHY_DEVICE_LINK_MIGRATE_FROM: source,
    KHY_PROJECT_DATA_HOME: projectHome,
    KHY_DATA_HOME: dataHomeDir,
  }, () => {
    const first = resolveWithTestPin();
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.source, 'migrate-from');
    const regPath = first.registryFile;
    const reg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    assert.equal(reg.devices.length, 4);
    reg.devices.push({ deviceId: 'eeeeeeeeeeeeeeee', publicKey: 'key4', userId: 'local' });
    fs.writeFileSync(regPath, JSON.stringify(reg, null, 2), 'utf8');

    const second = resolveWithTestPin();
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.source, 'project-bridge');
    assert.equal(second.dataDir, first.dataDir);
    assert.equal(JSON.parse(fs.readFileSync(regPath, 'utf8')).devices.length, 5);

    // 源目录失效（pin 变化/目录移除）不得影响已有有效目标
    fs.rmSync(source, { recursive: true, force: true });
    const third = resolveWithTestPin();
    assert.equal(third.ok, true, JSON.stringify(third));
    assert.equal(JSON.parse(fs.readFileSync(regPath, 'utf8')).devices.length, 5);
  });
});

test('MIGRATE_FROM 不覆盖目标已有 device-keys.json（仅补证书材料）', () => {
  const sourceDevices = Array.from({ length: 4 }, (_, i) => ({
    deviceId: `aaaaaaaaaaaaaaa${i}`,
    publicKey: `key${i}`,
    userId: 'local',
  }));
  const source = writeCertFixture('migrate-keep-src', { registryDevices: sourceDevices });
  const target = path.join(TMP, 'migrate-keep-target');
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(
    path.join(target, 'device-link-cert-meta.json'),
    JSON.stringify({ v: 1, fingerprint: TEST_PIN, passphrase: certFixture.TEST_CERT_PASSPHRASE }),
  );
  const targetDevices = sourceDevices.concat([{ deviceId: 'eeeeeeeeeeeeeeee', publicKey: 'key4', userId: 'local' }]);
  fs.writeFileSync(
    path.join(target, 'device-keys.json'),
    JSON.stringify({ v: 1, devices: targetDevices }, null, 2),
  );
  const { projectHome, dataHomeDir } = freshProject('p-migrate-keep');
  withEnv({
    KHY_DEVICE_LINK_DATA_DIR: target,
    KHY_DEVICE_LINK_MIGRATE_FROM: source,
    KHY_PROJECT_DATA_HOME: projectHome,
    KHY_DATA_HOME: dataHomeDir,
  }, () => {
    const r = resolveWithTestPin();
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.source, 'migrate-from');
    assert.ok(fs.existsSync(path.join(target, 'device-link.p12')));
    assert.ok(fs.existsSync(path.join(target, 'device-link-cert.pem')));
    const kept = JSON.parse(fs.readFileSync(path.join(target, 'device-keys.json'), 'utf8'));
    assert.equal(kept.devices.length, 5, '目标已有登记表不得被旧快照覆盖');
  });
});

test('本机 ignored legacy 快照只读断言（资产不存在则 skip）', (t) => {
  const realLegacy = path.join(dataHome.getAppRoot(), 'works', 'data', 'khy', 'mobile-link');
  if (!fs.existsSync(path.join(realLegacy, 'device-link-cert-meta.json'))) {
    t.skip('本机没有 works/data/khy/mobile-link 快照（干净环境）');
    return;
  }
  const appRoot = dataHome.getAppRoot();
  withEnv({ KHY_PROJECT_DATA_HOME: path.join(appRoot, 'works', 'data', 'khy') }, () => {
    const r = resolveDeviceLinkPaths();
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.dataDir, realLegacy);
    assert.equal(r.certDir, realLegacy);
    assert.equal(r.registryFile, path.join(realLegacy, REGISTRY_FILENAME));
    assert.equal(r.fingerprint, PIN);
    assert.equal(r.pinMatch, true);
    const reg = JSON.parse(fs.readFileSync(r.registryFile, 'utf8'));
    const localDevices = (reg.devices || []).filter((d) => d.userId === 'local');
    assert.equal(localDevices.length, 4);
  });
});
