'use strict';

const crypto = require('crypto');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { ensureJwtSecret, _secretsDir } = require('./ensureAuthSecret');

function fixture(t) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-jwt-secret-'));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const env = {
    APP_ENV: 'dev',
    APP_DATA_DIR: path.join(tempRoot, 'data'),
    APP_CONFIG_DIR: path.join(tempRoot, 'config'),
    APP_SECRETS_DIR: path.join(tempRoot, 'secrets'),
  };
  return { tempRoot, env };
}

test('process.env.JWT_SECRET wins and no file is written', (t) => {
  const { env } = fixture(t);
  const secret = crypto.randomBytes(32).toString('hex');
  env.JWT_SECRET = secret;
  const res = ensureJwtSecret({ env, log: () => {} });
  assert.equal(res.source, 'env');
  assert.equal(res.secret, secret);
  assert.equal(fs.existsSync(_secretsDir(env)), false);
});

test('generated secret is persisted to <APP_SECRETS_DIR>/jwt.secret with 0600', (t) => {
  const { env } = fixture(t);
  const logs = [];
  const res = ensureJwtSecret({ env, log: (m) => logs.push(m) });
  assert.equal(res.source, 'generated');
  assert.equal(res.secret.length, 64);
  const target = path.join(env.APP_SECRETS_DIR, 'jwt.secret');
  assert.equal(fs.readFileSync(target, 'utf8').trim(), res.secret);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(target).mode & 0o777, 0o600);
    assert.equal(fs.statSync(env.APP_SECRETS_DIR).mode & 0o777, 0o700);
  }
  const secondEnv = { ...env };
  delete secondEnv.JWT_SECRET;
  const second = ensureJwtSecret({ env: secondEnv, log: () => {} });
  assert.equal(second.source, 'file');
  assert.equal(second.secret, res.secret);
  assert.equal(logs.length, 1);
});

test('legacy .env JWT_SECRET is read-only: reused, never written or deleted', (t) => {
  const { tempRoot, env } = fixture(t);
  const legacyEnv = path.join(tempRoot, '.env');
  const legacySecret = crypto.randomBytes(32).toString('hex');
  const legacyContent = `FOO=bar\nJWT_SECRET=${legacySecret}\n`;
  fs.writeFileSync(legacyEnv, legacyContent, 'utf8');
  const savedEnvFile = process.env.KHY_ENV_FILE;
  process.env.KHY_ENV_FILE = legacyEnv;
  t.after(() => {
    if (savedEnvFile === undefined) delete process.env.KHY_ENV_FILE;
    else process.env.KHY_ENV_FILE = savedEnvFile;
  });

  const logs = [];
  const res = ensureJwtSecret({ env, log: (m) => logs.push(m) });
  assert.equal(res.secret, legacySecret);
  assert.equal(res.source, 'file');
  assert.equal(env.JWT_SECRET, legacySecret);
  assert.equal(fs.readFileSync(legacyEnv, 'utf8'), legacyContent);
  assert.equal(fs.existsSync(path.join(env.APP_SECRETS_DIR, 'jwt.secret')), false);
  assert.match(logs[0], /只读/);
});

test('never writes source-tree .env even under APP_STRICT_DATA_HOME=0 with no external dir', (t) => {
  const { tempRoot } = fixture(t);
  const legacyEnv = path.join(tempRoot, '.env');
  fs.writeFileSync(legacyEnv, 'FOO=bar\n', 'utf8');
  const savedEnvFile = process.env.KHY_ENV_FILE;
  process.env.KHY_ENV_FILE = legacyEnv;
  t.after(() => {
    if (savedEnvFile === undefined) delete process.env.KHY_ENV_FILE;
    else process.env.KHY_ENV_FILE = savedEnvFile;
  });

  const env = { APP_STRICT_DATA_HOME: '0' };
  const logs = [];
  const res = ensureJwtSecret({ env, log: (m) => logs.push(m) });
  assert.equal(res.source, 'generated');
  assert.equal(res.secret.length, 64);
  assert.equal(fs.readFileSync(legacyEnv, 'utf8'), 'FOO=bar\n');
  assert.match(logs[0], /不写源码目录/);
});

test('secrets dir inside source tree is refused', () => {
  const sourceRoot = path.resolve(__dirname, '../../../../../..');
  assert.equal(_secretsDir({ APP_SECRETS_DIR: path.join(sourceRoot, 'secrets') }), '');
});
