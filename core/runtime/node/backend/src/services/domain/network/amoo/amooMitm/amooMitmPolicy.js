'use strict';

const { DEFAULTS } = require('./amooMitmConfig');
const dns = require('node:dns');
const net = require('node:net');

function isPublicAddress(address) {
  const value = String(address || '').toLowerCase().split('%')[0];
  if (net.isIP(value) === 4) {
    const [a, b, c] = value.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 192 && b === 0 && (c === 0 || c === 2))
      || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
      || (a === 203 && b === 0 && c === 113));
  }
  if (net.isIP(value) === 6) {
    if (value === '::' || value === '::1' || value.startsWith('fe80:')
        || value.startsWith('fc') || value.startsWith('fd') || value.startsWith('ff')) {
      return false;
    }
    // IPv4-mapped IPv6 must be checked as IPv4.
    if (value.startsWith('::ffff:')) return isPublicAddress(value.slice(7));
  }
  return false;
}

function createPublicLookup({ lookup = dns.lookup } = {}) {
  return (hostname, options, callback) => {
    lookup(hostname, { all: true }, (error, addresses) => {
      if (error) return callback(error);
      const publicAddresses = (addresses || []).filter((entry) => isPublicAddress(entry.address));
      if (!publicAddresses.length) {
        return callback(new Error('target_resolved_to_non_public_address'));
      }
      if (options && options.all) return callback(null, publicAddresses);
      return callback(null, publicAddresses[0].address, publicAddresses[0].family);
    });
  };
}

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

module.exports = {
  safeEqual,
  normalizeHost,
  isAllowedHost,
  isPublicAddress,
  createPublicLookup,
  validateRelayRequest,
};
