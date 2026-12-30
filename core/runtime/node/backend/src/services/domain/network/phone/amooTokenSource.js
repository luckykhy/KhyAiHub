'use strict';

/** Resolve the Amoo/OpenClaw API token without ever logging or persisting it. */
function resolveAmooApiToken(env = process.env, options = {}) {
  const explicit = String(env.KHY_AMOO_API_TOKEN || '').trim();
  if (explicit) return { ok: true, token: explicit, source: 'env' };

  if (options.zcodeAdapter) {
    return resolveFromAdapter(options.zcodeAdapter, env);
  }

  try {
    const { readAmooProvider } = require('./zcodeAmooProvider');
    const v2 = readAmooProvider(env);
    if (v2.ok) return { ok: true, token: v2.token, source: 'zcode-v2', providerId: v2.providerId };
    if (v2.code === 'amoo_provider_ambiguous') return v2;
  } catch {
    // Fall through to the legacy CLI adapter.
  }

  let adapter;
  try {
    adapter = require('../externalApps/zcodeAdapter');
  } catch {
    return { ok: false, code: 'amoo_token_not_configured' };
  }
  return resolveFromAdapter(adapter, env);
}

function resolveFromAdapter(adapter, env) {
  let view;
  try { view = adapter.usable(env); } catch { view = null; }
  const providers = view && view.success && Array.isArray(view.providers) ? view.providers : [];
  const matches = providers.filter((provider) => {
    if (!provider || !provider.apiKey) return false;
    try {
      const url = new URL(provider.endpoint);
      return (url.hostname === '127.0.0.1' || url.hostname === 'localhost')
        && url.port === '8899';
    } catch {
      return false;
    }
  });
  if (matches.length === 0) {
    return { ok: false, code: 'amoo_token_not_configured' };
  }
  if (matches.length > 1) {
    return { ok: false, code: 'amoo_token_ambiguous' };
  }
  return { ok: true, token: matches[0].apiKey, source: 'zcode-provider', providerId: matches[0].id };
}

module.exports = { resolveAmooApiToken };
