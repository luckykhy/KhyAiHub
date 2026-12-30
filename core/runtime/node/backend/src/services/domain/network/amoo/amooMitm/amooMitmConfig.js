'use strict';

const { LOOPBACK_HOST } = require('../amooBridgeConfig');

const DEFAULTS = Object.freeze({
  HOST: LOOPBACK_HOST,
  PORT: 8443,
  TIMEOUT_MS: 20000,
  MAX_REQUEST_BYTES: 8 * 1024 * 1024,
  MAX_RESPONSE_BYTES: 16 * 1024 * 1024,
  ALLOWED_SUFFIXES: Object.freeze(['.stepos.com', '.stepaos.com', '.zyql.com']),
});

function readInt(env, name, fallback, min, max) {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === '') return fallback;
  const value = Number.parseInt(String(raw), 10);
  return Number.isFinite(value) && value >= min && value <= max ? value : fallback;
}

function resolveAmooMitmConfig(env = process.env) {
  const host = String(env.KHY_AMOO_MITM_HOST || DEFAULTS.HOST).trim() || DEFAULTS.HOST;
  const port = readInt(env, 'KHY_AMOO_MITM_PORT', DEFAULTS.PORT, 1, 65535);
  return {
    host,
    port,
    timeoutMs: readInt(env, 'KHY_AMOO_MITM_TIMEOUT_MS', DEFAULTS.TIMEOUT_MS, 1000, 120000),
    token: String(env.KHY_AMOO_MITM_TOKEN || ''),
    allowedSuffixes: DEFAULTS.ALLOWED_SUFFIXES.slice(),
  };
}

module.exports = { DEFAULTS, resolveAmooMitmConfig };
