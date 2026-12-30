'use strict';

/**
 * clientEndpoints.js — per-app shaping of the gateway endpoint.
 *
 * The gateway origin is the single discovery value (proxy_server_runtime.json
 * `endpoint`, no `/v1`). Each external CLI expects a different base-URL shape;
 * getting this wrong is invisible until the app 404s:
 *
 *   Claude Code  ANTHROPIC_BASE_URL → origin (client appends /v1/messages)
 *   Gemini CLI   base URL           → origin (client appends /v1beta/models/…)
 *   Codex        base_url           → origin + /v1
 *   others       provider baseURL   → origin + /v1
 */

const ORIGIN_APPS = new Set(['claude-code', 'gemini']);

/**
 * @param {string} app - ccSwitch app key
 * @param {string} origin - gateway origin, e.g. http://127.0.0.1:9100
 * @returns {string}
 */
function endpointForApp(app, origin) {
  const base = String(origin || '')
    .trim()
    .replace(/\/+$/, '');
  if (!base) {
    return '';
  }
  if (ORIGIN_APPS.has(String(app || ''))) {
    return base;
  }
  // Already shaped (a card or caller supplied /v1) → do not double-append.
  if (/\/v\d+$/.test(base)) {
    return base;
  }
  return `${base}/v1`;
}

module.exports = { endpointForApp, ORIGIN_APPS };
