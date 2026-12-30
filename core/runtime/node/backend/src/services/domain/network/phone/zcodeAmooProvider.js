'use strict';

/** Read/update the ZCode desktop v2 provider catalog used by the model picker. */
const fs = require('fs');
const path = require('path');

const DEFAULT_MODELS = Object.freeze([
  'openclaw/default',
  'openclaw/main',
  'openclaw/proactive',
  'openclaw/task-bot',
]);
const DEFAULT_AMOO_PORT = 8899;
const DEFAULT_AMOO_BASE_URL = `http://127.0.0.1:${DEFAULT_AMOO_PORT}/v1`;

function configPath(env = process.env) {
  const explicit = String(env.ZCODE_PROVIDER_CONFIG_FILE || '').trim();
  if (explicit) return explicit;
  const home = String(env.USERPROFILE || env.HOME || '').trim();
  return home ? path.join(home, '.zcode', 'v2', 'provider_config.json') : '';
}

function isLoopback8899(value) {
  try {
    const url = new URL(String(value || ''));
    return (url.hostname === '127.0.0.1' || url.hostname === 'localhost') && url.port === String(DEFAULT_AMOO_PORT);
  } catch {
    return false;
  }
}

function providerRules(doc) {
  const config = doc && doc.config || {};
  const holder = config.providerConfigRules || {};
  if (!Array.isArray(holder.providerRules)) holder.providerRules = [];
  return holder.providerRules;
}

function readAmooProvider(env = process.env) {
  const file = configPath(env);
  if (!file) return { ok: false, code: 'zcode_provider_config_unavailable', file: '' };
  let doc;
  try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { ok: false, code: 'zcode_provider_config_unreadable', file }; }
  const matches = providerRules(doc).filter((rule) => (
    rule && rule.config && isLoopback8899(rule.config.api && rule.config.api.baseUrl)
  ));
  if (matches.length === 0) return { ok: false, code: 'amoo_provider_not_configured', file };
  if (matches.length > 1) return { ok: false, code: 'amoo_provider_ambiguous', file };
  const rule = matches[0];
  const token = rule.config.access && rule.config.access.apiKey;
  if (!token) return { ok: false, code: 'amoo_provider_key_missing', file };
  return { ok: true, token, providerId: rule.providerId, providerName: rule.providerName, file };
}

function upsertAmooProvider(env = process.env, options = {}) {
  const token = String(options.token || '').trim();
  if (!token) return { ok: false, code: 'amoo_token_required' };
  const file = configPath(env);
  if (!file) return { ok: false, code: 'zcode_provider_config_unavailable', file: '' };
  const baseUrl = String(options.baseUrl || env.KHY_OPENCLAW_LOCAL_BASE_URL || DEFAULT_AMOO_BASE_URL);
  if (!isLoopback8899(baseUrl)) return { ok: false, code: 'amoo_provider_base_url_invalid' };
  const models = Array.isArray(options.models) && options.models.length
    ? options.models.map(String)
    : String(env.KHY_AMOO_MODELS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const modelIds = models.length ? models : DEFAULT_MODELS.slice();
  const providerId = String(options.providerId || 'amoo-api');
  const providerName = String(options.providerName || 'Amoo API');

  let doc;
  try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { ok: false, code: 'zcode_provider_config_unreadable', file }; }
  if (!doc.config || typeof doc.config !== 'object') return { ok: false, code: 'zcode_provider_schema_invalid', file };

  const backup = `${file}.bak-amoo-${Date.now()}`;
  try { fs.copyFileSync(file, backup); } catch { /* backup is best effort */ }
  const rules = providerRules(doc);
  const nextRule = {
    providerId,
    templateId: null,
    providerName,
    config: {
      group: 'standard-personal',
      access: { type: 'api-key', apiKey: token },
      api: { type: 'openai-chat-completions', baseUrl },
      personalModelIds: modelIds,
      modelOrder: modelIds,
    },
  };
  const existing = rules.findIndex((rule) => rule && rule.providerId === providerId);
  if (existing >= 0) rules[existing] = nextRule;
  else rules.push(nextRule);

  const config = doc.config;
  if (!Array.isArray(config.providerOrder)) config.providerOrder = [];
  if (!config.providerOrder.includes(providerId)) config.providerOrder.push(providerId);

  const modelHolder = config.modelConfigRules || (config.modelConfigRules = {});
  if (!Array.isArray(modelHolder.providerModelRules)) modelHolder.providerModelRules = [];
  modelHolder.providerModelRules = modelHolder.providerModelRules.filter((rule) => !(
    rule && rule.providerId === providerId && modelIds.includes(rule.modelId)
  ));
  for (const modelId of modelIds) {
    modelHolder.providerModelRules.push({
      modelId,
      providerId,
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

  const tmp = `${file}.tmp-amoo`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch { /* Windows ACL inheritance */ }
    try { fs.renameSync(tmp, file); } catch {
      fs.copyFileSync(tmp, file);
      fs.unlinkSync(tmp);
    }
    return { ok: true, file, backup, providerId, providerName, baseUrl, models: modelIds };
  } catch (error) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
    return { ok: false, code: 'zcode_provider_write_failed', file, error: String(error && error.message || error) };
  }
}

module.exports = { configPath, isLoopback8899, readAmooProvider, upsertAmooProvider, DEFAULT_MODELS };
