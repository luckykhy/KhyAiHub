'use strict';

/**
 * proxyRuntimeStatus.js — runtime status document for the reverse proxy.
 *
 * Extracted from proxyServer.js (R4 headroom). The document is the discovery
 * contract external agents use: `endpoint` is the gateway origin without a
 * `/v1` suffix, matching proxyAccess.resolveProxyAccess().
 *
 * write/clear take the target file list explicitly so the caller keeps the
 * dataHome + legacy dual-write byte semantics.
 */

const fs = require('fs');
const path = require('path');

const maskToken = require('../../utils/maskToken');
const ensureDir = require('../../utils/mkdirpSync');

function buildRuntimeStatus(config = {}, authToken = '') {
  const host = config.host || '127.0.0.1';
  const httpInfo = config.http?.enabled
    ? {
        enabled: true,
        port: config.http.port,
        host,
        url: `http://${host}:${config.http.port}`,
      }
    : { enabled: false, port: null, host, url: '' };
  const httpsInfo = config.https?.enabled
    ? {
        enabled: true,
        port: config.https.port,
        host,
        url: `https://${host}:${config.https.port}`,
        certSource: config.https.certSource || '',
        certFile: config.https.certFile || '',
        keyFile: config.https.keyFile || '',
      }
    : { enabled: false, port: null, host, url: '', certSource: '', certFile: '', keyFile: '' };
  const mode =
    httpInfo.enabled && httpsInfo.enabled ? 'dual' : httpsInfo.enabled ? 'https-only' : 'http-only';
  return {
    mode,
    host,
    http: httpInfo,
    https: httpsInfo,
    authTokenMasked: maskToken(authToken),
  };
}

/**
 * Prefer the HTTP origin when it is enabled (local CLI clients avoid
 * self-signed TLS); fall back to HTTPS for https-only setups.
 *
 * @param {object} runtime - buildRuntimeStatus() result
 * @returns {string} origin without trailing slash, '' when nothing is enabled
 */
function resolveRuntimeEndpoint(runtime) {
  if (runtime?.http?.enabled && runtime.http.url) {
    return String(runtime.http.url).replace(/\/+$/, '');
  }
  if (runtime?.https?.enabled && runtime.https.url) {
    return String(runtime.https.url).replace(/\/+$/, '');
  }
  return '';
}

function buildRuntimePayload(runtime, startedAt = 0) {
  return {
    pid: process.pid,
    bootId: process.env.KHY_PROXY_BOOT_ID || '',
    host: runtime?.host || '127.0.0.1',
    port:
      runtime?.http?.enabled && Number.isFinite(runtime.http.port)
        ? runtime.http.port
        : runtime?.https?.port || null,
    httpPort: runtime?.http?.enabled ? runtime.http.port : null,
    httpsPort: runtime?.https?.enabled ? runtime.https.port : null,
    httpsEnabled: runtime?.https?.enabled === true,
    httpsOnly: runtime?.https?.enabled === true && runtime?.http?.enabled !== true,
    mode: runtime?.mode || 'http-only',
    endpoint: resolveRuntimeEndpoint(runtime),
    dataHome: runtime?.dataHome || '',
    startedAt: startedAt || Date.now(),
    heartbeatAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function writeRuntimeStatus(runtime, files = [], startedAt = 0) {
  const serialized = JSON.stringify(buildRuntimePayload(runtime, startedAt), null, 2);
  for (const filePath of files) {
    try {
      ensureDir(path.dirname(filePath));
      fs.writeFileSync(filePath, serialized, 'utf-8');
    } catch {
      /* best effort */
    }
  }
}

function clearRuntimeStatus(files = []) {
  for (const filePath of files) {
    try {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    } catch {
      /* best effort */
    }
  }
}

module.exports = {
  buildRuntimeStatus,
  buildRuntimePayload,
  resolveRuntimeEndpoint,
  writeRuntimeStatus,
  clearRuntimeStatus,
};
