'use strict';

const { DEFAULTS } = require('./amooMitmConfig');

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ''), 'utf8');
  const b = Buffer.from(String(right || ''), 'utf8');
  return a.length === b.length && require('crypto').timingSafeEqual(a, b);
}

function normalizeHost(value) {
  return String(value || '').trim().toLowerCase().replace(/\.$/, '');
}

function isAllowedHost(host, suffixes = DEFAULTS.ALLOWED_SUFFIXES) {
  const normalized = normalizeHost(host);
  if (!normalized || normalized.length > 253 || /[\s/\\@]/.test(normalized)) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(normalized) || normalized.includes(':')) return false;
  return suffixes.some((suffix) => {
    const tail = String(suffix).toLowerCase();
    return normalized === tail.replace(/^\./, '') || normalized.endsWith(tail);
  });
}

function validateRelayRequest({ headers = {}, token, allowedSuffixes } = {}) {
  const authorization = String(headers.authorization || '');
  if (!token || !authorization.startsWith('Bearer ') ||
      !safeEqual(authorization.slice(7), token)) {
    return { ok: false, status: 401, code: 'invalid_relay_token' };
  }
  if (String(headers['x-khy-amoo-mitm'] || '') !== '1') {
    return { ok: false, status: 400, code: 'not_mitm_relay' };
  }
  const host = normalizeHost(headers['x-khy-amoo-host']);
  const port = Number.parseInt(String(headers['x-khy-amoo-port'] || ''), 10);
  if (!isAllowedHost(host, allowedSuffixes) || port !== 443) {
    return { ok: false, status: 403, code: 'target_not_allowed' };
  }
  const path = String(headers['x-khy-amoo-path'] || '/');
  if (!path.startsWith('/') || path.startsWith('//') || /[\r\n]/.test(path)) {
    return { ok: false, status: 400, code: 'invalid_path' };
  }
  return { ok: true, host, port, path };
}

module.exports = { safeEqual, normalizeHost, isAllowedHost, validateRelayRequest };
