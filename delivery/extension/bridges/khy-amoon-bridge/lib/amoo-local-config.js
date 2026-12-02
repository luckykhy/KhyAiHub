'use strict';

/** Extension-owned configuration for Amoo OpenAI keepalive and artifact landing. */
const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULTS = Object.freeze({
  port: 8899,
  intervalMs: 15_000,
  maxArtifactBytes: 16 * 1024 * 1024,
  remoteRoot: '/sdcard/bridge-amoobridge/amoo-artifacts',
  providerId: 'amoo-api-8899',
  providerName: 'Amoo API 8899',
  models: Object.freeze([
    'openclaw/default',
    'openclaw/main',
    'openclaw/proactive',
    'openclaw/task-bot',
  ]),
});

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

function zcodeConfigPath(env = process.env) {
  const home = String(env.USERPROFILE || env.HOME || '').trim();
  return home ? path.join(home, '.zcode', 'v2', 'provider_config.json') : '';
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

function resolveAmooToken(env = process.env) {
  const explicit = String(env.KHY_AMOO_API_TOKEN || '').trim();
  if (explicit) return explicit;
  const found = readZcodeProvider(env);
  if (found.ok && found.provider && found.provider.config && found.provider.config.access) {
    const token = String(found.provider.config.access.apiKey || '').trim();
    if (token) return token;
  }
  return 'sk-real-token';
}

function hasExternalToken(env = process.env) {
  if (String(env.KHY_AMOO_API_TOKEN || '').trim()) return true;
  const found = readZcodeProvider(env);
  const token = found.ok && found.provider && found.provider.config && found.provider.config.access
    ? String(found.provider.config.access.apiKey || '').trim() : '';
  return token.startsWith('sk-amoo-local-');
}

function ensureZcodeProvider(options = {}) {
  const env = options.env || process.env;
  if (!String(env.KHY_AMOO_API_TOKEN || '').trim()) {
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
  const rules = config.providerConfigRules.providerRules;
  const existing = rules.find((row) => row && row.providerId === DEFAULTS.providerId);
  const expectedToken = resolveAmooToken(env);
  const modelRules = config.modelConfigRules && Array.isArray(config.modelConfigRules.providerModelRules)
    ? config.modelConfigRules.providerModelRules : [];
  const models = existing && existing.config && Array.isArray(existing.config.personalModelIds)
    && existing.config.personalModelIds.length ? existing.config.personalModelIds : DEFAULTS.models.slice();
  const valid = existing
    && existing.config && existing.config.api && existing.config.api.baseUrl === DEFAULT_BASE_URL
    && existing.config.access && existing.config.access.apiKey === expectedToken
    && models.every((modelId) => modelRules.some((rule) => (
      rule && rule.providerId === DEFAULTS.providerId && rule.modelId === modelId
      && rule.config && rule.config.properties && rule.config.properties.supportsToolCall === true
    )));
  if (valid) return { ok: true, repaired: false, providerId: DEFAULTS.providerId };

  const backup = `${file}.bak-amoon-${Date.now()}`;
  try { fs.copyFileSync(file, backup); } catch { /* best effort */ }
  const next = {
    providerId: DEFAULTS.providerId,
    templateId: null,
    providerName: DEFAULTS.providerName,
    config: {
      group: 'standard-personal',
      access: { type: 'api-key', apiKey: expectedToken },
      api: { type: 'openai-chat-completions', baseUrl: DEFAULT_BASE_URL },
      personalModelIds: models,
      modelOrder: models,
    },
  };
  const index = rules.findIndex((row) => row && row.providerId === DEFAULTS.providerId);
  if (index >= 0) rules[index] = next;
  else rules.push(next);
  if (!Array.isArray(config.providerOrder)) config.providerOrder = [];
  if (!config.providerOrder.includes(DEFAULTS.providerId)) config.providerOrder.push(DEFAULTS.providerId);
  if (!config.modelConfigRules || typeof config.modelConfigRules !== 'object') config.modelConfigRules = {};
  if (!Array.isArray(config.modelConfigRules.providerModelRules)) config.modelConfigRules.providerModelRules = [];
  config.modelConfigRules.providerModelRules = config.modelConfigRules.providerModelRules.filter((rule) => !(
    rule && rule.providerId === DEFAULTS.providerId && models.includes(rule.modelId)
  ));
  for (const modelId of models) {
    config.modelConfigRules.providerModelRules.push({
      modelId,
      providerId: DEFAULTS.providerId,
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
  const tmp = `${file}.tmp-amoon`;
  fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    // Windows may deny replacing an existing file even though the temp file is
    // writable. Preserve atomic-write semantics where supported and fall back
    // to an in-place copy only for that platform limitation.
    if (process.platform !== 'win32' || !error || error.code !== 'EPERM') throw error;
    fs.copyFileSync(tmp, file);
    fs.unlinkSync(tmp);
  }
  return { ok: true, repaired: true, providerId: DEFAULTS.providerId, backup };
}

module.exports = {
  DEFAULTS,
  resolveAmooLocalConfig,
  zcodeConfigPath,
  readZcodeProvider,
  resolveAmooToken,
  hasExternalToken,
  ensureZcodeProvider,
};
