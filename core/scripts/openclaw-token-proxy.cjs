'use strict';

/**
 * Minimal loopback OpenAI-compatible token-injection proxy.
 *
 * PC clients (ZCode / KhyAiHub) call http://127.0.0.1:8899/v1/...
 * This process injects the real Amoo/OpenClaw bearer token and forwards to the
 * upstream OpenClaw HTTP server (default http://127.0.0.1:18789).
 *
 * The token is never logged, persisted, or returned to clients.
 */
const http = require('http');
const path = require('path');

const DEFAULT_PORT = 8899;
const DEFAULT_UPSTREAM_PORT = 18789;
const DEFAULT_UPSTREAM = `http://127.0.0.1:${DEFAULT_UPSTREAM_PORT}`;
const MAX_BODY_BYTES = 8 * 1024 * 1024;

function resolveToken(env = process.env) {
  const explicit = String(env.KHY_AMOO_API_TOKEN || '').trim();
  if (explicit) return { ok: true, token: explicit, source: 'env' };
  try {
    const { resolveAmooApiToken } = require(path.join(
      __dirname, '../core/runtime/node/backend/src/services/domain/network/phone/amooTokenSource',
    ));
    return resolveAmooApiToken(env);
  } catch {
    return { ok: false, code: 'amoo_token_not_configured' };
  }
}

function createProxyServer(options = {}) {
  const env = options.env || process.env;
  const resolved = options.token
    ? { ok: true, token: options.token, source: 'option' }
    : resolveToken(env);
  if (!resolved.ok) {
    const error = new Error('Amoo/OpenClaw API token 未配置：设置 KHY_AMOO_API_TOKEN，或在 ZCode 配置 8899 provider');
    error.code = resolved.code || 'amoo_token_not_configured';
    throw error;
  }
  const upstream = new URL(options.upstream || env.KHY_AMOO_UPSTREAM_BASE_URL || DEFAULT_UPSTREAM);
  if (upstream.protocol !== 'http:' && upstream.protocol !== 'https:') {
    throw new Error('KHY_AMOO_UPSTREAM_BASE_URL 只支持 http/https');
  }
  const token = resolved.token;

  return http.createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (!pathname.startsWith('/v1/')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'not_found' }));
      return;
    }
    const incomingAuth = String(req.headers.authorization || '');
    if (incomingAuth && incomingAuth !== `Bearer ${token}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'invalid_token' }));
      return;
    }
    const headers = {
      ...req.headers,
      authorization: `Bearer ${token}`,
      host: upstream.host,
    };
    delete headers['content-length'];
    delete headers.connection;
    const upstreamReq = http.request({
      protocol: upstream.protocol,
      hostname: upstream.hostname,
      port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80),
      method: req.method,
      path: pathname + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''),
      headers,
    }, (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    });
    upstreamReq.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'upstream_unavailable' }));
    });
    let received = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      received += chunk.length;
      if (received > MAX_BODY_BYTES) {
        upstreamReq.destroy();
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'body_too_large' }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => upstreamReq.end(Buffer.concat(chunks)));
  });
}

if (require.main === module) {
  const port = Number.parseInt(process.env.KHY_OPENCLAW_LOCAL_PORT || String(DEFAULT_PORT), 10);
  const server = createProxyServer();
  server.listen(port, '127.0.0.1', () => {
    console.log(`[openclaw-token-proxy] listening on http://127.0.0.1:${port}/v1`);
  });
  server.on('error', (error) => {
    console.error(`[openclaw-token-proxy] ${error.code || error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { createProxyServer, resolveToken, DEFAULT_PORT, DEFAULT_UPSTREAM };
