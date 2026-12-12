'use strict';

/** Extension-owned configuration for Amoo OpenAI keepalive and artifact landing. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const DEFAULTS = Object.freeze({
  port: 8899,
  intervalMs: 15_000,
  maxArtifactBytes: 16 * 1024 * 1024,
  remoteRoot: '/sdcard/bridge-amoobridge/amoo-artifacts',
  providerId: 'amoo-api-8899',
  providerName: 'Amoo API 8899',
  legacyProviderId: 'amoo-api',
  legacyProviderName: 'Amoo API',
  models: Object.freeze([
    'openclaw/default',
    'openclaw/main',
    'openclaw/proactive',
    'openclaw/task-bot',
  ]),
});

const PAIRED_TOKEN_FILE = 'amoo-local.token';
const TOKEN_PREFIX = 'sk-amoo-local-';
const DEFAULT_BASE_URL = `http://127.0.0.1:${DEFAULTS.port}/v1`;

function positiveInt(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

function resolveAmooLocalConfig(options = {}) {
  const env = options.env || process.env;
  const artifactDir = path.resolve(String(
    env.KHY_AMOON_ARTIFACT_DIR || path.join(os.homedir(), 'Downloads', 'Amoo'),
  ).trim());
  return {
    enabled: String(env.KHY_AMOON_LOCAL_ENABLED || '1') !== '0',
    port: positiveInt(env.KHY_AMOO_OPENAI_PORT, DEFAULTS.port),
    intervalMs: positiveInt(env.KHY_AMOON_KEEPALIVE_INTERVAL_MS, DEFAULTS.intervalMs),
    maxArtifactBytes: positiveInt(env.KHY_AMOON_ARTIFACT_MAX_BYTES, DEFAULTS.maxArtifactBytes),
    artifactDir,
    remoteRoot: DEFAULTS.remoteRoot,
    providerId: DEFAULTS.providerId,
    providerName: DEFAULTS.providerName,
    baseUrl: String(env.KHY_AMOO_LOCAL_BASE_URL || DEFAULT_BASE_URL),
    models: DEFAULTS.models.slice(),
  };
}

function normalizeOptions(arg) {
  if (arg && typeof arg === 'object' && !Array.isArray(arg)
      && (Object.prototype.hasOwnProperty.call(arg, 'env')
        || Object.prototype.hasOwnProperty.call(arg, 'stateDir')
        || Object.prototype.hasOwnProperty.call(arg, 'config')
        || Object.prototype.hasOwnProperty.call(arg, 'tokenFile'))) {
    return {
      env: arg.env || process.env,
      stateDir: arg.stateDir || (arg.config && arg.config.stateDir) || '',
      tokenFile: arg.tokenFile || '',
    };
  }
  return { env: arg || process.env, stateDir: '', tokenFile: '' };
}

function zcodeConfigPath(env = process.env) {
  const home = String(env.USERPROFILE || env.HOME || '').trim();
  return home ? path.join(home, '.zcode', 'v2', 'provider_config.json') : '';
}

function pairedTokenPath(options = {}) {
  const opt = normalizeOptions(options);
  if (opt.tokenFile) return path.resolve(opt.tokenFile);
  if (opt.stateDir) return path.join(path.resolve(opt.stateDir), PAIRED_TOKEN_FILE);
  return '';
}

function fingerprintToken(token) {
  const value = String(token || '');
  if (!value) return '';
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 12);
}

function validatePairedToken(token) {
  const value = String(token || '').trim();
  if (!value) return { ok: false, code: 'invalid_token', message: 'token 不能为空' };
  if (value.length < 20 || value.length > 256) return { ok: false, code: 'invalid_token', message: 'token 长度不合法' };
  if (!value.startsWith(TOKEN_PREFIX)) return { ok: false, code: 'invalid_token', message: `token 必须以 ${TOKEN_PREFIX} 开头` };
  if (!/^[A-Za-z0-9._~+/=-]+$/.test(value)) return { ok: false, code: 'invalid_token', message: 'token 含非法字符' };
  return { ok: true, token: value };
}

function hardenTokenFile(file) {
  try {
    if (process.platform === 'win32') {
      const user = process.env.USERNAME || process.env.USER;
      if (!user) return false;
      const principal = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${user}` : user;
      const result = spawnSync('icacls', [file, '/inheritance:r', '/grant:r', `${principal}:F`], {
        windowsHide: true,
        stdio: 'ignore',
      });
      return result.status === 0;
    }
    fs.chmodSync(file, 0o600);
    return true;
  } catch {
    return false;
  }
}

function readPairedToken(options = {}) {
  const file = pairedTokenPath(options);
  if (!file) return { ok: false, code: 'token_path_unavailable', token: '', file: '' };
  try {
    const token = String(fs.readFileSync(file, 'utf8') || '').trim();
    if (!token) return { ok: false, code: 'token_missing', token: '', file };
    const checked = validatePairedToken(token);
    if (!checked.ok) return { ...checked, token: '', file };
    return { ok: true, token: checked.token, file, tokenFingerprint: fingerprintToken(checked.token) };
  } catch {
    return { ok: false, code: 'token_missing', token: '', file };
  }
}

function writePairedToken(options = {}) {
  const opt = normalizeOptions(options);
  const file = pairedTokenPath(opt);
  if (!file) return { ok: false, code: 'token_path_unavailable' };
  const checked = validatePairedToken(options.token);
  if (!checked.ok) return checked;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, checked.token + '\n', { mode: 0o600 });
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    if (process.platform !== 'win32' || !error || error.code !== 'EPERM') throw error;
    fs.copyFileSync(tmp, file);
    fs.unlinkSync(tmp);
  }
  const acl = hardenTokenFile(file);
  return { ok: true, file, acl, tokenFingerprint: fingerprintToken(checked.token) };
}

function clearPairedToken(options = {}) {
  const file = pairedTokenPath(options);
  if (!file) return { ok: false, code: 'token_path_unavailable' };
  try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
  return { ok: true, file };
}

function readZcodeProvider(env = process.env, providerId = DEFAULTS.providerId) {
  const file = zcodeConfigPath(env);
  if (!file) return { ok: false, code: 'zcode_config_unavailable', file: '' };
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    const rules = doc && doc.config && doc.config.providerConfigRules
      && doc.config.providerConfigRules.providerRules;
    const provider = Array.isArray(rules) ? rules.find((row) => row && row.providerId === providerId) : null;
    return provider
      ? { ok: true, provider, doc, file }
      : { ok: false, code: 'provider_not_found', file };
  } catch {
    return { ok: false, code: 'zcode_config_unreadable', file };
  }
}

function resolveExplicitToken(options = {}) {
  const opt = normalizeOptions(options);
  const direct = typeof options.token === 'string' ? String(options.token).trim() : '';
  if (direct) {
    const checked = validatePairedToken(direct);
    if (checked.ok) return { ok: true, token: checked.token, source: options.tokenSource || 'direct' };
  }
  const envToken = String(opt.env.KHY_AMOO_API_TOKEN || '').trim();
  if (envToken) return { ok: true, token: envToken, source: 'env' };
  const paired = readPairedToken(opt);
  if (paired.ok && paired.token) return { ok: true, token: paired.token, source: 'paired_file', file: paired.file };
  return { ok: false, code: 'external_token_not_configured', token: '', source: '' };
}

function resolveAmooToken(arg = process.env) {
  const opt = normalizeOptions(arg);
  const explicit = resolveExplicitToken(opt);
  if (explicit.ok) return explicit.token;
  const found = readZcodeProvider(opt.env, DEFAULTS.providerId);
  if (found.ok && found.provider && found.provider.config && found.provider.config.access) {
    const token = String(found.provider.config.access.apiKey || '').trim();
    if (token) return token;
  }
  return '';
}

function hasExternalToken(arg = process.env) {
  const opt = normalizeOptions(arg);
  const explicit = resolveExplicitToken(opt);
  if (explicit.ok) return true;
  const found = readZcodeProvider(opt.env, DEFAULTS.providerId);
  const token = found.ok && found.provider && found.provider.config && found.provider.config.access
    ? String(found.provider.config.access.apiKey || '').trim() : '';
  return token.startsWith(TOKEN_PREFIX);
}

function isLegacyAmooProviderRepairable(provider) {
  if (!provider || !provider.config) return false;
  const base = String(provider.config.api && provider.config.api.baseUrl || '').trim();
  if (!base) return true;
  return base === DEFAULT_BASE_URL
    || base === 'http://127.0.0.1:8897/v1' // khy-allow-RUNTIME-001: legacy default base URL used only as an equality operand to detect repairable provider rows; no request is made
    || base === 'http://127.0.0.1:8899/v1'; // khy-allow-RUNTIME-001: legacy default base URL used only as an equality operand to detect repairable provider rows; no request is made
}

function ensureProviderRow(doc, spec, token) {
  const config = doc.config;
  const rules = config.providerConfigRules.providerRules;
  const existing = rules.find((row) => row && row.providerId === spec.providerId);
  if (!existing && !spec.createIfMissing) return { changed: false, created: false, providerId: spec.providerId, skipped: 'missing' };
  if (existing && spec.repairOnlyWhen && !spec.repairOnlyWhen(existing)) {
    return { changed: false, created: false, providerId: spec.providerId, skipped: 'custom' };
  }
  const modelRules = Array.isArray(config.modelConfigRules && config.modelConfigRules.providerModelRules)
    ? config.modelConfigRules.providerModelRules : [];
  const models = existing && existing.config && Array.isArray(existing.config.personalModelIds)
    && existing.config.personalModelIds.length ? existing.config.personalModelIds.slice() : spec.models.slice();
  const valid = existing
    && existing.config && existing.config.api && existing.config.api.baseUrl === spec.baseUrl
    && existing.config.access && existing.config.access.apiKey === token
    && models.every((modelId) => modelRules.some((rule) => (
      rule && rule.providerId === spec.providerId && rule.modelId === modelId
      && rule.config && rule.config.properties && rule.config.properties.supportsToolCall === true
    )));
  if (valid) return { changed: false, created: false, providerId: spec.providerId };

  const next = {
    providerId: spec.providerId,
    templateId: null,
    providerName: (existing && existing.providerName) || spec.providerName,
    config: {
      group: 'standard-personal',
      access: { type: 'api-key', apiKey: token },
      api: { type: 'openai-chat-completions', baseUrl: spec.baseUrl },
      personalModelIds: models,
      modelOrder: models,
    },
  };
  const index = rules.findIndex((row) => row && row.providerId === spec.providerId);
  const created = index < 0;
  if (index >= 0) rules[index] = next;
  else rules.push(next);

  if (!Array.isArray(config.providerOrder)) config.providerOrder = [];
  if (!config.providerOrder.includes(spec.providerId)) config.providerOrder.push(spec.providerId);
  if (!config.modelConfigRules || typeof config.modelConfigRules !== 'object') config.modelConfigRules = {};
  if (!Array.isArray(config.modelConfigRules.providerModelRules)) config.modelConfigRules.providerModelRules = [];
  config.modelConfigRules.providerModelRules = config.modelConfigRules.providerModelRules.filter((rule) => !(
    rule && rule.providerId === spec.providerId && models.includes(rule.modelId)
  ));
  for (const modelId of models) {
    config.modelConfigRules.providerModelRules.push({
      modelId,
      providerId: spec.providerId,
      config: {
        properties: {
          contextWindow: 128000,
          inputFormat: { supportsImage: false, supportsVideo: false, supportsPdf: false },
          supportsToolCall: true,
          supportsJsonSchemaOutput: false,
          supportsNativeWebSearch: false,
          supportsMidConversationSystem: false,
        },
      },
    });
  }
  return { changed: true, created, providerId: spec.providerId };
}

function ensureZcodeProvider(options = {}) {
  const opt = normalizeOptions(options);
  const env = opt.env;
  const explicit = resolveExplicitToken({ ...opt, token: options.token, tokenSource: options.tokenSource });
  if (!explicit.ok) {
    return { ok: true, repaired: false, code: 'external_token_not_configured' };
  }
  const file = zcodeConfigPath(env);
  if (!file) return { ok: true, repaired: false, code: 'zcode_config_unavailable' };
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { ok: true, repaired: false, code: 'zcode_config_unreadable' };
  }
  const config = doc && doc.config;
  if (!config || !Array.isArray(config.providerConfigRules && config.providerConfigRules.providerRules)) {
    return { ok: true, repaired: false, code: 'zcode_schema_unavailable' };
  }

  const specs = [
    { providerId: DEFAULTS.providerId, providerName: DEFAULTS.providerName, baseUrl: DEFAULT_BASE_URL, models: DEFAULTS.models, createIfMissing: true },
    { providerId: DEFAULTS.legacyProviderId, providerName: DEFAULTS.legacyProviderName, baseUrl: DEFAULT_BASE_URL, models: DEFAULTS.models, createIfMissing: false, repairOnlyWhen: isLegacyAmooProviderRepairable },
  ];
  const results = specs.map((spec) => ensureProviderRow(doc, spec, explicit.token));
  const changed = results.filter((r) => r.changed);
  if (changed.length === 0) {
    return { ok: true, repaired: false, providerId: DEFAULTS.providerId, providerIds: [], source: explicit.source };
  }

  const backup = `${file}.bak-amoon-${Date.now()}`;
  try { fs.copyFileSync(file, backup); } catch { /* best effort */ }
  const tmp = `${file}.tmp-amoon`;
  fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    if (process.platform !== 'win32' || !error || error.code !== 'EPERM') throw error;
    fs.copyFileSync(tmp, file);
    fs.unlinkSync(tmp);
  }
  return {
    ok: true,
    repaired: true,
    providerId: DEFAULTS.providerId,
    providerIds: changed.map((r) => r.providerId),
    backup,
    source: explicit.source,
  };
}

function pairAmooToken(options = {}) {
  const opt = normalizeOptions(options);
  const saved = writePairedToken({ ...opt, token: options.token });
  if (!saved.ok) return saved;
  const repaired = ensureZcodeProvider(opt);
  return {
    ok: true,
    paired: true,
    file: saved.file,
    acl: saved.acl,
    tokenFingerprint: saved.tokenFingerprint,
    zcode: repaired,
  };
}

module.exports = {
  DEFAULTS,
  PAIRED_TOKEN_FILE,
  TOKEN_PREFIX,
  resolveAmooLocalConfig,
  zcodeConfigPath,
  pairedTokenPath,
  readPairedToken,
  writePairedToken,
  clearPairedToken,
  validatePairedToken,
  fingerprintToken,
  readZcodeProvider,
  resolveExplicitToken,
  resolveAmooToken,
  hasExternalToken,
  isLegacyAmooProviderRepairable,
  ensureZcodeProvider,
  pairAmooToken,
};
