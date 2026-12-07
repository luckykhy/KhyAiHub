// khy-canary: Khy-20261101-240-JYVJTQKH
'use strict';

// Child-process environment hygiene (borrowed conclusion, idea档):
// AI-driven shell subprocesses inherit the parent's full environment by
// default, so token/secret-shaped variable names are stripped before spawn
// unless explicitly allowed. Blacklist-shaped on purpose: whitelist-only env
// breaks git/npm/cloud CLIs that need many ordinary variables.

const SENSITIVE_NAME_RE =
  /(^|_)(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|AUTH)(_|$)/i;

function isEnabled(env) {
  const e = env || {};
  const raw = e.KHY_CHILD_ENV_POLICY == null ? '' : e.KHY_CHILD_ENV_POLICY;
  const v = String(raw).trim().toLowerCase();
  return !(v === '0' || v === 'false' || v === 'off' || v === 'no');
}

function isSensitiveName(name) {
  return SENSITIVE_NAME_RE.test(String(name == null ? '' : name));
}

function _allowSet(allow) {
  if (!allow) return null;
  const list = Array.isArray(allow)
    ? allow
    : String(allow).split(',');
  const set = new Set();
  for (const a of list) {
    const name = String(a == null ? '' : a).trim();
    if (name) set.add(name.toUpperCase());
  }
  return set.size > 0 ? set : null;
}

function buildChildEnv(parentEnv, options) {
  const opts = options || {};
  const gateEnv = opts.envOverrides || parentEnv;
  if (!isEnabled(gateEnv)) return parentEnv;
  const src = parentEnv == null ? {} : parentEnv;
  const allow = _allowSet(opts.allow);
  const out = {};
  for (const key of Object.keys(src)) {
    if (!isSensitiveName(key) || (allow && allow.has(key.toUpperCase()))) {
      out[key] = src[key];
    }
  }
  return out;
}

// ── Provider-redirection guard (Claude subprocess environment) ──────────────
// Claude Code reads provider selectors from its environment. A caller that can
// set them can move the session to another provider, address or region, so the
// host must own those names. This leaf defines the authoritative strip list and
// a pure builder; adapters decide which spawn points consume it.
//
// Deliberately NOT folded into buildChildEnv: SENSITIVE_NAME_RE would strip
// ANTHROPIC_AUTH_TOKEN / ANTHROPIC_API_KEY, which Claude subprocesses need.

const PROVIDER_REDIRECT_EXACT = new Set([
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_GATEWAY',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
  'AWS_REGION',
  'AWS_DEFAULT_REGION',
  'AWS_PROFILE',
  'AWS_BEARER_TOKEN_BEDROCK',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_QUOTA_PROJECT',
  'CLOUD_ML_REGION',
  'ANTHROPIC_CUSTOM_HEADERS',
]);

const PROVIDER_REDIRECT_PREFIXES = [
  'ANTHROPIC_AWS_',
  'ANTHROPIC_BEDROCK_',
  'ANTHROPIC_FOUNDRY_',
  'ANTHROPIC_VERTEX_',
];

function isProviderRedirectName(name) {
  const key = String(name == null ? '' : name).toUpperCase();
  if (!key) return false;
  if (PROVIDER_REDIRECT_EXACT.has(key)) return true;
  for (const prefix of PROVIDER_REDIRECT_PREFIXES) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

function isProviderEnvPolicyEnabled(env) {
  const e = env || {};
  const raw =
    e.KHY_CLAUDE_PROVIDER_ENV_POLICY == null ? '' : e.KHY_CLAUDE_PROVIDER_ENV_POLICY;
  const v = String(raw).trim().toLowerCase();
  return !(v === '0' || v === 'false' || v === 'off' || v === 'no');
}

/**
 * Build a child env that cannot redirect Claude's provider.
 *
 * - Strips PROVIDER_REDIRECT_EXACT / PROVIDER_REDIRECT_PREFIXES names unless the
 *   caller explicitly allows them (`allow` for any name, `allowProviders` for
 *   provider redirectors).
 * - Sets CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1 so the host owns routing.
 * - Overrides ANTHROPIC_BASE_URL only when `baseUrl` is a non-empty string;
 *   otherwise the parent value is copied as-is (BASE_URL ownership needs env
 *   provenance, which is a later stage).
 * - Gate KHY_CLAUDE_PROVIDER_ENV_POLICY: default on; 0/false/off/no returns the
 *   input reference for a byte-for-byte fallback.
 */
function buildProviderGuardedEnv(parentEnv, options) {
  const opts = options || {};
  const gateEnv = opts.envOverrides || parentEnv;
  if (!isProviderEnvPolicyEnabled(gateEnv)) return parentEnv;
  const src = parentEnv == null ? {} : parentEnv;
  const allow = _allowSet(opts.allow);
  const allowProviders = _allowSet(opts.allowProviders);
  const out = {};
  for (const key of Object.keys(src)) {
    const upper = key.toUpperCase();
    const permitted =
      (allow && allow.has(upper)) || (allowProviders && allowProviders.has(upper));
    if (!isProviderRedirectName(key) || permitted) {
      out[key] = src[key];
    }
  }
  out.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = '1';
  if (typeof opts.baseUrl === 'string' && opts.baseUrl.trim()) {
    out.ANTHROPIC_BASE_URL = opts.baseUrl.trim();
  }
  return out;
}

module.exports = {
  isEnabled,
  isSensitiveName,
  buildChildEnv,
  PROVIDER_REDIRECT_EXACT,
  PROVIDER_REDIRECT_PREFIXES,
  isProviderRedirectName,
  isProviderEnvPolicyEnabled,
  buildProviderGuardedEnv,
};
