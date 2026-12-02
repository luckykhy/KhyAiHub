'use strict';

const http = require('node:http');
const https = require('node:https');
const { DEFAULTS } = require('./amooMitmConfig');
const { validateRelayRequest, createPublicLookup } = require('./amooMitmPolicy');

const HOP_BY_HOP = new Set([
  'connection', 'proxy-connection', 'keep-alive', 'transfer-encoding', 'te',
  'trailer', 'upgrade', 'host', 'content-length', 'proxy-authorization',
  'x-khy-amoo-mitm', 'x-khy-amoo-host', 'x-khy-amoo-port', 'x-khy-amoo-path',
]);

function sendJson(res, status, value) {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    Connection: 'close',
  });
  res.end(body);
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on('data', (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > maxBytes) {
        failed = true;
        chunks.length = 0;
        reject(new Error('request_too_large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!failed) resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

function defaultForward({ host, port, method, path, headers, body, timeoutMs, lookup }) {
  return new Promise((resolve, reject) => {
    const transport = port === 443 ? https : http;
    const request = transport.request({
      hostname: host,
      port,
      method,
      path,
      headers,
      timeout: timeoutMs,
      lookup: lookup || createPublicLookup(),
    }, (response) => {
      resolve({
        status: response.statusCode || 502,
        headers: response.headers,
        contentLength: Number.isFinite(Number(response.headers['content-length']))
          ? Number(response.headers['content-length']) : -1,
        stream: response,
      });
    });
    request.on('timeout', () => request.destroy(new Error('upstream_timeout')));
    request.on('error', reject);
    if (body && body.length) request.write(body);
    request.end();
  });
}

function createAmooMitmServer(options = {}) {
  const token = String(options.token || '');
  const allowedSuffixes = options.allowedSuffixes || DEFAULTS.ALLOWED_SUFFIXES;
  const timeoutMs = options.timeoutMs || DEFAULTS.TIMEOUT_MS;
  const lookup = options.lookup || createPublicLookup();
  const forward = options.forward || defaultForward;
  const metrics = { requests: 0, failures: 0, bytesIn: 0, bytesOut: 0 };

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    try {
      const validated = validateRelayRequest({
        headers: req.headers,
        token,
        allowedSuffixes,
      });
      if (!validated.ok) {
        sendJson(res, validated.status, { ok: false, code: validated.code });
        return;
      }
      if (!String(req.url || '/').startsWith('/') || String(req.url).startsWith('//')) {
        sendJson(res, 400, { ok: false, code: 'invalid_path' });
        return;
      }
      const body = await readBody(req, DEFAULTS.MAX_REQUEST_BYTES);
      const headers = {};
      for (const [name, value] of Object.entries(req.headers)) {
        if (HOP_BY_HOP.has(name.toLowerCase()) || value === undefined) continue;
        headers[name] = value;
      }
      const originalAuth = req.headers['x-khy-amoo-original-authorization'];
      if (originalAuth) headers.authorization = originalAuth;
      delete headers['x-khy-amoo-original-authorization'];
      headers.host = validated.host;
      headers['accept-encoding'] = 'identity';
      const upstream = await forward({
        host: validated.host,
        port: validated.port,
        method: req.method || 'GET',
        path: req.url,
        headers,
        body,
        timeoutMs,
        lookup,
      });
      const responseHeaders = {};
      for (const [name, value] of Object.entries(upstream.headers || {})) {
        const lower = name.toLowerCase();
        if (HOP_BY_HOP.has(lower) || lower === 'content-encoding' && value === 'identity') continue;
        responseHeaders[name] = value;
      }
      const contentLength = Buffer.isBuffer(upstream.body)
        ? upstream.body.length
        : Number(upstream.contentLength);
      if (Number.isInteger(contentLength) && contentLength >= 0) {
        responseHeaders['Content-Length'] = contentLength;
      }
      responseHeaders.Connection = 'close';
      res.writeHead(upstream.status, responseHeaders);
      metrics.requests += 1;
      metrics.bytesIn += body.length;
      if (upstream.status < 200 || upstream.status >= 400) metrics.failures += 1;
      if (upstream.stream && typeof upstream.stream.pipe === 'function') {
        let bytesOut = 0;
        upstream.stream.on('data', (chunk) => { bytesOut += chunk.length; });
        const complete = () => {
          metrics.bytesOut += bytesOut;
          metrics.lastDurationMs = Date.now() - started;
        };
        res.once('finish', complete);
        upstream.stream.once('error', () => res.destroy());
        upstream.stream.pipe(res);
      } else {
        const responseBody = upstream.body || Buffer.alloc(0);
        metrics.bytesOut += responseBody.length;
        metrics.lastDurationMs = Date.now() - started;
        res.end(responseBody);
      }
    } catch (error) {
      metrics.failures += 1;
      metrics.lastDurationMs = Date.now() - started;
      if (!res.headersSent) {
        sendJson(res, error && error.message === 'request_too_large' ? 413 : 502, {
          ok: false,
          code: error && error.message === 'request_too_large'
            ? 'request_too_large' : 'relay_failed',
        });
      } else {
        res.destroy();
      }
    }
  });
  server.metrics = () => ({ ...metrics });
  return server;
}

module.exports = { createAmooMitmServer, defaultForward, readBody, sendJson };
