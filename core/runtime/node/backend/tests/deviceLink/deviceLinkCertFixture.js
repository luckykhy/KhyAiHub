'use strict';

/**
 * 本机 pinned legacy 证书夹具：仅当本机 works/data/khy/mobile-link 有
 * p12/pem/meta 时把三件复制到临时目录供 TLS 用例使用（只读复制，不改原资产）。
 * 干净环境（无该目录）返回 null，调用方应 skip 或退回 keytool。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const testCert = require('../../src/webRemoteControl/__tests__/deviceLinkTestCert');

const CERT_FILES = ['device-link.p12', 'device-link-cert.pem', 'device-link-cert-meta.json'];
const TEST_CERT_FINGERPRINT = testCert.FINGERPRINT;
const TEST_CERT_PASSPHRASE = testCert.PASSPHRASE;

function copyLocalPinnedCertFixture() {
  const repoRoot = path.resolve(__dirname, '../../../../../..');
  const legacy = path.join(repoRoot, 'works', 'data', 'khy', 'mobile-link');
  if (!CERT_FILES.every((name) => fs.existsSync(path.join(legacy, name)))) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-dl-certfixture-'));
  for (const name of CERT_FILES) {
    fs.copyFileSync(path.join(legacy, name), path.join(dir, name));
  }
  return dir;
}

/** 完整三件套测试证书（内嵌夹具，不依赖 keytool 或本机 legacy 资产）。 */
function writeTestCertFixture(dir, { registryDevices = null } = {}) {
  testCert.writeFixture(dir);
  if (registryDevices) {
    fs.writeFileSync(
      path.join(dir, 'device-keys.json'),
      JSON.stringify({ v: 1, devices: registryDevices }, null, 2),
      'utf8',
    );
  }
  return dir;
}

module.exports = {
  copyLocalPinnedCertFixture,
  writeTestCertFixture,
  CERT_FILES,
  TEST_CERT_FINGERPRINT,
  TEST_CERT_PASSPHRASE,
};
