// node:test — adminService must have no built-in password. The historical
// fallback was a public constant, so every deployment without
// KHY_ADMIN_PASSWORD accepted it. These cases pin the three legitimate
// sources: env, persisted default-admin credentials, and nothing at all.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

function _clearModules() {
  for (const key of Object.keys(require.cache)) {
    if (
      key.endsWith(`${path.sep}services${path.sep}adminService.js`) ||
      key.endsWith(`${path.sep}services${path.sep}credentialGenerator.js`) ||
      key.endsWith(`${path.sep}utils${path.sep}dataHome.js`)
    ) {
      delete require.cache[key];
    }
  }
}

function _withFreshHome(fn) {
  const oldEnv = { ...process.env };
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-admin-auth-'));
  try {
    delete process.env.KHY_ADMIN_PASSWORD;
    delete process.env.DEFAULT_ADMIN_PASSWORD;
    delete process.env.KHY_PORTABLE_ROOT;
    delete process.env.KHYQUANT_PORTABLE_ROOT;
    delete process.env.KHY_PROJECT_DATA_HOME;
    delete process.env.KHYOS_HOME;
    delete process.env.KHY_APP_HOME;
    process.env.KHY_DATA_HOME = tmpHome;
    _clearModules();
    fn(tmpHome);
  } finally {
    process.env = { ...oldEnv };
    _clearModules();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
}

test('no env and no credentials file → nothing authenticates', () => {
  _withFreshHome(() => {
    const admin = require('./adminService');
    assert.strictEqual(admin.verifyAdminPassword('khyguanli0203'), false);
    assert.strictEqual(admin.verifyAdminPassword('admin'), false);
    assert.strictEqual(admin.verifyAdminPassword(''), false);
    assert.strictEqual(admin.verifyAdminPassword(null), false);
  });
});

test('KHY_ADMIN_PASSWORD wins and the leaked constant stays dead', () => {
  _withFreshHome(() => {
    process.env.KHY_ADMIN_PASSWORD = '  test-admin-pw  ';
    const admin = require('./adminService');
    assert.strictEqual(admin.verifyAdminPassword('test-admin-pw'), true);
    assert.strictEqual(admin.verifyAdminPassword('  test-admin-pw  '), true);
    assert.strictEqual(admin.verifyAdminPassword('khyguanli0203'), false);
    assert.strictEqual(admin.verifyAdminPassword('wrong'), false);
  });
});

test('falls back to the persisted default-admin credentials', () => {
  _withFreshHome(() => {
    const credGen = require('./credentialGenerator');
    const file = credGen.getDefaultAdminCredentialsPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({ username: 'admin', password: 'file-admin-pw' }),
      'utf8'
    );

    const admin = require('./adminService');
    assert.strictEqual(admin.verifyAdminPassword('file-admin-pw'), true);
    assert.strictEqual(admin.verifyAdminPassword('khyguanli0203'), false);
  });
});
