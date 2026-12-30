'use strict';

/**
 * ensureJwtSecret() — single source of truth for the JWT signing secret.
 *
 * Every auth path (ai-backend `auth.js` sign, shared `middleware/auth` verify,
 * `aiManagementServer` username/password login) reads `process.env.JWT_SECRET`
 * directly. When that variable is absent the daemon's login handler returns
 * "JWT_SECRET is not configured", which the frontend surfaces as
 * "后端认证配置缺失（JWT_SECRET）".
 *
 * Resolution order — never hardcode a secret:
 *   1. process.env.JWT_SECRET (already loaded by dotenv) — use as-is.
 *   2. `<APP_SECRETS_DIR>/jwt.secret` (or `<APP_CONFIG_DIR>/<APP_ENV>/secrets/jwt.secret`, 0600).
 *   3. Legacy canonical .env on disk — read-only, with a migration hint, so
 *      already-issued tokens keep working; never written or deleted.
 *   4. Self-provision: generate a strong random secret and persist it to the
 *      external secrets file (0600). With no external secrets dir injected,
 *      keep it in memory for this process only and warn about rotation.
 *
 * The source checkout's .env is NEVER written — even under
 * APP_STRICT_DATA_HOME=0; the escape hatch only relaxes data-dir injection.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { isInside } = require('./dataPaths');

// jsonwebtoken accepts any non-empty secret, but the shared env validator
// (config/env.js) requires >= 32 chars; align with it so a provisioned secret
// never trips that gate.
const MIN_SECRET_LEN = 32;
const SECRET_FILENAME = 'jwt.secret';
const SOURCE_ROOT = path.resolve(__dirname, '../../../../../..');

function _canonicalEnvPath() {
  if (process.env.KHY_ENV_FILE) {
    return path.resolve(process.env.KHY_ENV_FILE);
  }
  return path.resolve(process.env.KHYQUANT_ROOT || path.resolve(__dirname, '../..'), '.env');
}

function _readEnvValueFromFile(file, key) {
  let content;
  try {
    content = fs.readFileSync(file, 'utf-8');
  } catch {
    return '';
  }
  // Match `KEY=value` on its own line; tolerate surrounding whitespace.
  const m = content.match(new RegExp(`^\\s*${key}\\s*=\\s*(.*)\\s*$`, 'm'));
  if (!m) {
    return '';
  }
  // Strip optional surrounding quotes, mirroring dotenv parsing.
  return m[1]
    .trim()
    .replace(/^["']|["']$/g, '')
    .trim();
}

function _secretsDir(env = process.env) {
  const candidate = env.APP_SECRETS_DIR
    ? path.resolve(env.APP_SECRETS_DIR)
    : env.APP_CONFIG_DIR
      ? path.resolve(env.APP_CONFIG_DIR, env.APP_ENV || 'dev', 'secrets')
      : '';
  if (!candidate || !path.isAbsolute(candidate)) return '';
  // 红线兜底：即使逃生门关闭了目录注入校验，也绝不把密钥写进源码树。
  if (isInside(SOURCE_ROOT, candidate)) return '';
  return candidate;
}

function _readSecretFile(dir) {
  if (!dir) return '';
  try {
    return fs.readFileSync(path.join(dir, SECRET_FILENAME), 'utf8').trim();
  } catch {
    return '';
  }
}

function _writeSecretFile(dir, secret) {
  const target = path.join(dir, SECRET_FILENAME);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
  fs.writeFileSync(target, `${secret}\n`, { flag: 'wx', mode: 0o600 });
  if (process.platform !== 'win32') fs.chmodSync(target, 0o600);
  return target;
}

/**
 * Ensure process.env.JWT_SECRET is set to a usable value.
 * @param {{ log?: (msg: string) => void, env?: object }} [opts]
 * @returns {{ secret: string, source: 'env'|'file'|'generated' }}
 */
function ensureJwtSecret(opts = {}) {
  const emit = typeof opts.log === 'function' ? opts.log : () => {};
  const env = opts.env || process.env;

  const current = String(env.JWT_SECRET || '').trim();
  if (current.length >= MIN_SECRET_LEN) {
    return { secret: current, source: 'env' };
  }

  const secretsDir = _secretsDir(env);
  const fromSecretFile = _readSecretFile(secretsDir);
  if (fromSecretFile.length >= MIN_SECRET_LEN) {
    env.JWT_SECRET = fromSecretFile;
    return { secret: fromSecretFile, source: 'file' };
  }

  const envPath = _canonicalEnvPath();
  const fromLegacyEnv = _readEnvValueFromFile(envPath, 'JWT_SECRET');
  if (fromLegacyEnv.length >= MIN_SECRET_LEN) {
    env.JWT_SECRET = fromLegacyEnv;
    emit(
      `JWT_SECRET 沿用旧 .env 的既有值（只读，不改写不删除）；请手动迁移到 ${secretsDir || 'APP_SECRETS_DIR'}/${SECRET_FILENAME} 后清理旧 .env`
    );
    return { secret: fromLegacyEnv, source: 'file' };
  }

  // Nothing usable anywhere — provision a strong secret (64 hex chars).
  const generated = crypto.randomBytes(32).toString('hex');
  env.JWT_SECRET = generated;

  if (!secretsDir) {
    emit(
      'JWT_SECRET 缺失且未注入外置 APP_SECRETS_DIR / APP_CONFIG_DIR；已生成临时密钥（不写源码目录 .env），重启后登录态将失效'
    );
    return { secret: generated, source: 'generated' };
  }

  try {
    const target = _writeSecretFile(secretsDir, generated);
    emit(`JWT_SECRET 缺失，已自动生成强随机密钥并写入 ${target}（重启后保持，登录态不失效）`);
  } catch (err) {
    // Could not persist (read-only fs, etc.). The in-memory secret still lets
    // this process serve logins; warn that it will rotate on restart.
    emit(
      `JWT_SECRET 缺失，已生成临时密钥但写入外置密钥目录失败（${err.message}）；重启后密钥会变化、已签发的登录态将失效`
    );
  }

  return { secret: generated, source: 'generated' };
}

module.exports = {
  ensureJwtSecret,
  _canonicalEnvPath,
  _readEnvValueFromFile,
  _secretsDir,
  _writeSecretFile,
};
