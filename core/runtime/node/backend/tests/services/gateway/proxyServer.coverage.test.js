'use strict';

/**
 * proxyServer.coverage.test.js — drives the exported surface of
 * src/services/gateway/proxyServer.js over REAL HTTP on a dynamically probed
 * port (listen(0) net probe, zero hardcoded ports):
 *
 *   - `start` / `stop` / `isRunning` / `getPort` / `getRuntimeStatus` including
 *     the runtime-status file write + unlink side effects;
 *   - every `resolveStartConfig` / `loadTlsCredentials` rejection path
 *     (both protocols disabled, invalid HTTP port, port conflict, HTTPS without
 *     a certificate, a cert file without a key file, missing cert/key files);
 *   - the http-only / https-only / dual `buildRuntimeStatus` shapes;
 *   - POST /v1/chat/completions (non-stream + SSE + tool_calls + reservoir
 *     cache + low-tier prompt squeezing + failure paths);
 *   - POST /v1/messages (Anthropic), /v1/responses (Codex/Responses state
 *     machine, incl. previous_response_id chaining) and the Gemini
 *     :generateContent route;
 *   - GET /v1/models aggregation (dedup, relay raw passthrough, trae aliases);
 *   - body-size limit → 413, malformed JSON → 500, unknown route → 404,
 *     OPTIONS preflight → 204, quota enforcement → 429.
 *
 * The gateway, the training/habit writers and the quota enforcer are mocked so
 * the matrix stays hermetic; the auth file lives under the jest-pinned
 * KHY_DATA_HOME and os.homedir() is pointed at a throwaway dir.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');

const PROXY = path.resolve(__dirname, '../../../src/services/gateway/proxyServer');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = addr && typeof addr === 'object' ? addr.port : null;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
    server.on('error', reject);
  });
}

/** Collect the full (possibly SSE) body of a response. */
function readBody(res) {
  return new Promise((resolve, reject) => {
    let data = '';
    res.setEncoding('utf8');
    res.on('data', (c) => (data += c));
    res.on('end', () => resolve(data));
    res.on('error', reject);
  });
}

function request({ port, method = 'POST', pathname, token, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
    const h = { ...headers };
    if (token) h.Authorization = `Bearer ${token}`;
    if (payload !== null) h['Content-Type'] = 'application/json';
    const req = http.request(
      { hostname: '127.0.0.1', port, path: pathname, method, headers: h, timeout: 8000 },
      async (res) => {
        const text = await readBody(res);
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          /* SSE / non-JSON */
        }
        resolve({ statusCode: res.statusCode, headers: res.headers, text, json });
      }
    );
    req.on('timeout', () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

/** Split an SSE body into `{ event, data }` records. */
function parseSse(text) {
  return String(text || '')
    .split('\n\n')
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const eventMatch = /^event:\s*(.+)$/m.exec(block);
      const dataMatch = /^data:\s*(.+)$/m.exec(block);
      let data = null;
      if (dataMatch) {
        try {
          data = JSON.parse(dataMatch[1]);
        } catch {
          data = dataMatch[1];
        }
      }
      return { event: eventMatch ? eventMatch[1] : null, data, raw: block };
    });
}

const MODELS_BY_KEY = {
  kiro: [{ id: 'kiro-model', name: 'Kiro Model', description: 'from kiro' }],
  relay_api: [
    { id: 'relay-a', name: 'Relay A', description: 'from relay', isDefault: true },
    { id: 'relay-b' },
  ],
  trae: [{ id: 'trae-model', name: 'Trae Model' }],
};

describe('proxyServer · lifecycle + config resolution', () => {
  const originalEnv = { ...process.env };
  let tempHome = null;
  let homedirSpy = null;
  let proxy = null;
  let authFile = null;
  let runtimeFile = null;
  let started = null;
  let gatewayMock;

  beforeEach(() => {
    jest.resetModules();
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-proxy-cov-'));
    homedirSpy = jest.spyOn(os, 'homedir').mockReturnValue(tempHome);
    process.env.HOME = tempHome;
    process.env.KHY_DATA_HOME = path.join(tempHome, '.khy');
    delete process.env.PROXY_AUTH_TOKEN;
    delete process.env.PROXY_AUTH_TOKENS;
    delete process.env.PROXY_PORT;
    delete process.env.PROXY_HOST;
    delete process.env.PROXY_HTTPS_ONLY;
    delete process.env.PROXY_ENABLE_HTTPS;
    delete process.env.PROXY_ENABLE_HTTP;
    delete process.env.PROXY_HTTPS_PORT;
    delete process.env.PROXY_TLS_CERT_FILE;
    delete process.env.PROXY_TLS_KEY_FILE;
    delete process.env.PROXY_TLS_CERT_PEM;
    delete process.env.PROXY_TLS_KEY_PEM;
    delete process.env.PROXY_WEBSEARCH_INTERCEPT;
    delete process.env.PROXY_RESERVOIR_ENABLED;
    delete process.env.PROXY_RESERVOIR_TTL_MS;
    delete process.env.PROXY_RESERVOIR_MAX_ENTRIES;
    delete process.env.PROXY_LOW_MODEL_MAX_CHARS;
    delete process.env.PROXY_LOW_TIER_MAX_TOKENS;
    delete process.env.PROXY_MODEL_ALLOWLIST;
    delete process.env.RESPONSES_STORE_STRICT;
    delete process.env.KHY_UCB_ROUTING;

    authFile = path.join(process.env.KHY_DATA_HOME, 'proxy_server_auth.json');
    runtimeFile = path.join(process.env.KHY_DATA_HOME, 'proxy_server_runtime.json');
    for (const p of [authFile, runtimeFile, path.join(tempHome, '.khyquant', 'proxy_server_auth.json')]) {
      try {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch {
        /* ignore */
      }
    }

    gatewayMock = {
      _initialized: true,
      isInitialized() {
        return this._initialized;
      },
      init: jest.fn(async () => {}),
      generate: jest.fn(async () => ({
        success: true,
        content: 'hello from the mocked gateway',
        model: 'gpt-4o',
        provider: 'api',
      })),
      listModels: jest.fn(async (key) => MODELS_BY_KEY[key] || []),
      getAdapters: jest.fn(() => []),
    };

    jest.doMock(path.resolve(__dirname, '../../../src/services/gateway/aiGateway'), () => gatewayMock);
    jest.doMock(path.resolve(__dirname, '../../../src/services/modelTrainingService'), () => ({
      recordConversation: jest.fn(() => ({ accepted: true })),
    }));
    jest.doMock(path.resolve(__dirname, '../../../src/services/usageHabitService'), () => ({
      recordModelUsage: jest.fn(),
      recordInteraction: jest.fn(),
    }));
    jest.doMock(path.resolve(__dirname, '../../../src/services/gateway/customerQuotaEnforcer'), () => ({
      enforce: jest.fn(() => ({ allowed: true, customer: null })),
      recordUsage: jest.fn(),
    }));

    proxy = require(PROXY);
  });

  afterEach(async () => {
    if (proxy && typeof proxy.stop === 'function') {
      try {
        await proxy.stop();
      } catch {
        /* ignore */
      }
    }
    if (homedirSpy) {
      homedirSpy.mockRestore();
      homedirSpy = null;
    }
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key];
    }
    for (const [key, value] of Object.entries(originalEnv)) {
      process.env[key] = value;
    }
    if (tempHome && fs.existsSync(tempHome)) {
      fs.rmSync(tempHome, { recursive: true, force: true });
    }
    proxy = null;
    started = null;
  });

  async function startOn(port, options = {}) {
    started = await proxy.start({ host: '127.0.0.1', port, ...options });
    return started;
  }

  test('start() binds the requested port and reports the http-only runtime', async () => {
    const port = await getFreePort();
    const out = await startOn(port);
    expect(out.port).toBe(port);
    expect(out.host).toBe('127.0.0.1');
    expect(out.mode).toBe('http-only');
    expect(out.http).toEqual({
      enabled: true,
      port,
      host: '127.0.0.1',
      url: `http://127.0.0.1:${port}`,
    });
    expect(out.https.enabled).toBe(false);
    expect(out.authToken).toMatch(/^khy-/);
    expect(out.authTokenMasked).toContain('***');
    expect(out.generatedToken).toBe(true);
    expect(out.authTokenSource).toBe('generated');
    expect(out.tokenCount).toBe(1);
    expect(proxy.isRunning()).toBe(true);
    expect(proxy.getPort()).toBe(port);
  });

  test('start() persists the runtime status file and stop() removes it', async () => {
    const port = await getFreePort();
    await startOn(port);
    expect(fs.existsSync(runtimeFile)).toBe(true);
    const parsed = JSON.parse(fs.readFileSync(runtimeFile, 'utf-8'));
    expect(parsed).toMatchObject({
      pid: process.pid,
      host: '127.0.0.1',
      port,
      httpPort: port,
      httpsPort: null,
      httpsEnabled: false,
      httpsOnly: false,
      mode: 'http-only',
    });
    expect(typeof parsed.startedAt).toBe('number');

    const status = proxy.getRuntimeStatus();
    expect(status.mode).toBe('http-only');
    expect(status.http.port).toBe(port);

    await proxy.stop();
    expect(fs.existsSync(runtimeFile)).toBe(false);
    expect(proxy.isRunning()).toBe(false);
  });

  test('a second start() while running throws and leaves the first server intact', async () => {
    const port = await getFreePort();
    await startOn(port);
    await expect(proxy.start({ host: '127.0.0.1', port })).rejects.toThrow(
      'Proxy server already running'
    );
    expect(proxy.isRunning()).toBe(true);
    expect(proxy.getPort()).toBe(port);
  });

  test('getPort() falls back to PROXY_PORT / 9100 when nothing is running', async () => {
    expect(proxy.getPort()).toBe(9100);
    process.env.PROXY_PORT = '4321';
    expect(proxy.getPort()).toBe(4321);
    process.env.PROXY_PORT = 'not-a-port';
    expect(proxy.getPort()).toBe(9100);
    process.env.PROXY_PORT = '99999';
    expect(proxy.getPort()).toBe(9100);
  });

  test('getRuntimeStatus() reports the resolved fallback config while stopped', async () => {
    const status = proxy.getRuntimeStatus();
    expect(status.mode).toBe('http-only');
    expect(status.host).toBe('127.0.0.1');
    expect(status.http.enabled).toBe(true);
    expect(status.http.port).toBe(9100);
    expect(status.https.enabled).toBe(false);
    expect(status.authTokenMasked).toContain('***');
  });

  test('getRuntimeStatus() reports https-only and dual shapes from env', async () => {
    process.env.PROXY_TLS_CERT_PEM = 'cert';
    process.env.PROXY_TLS_KEY_PEM = 'key';
    process.env.PROXY_ENABLE_HTTPS = '1';
    process.env.PROXY_HTTPS_ONLY = '1';
    process.env.PROXY_HTTPS_PORT = '9443';
    const only = proxy.getRuntimeStatus();
    expect(only.mode).toBe('https-only');
    expect(only.http.enabled).toBe(false);
    expect(only.http.port).toBeNull();
    expect(only.https.enabled).toBe(true);
    expect(only.https.port).toBe(9443);
    expect(only.https.url).toBe('https://127.0.0.1:9443');

    delete process.env.PROXY_HTTPS_ONLY;
    const dual = proxy.getRuntimeStatus();
    expect(dual.mode).toBe('dual');
    expect(dual.http.enabled).toBe(true);
    expect(dual.http.port).toBe(9100);
    // PROXY_HTTPS_PORT still wins over the derived basePort+1.
    expect(dual.https.port).toBe(9443);
  });

  test('start() rejects a config with both protocols disabled', async () => {
    process.env.PROXY_ENABLE_HTTP = '0';
    await expect(proxy.start({ host: '127.0.0.1', port: 9100 })).rejects.toThrow(
      'HTTP 与 HTTPS 不能同时禁用'
    );
    expect(proxy.isRunning()).toBe(false);
  });

  test('an out-of-range requested port silently falls back to the default 9100', async () => {
    const out = await proxy.start({ host: '127.0.0.1', port: 70000 });
    // toPort() rejects >65535 and returns the fallback, so start() succeeds on 9100.
    expect(out.port).toBe(9100);
    expect(out.http.port).toBe(9100);
    expect(proxy.isRunning()).toBe(true);
    await proxy.stop();
    expect(proxy.isRunning()).toBe(false);
  });

  test('start() rejects an HTTP/HTTPS port collision', async () => {
    await expect(
      proxy.start({ host: '127.0.0.1', port: 9100, https: true, httpsPort: 9100 })
    ).rejects.toThrow('HTTP 与 HTTPS 端口冲突: 9100');
    expect(proxy.isRunning()).toBe(false);
  });

  test('start() rejects HTTPS without any certificate material', async () => {
    await expect(proxy.start({ host: '127.0.0.1', port: 9100, https: true })).rejects.toThrow(
      /HTTPS 已启用，但未配置证书/
    );
    expect(proxy.isRunning()).toBe(false);
  });

  test('start() rejects a half-configured HTTPS file pair and missing files', async () => {
    process.env.PROXY_ENABLE_HTTPS = '1';
    process.env.PROXY_TLS_CERT_FILE = path.join(tempHome, 'cert.pem');
    await expect(proxy.start({ host: '127.0.0.1', port: 9100 })).rejects.toThrow(
      'HTTPS 需要同时提供证书与私钥：PROXY_TLS_CERT_FILE + PROXY_TLS_KEY_FILE'
    );

    process.env.PROXY_TLS_KEY_FILE = path.join(tempHome, 'key.pem');
    await expect(proxy.start({ host: '127.0.0.1', port: 9100 })).rejects.toThrow(
      `HTTPS 证书文件不存在: ${path.join(tempHome, 'cert.pem')}`
    );

    fs.writeFileSync(path.join(tempHome, 'cert.pem'), 'cert', 'utf8');
    await expect(proxy.start({ host: '127.0.0.1', port: 9100 })).rejects.toThrow(
      `HTTPS 私钥文件不存在: ${path.join(tempHome, 'key.pem')}`
    );
    expect(proxy.isRunning()).toBe(false);
  });

  test('an inline PEM pair satisfies the certificate requirement (no file IO)', async () => {
    process.env.PROXY_ENABLE_HTTPS = '1';
    // Non-PEM placeholders: loadTlsCredentials only checks the strings are
    // non-empty, and no server is started here (so nothing parses them).
    process.env.PROXY_TLS_CERT_PEM = 'inline-cert-placeholder';
    process.env.PROXY_TLS_KEY_PEM = 'inline-key-placeholder';
    // resolveStartConfig now succeeds; the server itself is not started here.
    const status = proxy.getRuntimeStatus();
    expect(status.mode).toBe('dual');
    expect(status.https.certSource).toBe('env-pem');
    expect(status.https.certFile).toBe('');
  });
});

describe('proxyServer · HTTP route matrix', () => {
  const originalEnv = { ...process.env };
  let tempHome = null;
  let homedirSpy = null;
  let proxy = null;
  let started = null;
  let gatewayMock;
  let quotaMock;

  beforeEach(() => {
    jest.resetModules();
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-proxy-cov-'));
    homedirSpy = jest.spyOn(os, 'homedir').mockReturnValue(tempHome);
    process.env.HOME = tempHome;
    process.env.KHY_DATA_HOME = path.join(tempHome, '.khy');
    delete process.env.PROXY_AUTH_TOKEN;
    delete process.env.PROXY_AUTH_TOKENS;
    delete process.env.PROXY_RESERVOIR_ENABLED;
    delete process.env.PROXY_RESERVOIR_TTL_MS;
    delete process.env.PROXY_RESERVOIR_MAX_ENTRIES;
    delete process.env.PROXY_LOW_MODEL_MAX_CHARS;
    delete process.env.PROXY_LOW_TIER_MAX_TOKENS;
    delete process.env.PROXY_EXPOSE_RAW_RELAY_MODELS;
    delete process.env.PROXY_MODEL_ALLOWLIST;
    delete process.env.PROXY_WEBSEARCH_INTERCEPT;
    delete process.env.RESPONSES_STORE_STRICT;
    delete process.env.PROXY_TOOL_DEBUG;

    gatewayMock = {
      _initialized: true,
      isInitialized() {
        return this._initialized;
      },
      init: jest.fn(async () => {}),
      generate: jest.fn(async () => ({
        success: true,
        content: 'hello from the mocked gateway',
        model: 'gpt-4o',
        provider: 'api',
        adapter: 'api',
      })),
      listModels: jest.fn(async (key) => MODELS_BY_KEY[key] || []),
      getAdapters: jest.fn(() => []),
    };
    quotaMock = {
      enforce: jest.fn(() => ({ allowed: true, customer: null })),
      recordUsage: jest.fn(),
    };

    jest.doMock(path.resolve(__dirname, '../../../src/services/gateway/aiGateway'), () => gatewayMock);
    jest.doMock(path.resolve(__dirname, '../../../src/services/modelTrainingService'), () => ({
      recordConversation: jest.fn(() => ({ accepted: true })),
    }));
    jest.doMock(path.resolve(__dirname, '../../../src/services/usageHabitService'), () => ({
      recordModelUsage: jest.fn(),
      recordInteraction: jest.fn(),
    }));
    jest.doMock(path.resolve(__dirname, '../../../src/services/gateway/customerQuotaEnforcer'), () => quotaMock);

    proxy = require(PROXY);
  });

  afterEach(async () => {
    if (proxy && typeof proxy.stop === 'function') {
      try {
        await proxy.stop();
      } catch {
        /* ignore */
      }
    }
    if (homedirSpy) {
      homedirSpy.mockRestore();
      homedirSpy = null;
    }
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key];
    }
    for (const [key, value] of Object.entries(originalEnv)) {
      process.env[key] = value;
    }
    if (tempHome && fs.existsSync(tempHome)) {
      fs.rmSync(tempHome, { recursive: true, force: true });
    }
    proxy = null;
    started = null;
  });

  async function boot() {
    const port = await getFreePort();
    started = await proxy.start({ host: '127.0.0.1', port });
    return started;
  }

  test('GET /health reports the adapter list, protocols and reservoir defaults', async () => {
    const s = await boot();
    const res = await request({ port: s.port, method: 'GET', pathname: '/health', token: s.authToken });
    expect(res.statusCode).toBe(200);
    expect(res.json.status).toBe('ok');
    expect(res.json.adapters).toContain('claude');
    expect(res.json.adapters).toContain('api');
    expect(Array.isArray(res.json.protocols)).toBe(true);
    expect(res.json.reservoir).toEqual({ enabled: true, size: 0, ttlMs: 300000, maxEntries: 500 });
    expect(res.json.runtime.mode).toBe('http-only');
  });

  test('GET /reservoir/stats mirrors the env knobs', async () => {
    const s = await boot();
    const res = await request({
      port: s.port,
      method: 'GET',
      pathname: '/reservoir/stats',
      token: s.authToken,
    });
    expect(res.json).toEqual({ enabled: true, size: 0, ttlMs: 300000, maxEntries: 500 });

    process.env.PROXY_RESERVOIR_ENABLED = 'false';
    process.env.PROXY_RESERVOIR_TTL_MS = '42000';
    process.env.PROXY_RESERVOIR_MAX_ENTRIES = '77';
    const res2 = await request({
      port: s.port,
      method: 'GET',
      pathname: '/reservoir/stats',
      token: s.authToken,
    });
    expect(res2.json).toEqual({ enabled: false, size: 0, ttlMs: 42000, maxEntries: 77 });
  });

  test('OPTIONS preflight is answered before auth with 204 + CORS headers', async () => {
    const s = await boot();
    const res = await request({
      port: s.port,
      method: 'OPTIONS',
      pathname: '/v1/chat/completions',
      headers: { Origin: 'http://localhost:3000' },
    });
    expect(res.statusCode).toBe(204);
    expect(String(res.headers['access-control-allow-methods'])).toContain('POST');
    expect(String(res.headers['access-control-allow-headers'])).toContain('Authorization');
  });

  test('an unknown route returns the 404 JSON body', async () => {
    const s = await boot();
    const res = await request({ port: s.port, method: 'GET', pathname: '/nope', token: s.authToken });
    expect(res.statusCode).toBe(404);
    expect(res.json).toEqual({ error: { message: 'Not found' } });
  });

  test('a malformed JSON body surfaces as a 500 with the parser message', async () => {
    const s = await boot();
    const res = await request({
      port: s.port,
      pathname: '/v1/chat/completions',
      token: s.authToken,
      body: '{not json',
    });
    expect(res.statusCode).toBe(500);
    expect(res.json.error.message).toBe('Invalid JSON');
  });

  test('an oversized body is rejected with 413', async () => {
    const s = await boot();
    const huge = 'x'.repeat(51 * 1024 * 1024);
    const res = await request({
      port: s.port,
      pathname: '/v1/chat/completions',
      token: s.authToken,
      body: JSON.stringify({ model: 'api/gpt-4o', messages: [{ role: 'user', content: huge }] }),
    });
    expect(res.statusCode).toBe(413);
    expect(res.json.error.message).toBe('Request body too large');
  });

  test('a quota rejection short-circuits before the gateway is called', async () => {
    quotaMock.enforce.mockReturnValue({
      allowed: false,
      status: 429,
      message: 'quota exceeded',
      code: 'quota_exceeded',
      scope: 'customer',
      used: 10,
      limit: 5,
      month: '2026-11',
      details: { reason: 'quota_exceeded' },
    });
    const s = await boot();
    const res = await request({
      port: s.port,
      pathname: '/v1/chat/completions',
      token: s.authToken,
      body: { model: 'api/gpt-4o', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(res.statusCode).toBe(429);
    expect(res.json.error).toMatchObject({
      message: 'quota exceeded',
      type: 'quota_exceeded',
      code: 'quota_exceeded',
    });
    expect(res.json.error.quota).toEqual({
      scope: 'customer',
      used: 10,
      limit: 5,
      month: '2026-11',
    });
    expect(gatewayMock.generate).not.toHaveBeenCalled();
  });

  test('a disabled customer is reported with its own error type', async () => {
    quotaMock.enforce.mockReturnValue({
      allowed: false,
      status: 403,
      message: 'customer disabled',
      code: 'customer_disabled',
      details: { reason: 'customer_disabled' },
    });
    const s = await boot();
    const res = await request({
      port: s.port,
      pathname: '/v1/messages',
      token: s.authToken,
      body: { model: 'api/gpt-4o', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json.error.type).toBe('customer_disabled');
    expect(res.json.error.details).toEqual({ reason: 'customer_disabled' });
  });

  describe('POST /v1/chat/completions', () => {
    test('non-stream success returns the OpenAI envelope and records the sample', async () => {
      const s = await boot();
      const training = require(path.resolve(__dirname, '../../../src/services/modelTrainingService'));
      const res = await request({
        port: s.port,
        pathname: '/v1/chat/completions',
        token: s.authToken,
        body: {
          model: 'api/gpt-4o',
          messages: [
            { role: 'system', content: 'be terse' },
            { role: 'user', content: 'hello there' },
          ],
        },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json.object).toBe('chat.completion');
      expect(res.json.choices[0].message).toEqual({
        role: 'assistant',
        content: 'hello from the mocked gateway',
      });
      expect(res.json.choices[0].finish_reason).toBe('stop');
      expect(res.json.model).toBe('api/gpt-4o');
      expect(res.json.usage).toEqual({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
      expect(res.json.id).toMatch(/^chatcmpl-/);
      // The gateway really received the flattened prompt + system split.
      const [prompt, options] = gatewayMock.generate.mock.calls[0];
      expect(prompt).toBe('System: be terse\nuser: hello there');
      expect(options.system).toBe('be terse');
      expect(options.model).toBe('gpt-4o');
      expect(training.recordConversation).toHaveBeenCalledWith(
        'System: be terse\nuser: hello there',
        'hello from the mocked gateway',
        expect.objectContaining({ provider: 'api', model: 'api/gpt-4o' })
      );
    });

    test('a second identical request is served from the reservoir cache', async () => {
      const s = await boot();
      const body = {
        model: 'api/gpt-4o',
        messages: [{ role: 'user', content: 'cache me' }],
      };
      const first = await request({
        port: s.port,
        pathname: '/v1/chat/completions',
        token: s.authToken,
        body,
      });
      const second = await request({
        port: s.port,
        pathname: '/v1/chat/completions',
        token: s.authToken,
        body,
      });
      expect(first.statusCode).toBe(200);
      expect(second.statusCode).toBe(200);
      expect(second.json.id).toBe(first.json.id);
      expect(gatewayMock.generate).toHaveBeenCalledTimes(1);
    });

    test('a failing generation returns 500 with the upstream message', async () => {
      gatewayMock.generate.mockResolvedValue({ success: false, error: 'upstream exploded' });
      const s = await boot();
      const res = await request({
        port: s.port,
        pathname: '/v1/chat/completions',
        token: s.authToken,
        body: { model: 'api/gpt-4o', messages: [{ role: 'user', content: 'hi' }] },
      });
      expect(res.statusCode).toBe(500);
      expect(res.json.error.message).toBe('upstream exploded');
    });

    test('a missing messages array returns 400 before any routing', async () => {
      const s = await boot();
      const res = await request({
        port: s.port,
        pathname: '/v1/chat/completions',
        token: s.authToken,
        body: { model: 'api/gpt-4o' },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json).toEqual({ error: { message: 'messages required' } });
      expect(gatewayMock.generate).not.toHaveBeenCalled();
    });

    test('tool_use blocks become OpenAI tool_calls with finish_reason=tool_calls', async () => {
      gatewayMock.generate.mockResolvedValue({
        success: true,
        content: '',
        model: 'gpt-4o',
        toolUseBlocks: [{ id: 'call_1', name: 'get_weather', input: { city: 'SH' } }],
      });
      const s = await boot();
      const res = await request({
        port: s.port,
        pathname: '/v1/chat/completions',
        token: s.authToken,
        body: { model: 'api/gpt-4o', messages: [{ role: 'user', content: 'weather?' }] },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json.choices[0].finish_reason).toBe('tool_calls');
      expect(res.json.choices[0].message.tool_calls).toEqual([
        {
          id: 'call_1',
          type: 'function',
          function: { name: 'get_weather', arguments: '{"city":"SH"}' },
        },
      ]);
    });

    test('streaming emits chat.completion.chunk deltas then [DONE]', async () => {
      gatewayMock.generate.mockImplementation(async (_prompt, options) => {
        options.onChunk({ type: 'text', text: 'Hello' });
        options.onChunk({ type: 'text', text: ' world' });
        return { success: true, content: 'Hello world', model: 'gpt-4o' };
      });
      const s = await boot();
      const res = await request({
        port: s.port,
        pathname: '/v1/chat/completions',
        token: s.authToken,
        body: {
          model: 'api/gpt-4o',
          stream: true,
          messages: [{ role: 'user', content: 'hi' }],
        },
      });
      expect(res.statusCode).toBe(200);
      expect(String(res.headers['content-type'])).toContain('text/event-stream');
      const events = parseSse(res.text);
      const deltas = events
        .filter((e) => e.data && e.data.object === 'chat.completion.chunk')
        .map((e) => e.data.choices[0].delta.content);
      expect(deltas).toEqual(['Hello', ' world']);
      expect(events[events.length - 1].raw).toBe('data: [DONE]');
      // The final chunk carries the finish reason.
      expect(events[events.length - 2].data.choices[0].finish_reason).toBe('stop');
    });

    test('a streaming failure is reported as an in-band SSE error', async () => {
      gatewayMock.generate.mockResolvedValue({ success: false, error: 'stream blew up' });
      const s = await boot();
      const res = await request({
        port: s.port,
        pathname: '/v1/chat/completions',
        token: s.authToken,
        body: {
          model: 'api/gpt-4o',
          stream: true,
          messages: [{ role: 'user', content: 'hi' }],
        },
      });
      expect(res.statusCode).toBe(200);
      const events = parseSse(res.text);
      const err = events.find((e) => e.data && e.data.error);
      expect(err.data.error.message).toBe('stream blew up');
    });

    test('a low-tier route squeezes the prompt and caps maxTokens', async () => {
      const longText = 'y'.repeat(400);
      const s = await boot();
      const res = await request({
        port: s.port,
        pathname: '/v1/chat/completions',
        token: s.authToken,
        body: {
          model: 'api/llama-3-8b-instruct',
          max_tokens: 99999,
          messages: [
            { role: 'system', content: 'sys' },
            { role: 'user', content: `first\n\n\n\n${longText}` },
            { role: 'assistant', content: '   ' },
          ],
        },
      });
      expect(res.statusCode).toBe(200);
      const [prompt, options] = gatewayMock.generate.mock.calls[0];
      // `8b` matches the low-tier pattern → normalised + squeezed prompt.
      expect(prompt).toBe('System: sys\nuser: first\n\n' + 'y'.repeat(400));
      expect(options._isLowTierModel).toBe(true);
      expect(options.maxTokens).toBe(4096);
      // The whitespace-only assistant turn is dropped by the squeezer; the system
      // turn was already split out of `messages` by the handler.
      expect(options.messages).toHaveLength(1);
      expect(options.messages[0]).toEqual({
        role: 'user',
        content: 'first\n\n' + 'y'.repeat(400),
      });
    });

    test('max_completion_tokens is honoured when max_tokens is absent', async () => {
      const s = await boot();
      const res = await request({
        port: s.port,
        pathname: '/v1/chat/completions',
        token: s.authToken,
        body: {
          model: 'api/gpt-4o',
          max_completion_tokens: 321,
          messages: [{ role: 'user', content: 'hi' }],
        },
      });
      expect(res.statusCode).toBe(200);
      expect(gatewayMock.generate.mock.calls[0][1].maxTokens).toBe(321);
    });

    test('image_url data URLs are extracted into options.images', async () => {
      const s = await boot();
      const res = await request({
        port: s.port,
        pathname: '/v1/chat/completions',
        token: s.authToken,
        body: {
          model: 'api/gpt-4o',
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'what is this?' },
                { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } },
              ],
            },
          ],
        },
      });
      expect(res.statusCode).toBe(200);
      const options = gatewayMock.generate.mock.calls[0][1];
      expect(options.images).toEqual([{ base64: 'QUJD', mimeType: 'image/png' }]);
      // The flattened prompt keeps the image placeholder text (not the payload).
      expect(gatewayMock.generate.mock.calls[0][0]).toBe('user: what is this?\n[image]');
    });
  });

  describe('POST /v1/messages (Anthropic)', () => {
    test('non-stream returns the Anthropic envelope with mapped stop_reason', async () => {
      gatewayMock.generate.mockResolvedValue({
        success: true,
        content: 'anthropic reply',
        model: 'claude-sonnet-4',
        thinking: 'deliberating',
      });
      const s = await boot();
      const res = await request({
        port: s.port,
        pathname: '/v1/messages',
        token: s.authToken,
        body: {
          model: 'api/claude-sonnet-4',
          max_tokens: 128,
          messages: [{ role: 'user', content: 'hello' }],
        },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json.type).toBe('message');
      expect(res.json.role).toBe('assistant');
      expect(res.json.stop_reason).toBe('end_turn');
      // `result.thinking` survives the non-streaming path as a thinking block.
      expect(res.json.content).toEqual([
        { type: 'thinking', thinking: 'deliberating' },
        { type: 'text', text: 'anthropic reply' },
      ]);
    });

    test('tool results map stop_reason to tool_use', async () => {
      gatewayMock.generate.mockResolvedValue({
        success: true,
        content: '',
        model: 'claude-sonnet-4',
        toolUseBlocks: [{ id: 'toolu_1', name: 'ls', input: { path: '/' } }],
      });
      const s = await boot();
      const res = await request({
        port: s.port,
        pathname: '/v1/messages',
        token: s.authToken,
        body: {
          model: 'api/claude-sonnet-4',
          messages: [{ role: 'user', content: 'list files' }],
        },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json.stop_reason).toBe('tool_use');
      expect(res.json.content).toEqual([
        { type: 'tool_use', id: 'toolu_1', name: 'ls', input: { path: '/' } },
      ]);
    });

    test('streaming emits the Anthropic message_start → content_block → message_stop sequence', async () => {
      gatewayMock.generate.mockImplementation(async (_p, options) => {
        options.onChunk({ type: 'thinking', text: 'hmm' });
        options.onChunk({ type: 'text', text: 'Hi' });
        options.onChunk({ type: 'text', text: ' there' });
        options.onChunk({ type: 'token_usage', inputTokens: 7, outputTokens: 3 });
        return { success: true, content: 'Hi there' };
      });
      const s = await boot();
      const res = await request({
        port: s.port,
        pathname: '/v1/messages',
        token: s.authToken,
        body: {
          model: 'api/claude-sonnet-4',
          stream: true,
          messages: [{ role: 'user', content: 'hi' }],
        },
      });
      expect(res.statusCode).toBe(200);
      const events = parseSse(res.text);
      const names = events.map((e) => e.event);
      expect(names[0]).toBe('message_start');
      expect(names[1]).toBe('ping');
      expect(names).toContain('content_block_start');
      expect(names).toContain('content_block_delta');
      expect(names).toContain('content_block_stop');
      expect(names).toContain('message_delta');
      expect(names[names.length - 1]).toBe('message_stop');
      const start = events[0].data.message;
      expect(start.id).toMatch(/^msg_/);
      expect(start.role).toBe('assistant');
      const thinkingBlock = events.find((e) => e.data && e.data.content_block && e.data.content_block.type === 'thinking');
      expect(thinkingBlock).toBeDefined();
      const delta = events.find((e) => e.data && e.data.type === 'message_delta');
      expect(delta.data.delta.stop_reason).toBe('end_turn');
      expect(delta.data.usage).toMatchObject({ input_tokens: 7, output_tokens: 3 });
    });

    test('streaming an incremental tool_use emits start → input_json_delta → stop', async () => {
      gatewayMock.generate.mockImplementation(async (_p, options) => {
        options.onChunk({ type: 'tool_use_start', toolUseId: 'toolu_9', name: 'ls' });
        options.onChunk({ type: 'tool_use_input_delta', partialJson: '{"path":"/' });
        options.onChunk({ type: 'tool_use_end' });
        return { success: true, content: '' };
      });
      const s = await boot();
      const res = await request({
        port: s.port,
        pathname: '/v1/messages',
        token: s.authToken,
        body: {
          model: 'api/claude-sonnet-4',
          stream: true,
          messages: [{ role: 'user', content: 'ls' }],
        },
      });
      const events = parseSse(res.text);
      const toolStart = events.find(
        (e) => e.data && e.data.content_block && e.data.content_block.type === 'tool_use'
      );
      expect(toolStart.data.content_block).toMatchObject({ id: 'toolu_9', name: 'ls' });
      const jsonDelta = events.find(
        (e) => e.data && e.data.delta && e.data.delta.type === 'input_json_delta'
      );
      expect(jsonDelta.data.delta.partial_json).toBe('{"path":"/');
      const stop = events.find((e) => e.event === 'message_delta');
      expect(stop.data.delta.stop_reason).toBe('tool_use');
    });

    test('an unpaired tool_use block is degraded to text before reaching the adapters', async () => {
      const s = await boot();
      const res = await request({
        port: s.port,
        pathname: '/v1/messages',
        token: s.authToken,
        body: {
          model: 'api/claude-sonnet-4',
          messages: [
            {
              role: 'assistant',
              content: [
                { type: 'text', text: 'let me look' },
                { type: 'tool_use', id: 'toolu_1', name: 'ls', input: { path: '/' } },
              ],
            },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'other', content: 'x' }] },
          ],
        },
      });
      expect(res.statusCode).toBe(200);
      const raw = gatewayMock.generate.mock.calls[0][1].rawMessages;
      expect(raw[0].content).toBe('let me look\n[Called tool: ls with {"path":"/"}]');
      // The unmatched tool_result for a DIFFERENT id survives untouched.
      expect(raw[1].content).toEqual([{ content: 'x', tool_use_id: 'other', type: 'tool_result' }]);
    });
  });

  describe('POST /v1/responses (Codex / Responses API)', () => {
    test('non-stream returns the Responses object', async () => {
      gatewayMock.generate.mockResolvedValue({
        success: true,
        content: 'responses reply',
        model: 'gpt-5-codex',
      });
      const s = await boot();
      const res = await request({
        port: s.port,
        pathname: '/v1/responses',
        token: s.authToken,
        body: { model: 'api/gpt-5-codex', input: 'hello' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json.object).toBe('response');
      expect(res.json.id).toMatch(/^resp_/);
      expect(res.json.status).toBe('completed');
      expect(res.json.output).toEqual([
        {
          type: 'message',
          id: expect.any(String),
          status: 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'responses reply' }],
        },
      ]);
    });

    test('streaming emits response.created → … → response.completed with no [DONE]', async () => {
      gatewayMock.generate.mockImplementation(async (_p, options) => {
        options.onChunk({ type: 'text', text: 'partial' });
        return { success: true, content: 'partial' };
      });
      const s = await boot();
      const res = await request({
        port: s.port,
        pathname: '/v1/responses',
        token: s.authToken,
        body: { model: 'api/gpt-5-codex', stream: true, input: 'hello' },
      });
      expect(res.statusCode).toBe(200);
      const events = parseSse(res.text);
      const names = events.map((e) => e.event);
      expect(names[0]).toBe('response.created');
      expect(names[1]).toBe('response.in_progress');
      expect(names).toContain('response.output_item.added');
      expect(names).toContain('response.output_text.delta');
      expect(names).toContain('response.output_text.done');
      expect(names).toContain('response.content_part.done');
      expect(names).toContain('response.output_item.done');
      expect(names[names.length - 1]).toBe('response.completed');
      expect(res.text).not.toContain('[DONE]');
      // sequence_number is monotonic from 0.
      const seqs = events.map((e) => e.data && e.data.sequence_number);
      expect(seqs[0]).toBe(0);
      expect(seqs[seqs.length - 1]).toBe(seqs.length - 1);
      expect(events[events.length - 1].data.response.status).toBe('completed');
    });

    test('a streamed function_call item ends in status=requires_action', async () => {
      gatewayMock.generate.mockImplementation(async (_p, options) => {
        options.onChunk({ type: 'tool_use_start', toolUseId: 'call_7', name: 'ls' });
        options.onChunk({ type: 'tool_use_input_delta', partialJson: '{"path":"/"}' });
        options.onChunk({ type: 'tool_use_end' });
        return { success: true, content: '' };
      });
      const s = await boot();
      const res = await request({
        port: s.port,
        pathname: '/v1/responses',
        token: s.authToken,
        body: { model: 'api/gpt-5-codex', stream: true, input: 'ls' },
      });
      const events = parseSse(res.text);
      const added = events.find(
        (e) => e.event === 'response.output_item.added' && e.data.item.type === 'function_call'
      );
      expect(added.data.item).toMatchObject({ name: 'ls', call_id: 'call_7', arguments: '' });
      const done = events.find(
        (e) => e.event === 'response.output_item.done' && e.data.item.type === 'function_call'
      );
      expect(done.data.item.arguments).toBe('{"path":"/"}');
      const completed = events[events.length - 1];
      expect(completed.data.response.status).toBe('requires_action');
      expect(completed.data.response.output[0]).toMatchObject({
        type: 'function_call',
        call_id: 'call_7',
        arguments: '{"path":"/"}',
      });
    });

    test('a whole-chunk tool_use is re-emitted as a complete function_call item', async () => {
      gatewayMock.generate.mockImplementation(async (_p, options) => {
        options.onChunk({ type: 'text', text: 'sure' });
        options.onChunk({ type: 'tool_use', id: 'call_3', name: 'ls', input: { path: '/' } });
        return { success: true, content: 'sure' };
      });
      const s = await boot();
      const res = await request({
        port: s.port,
        pathname: '/v1/responses',
        token: s.authToken,
        body: { model: 'api/gpt-5-codex', stream: true, input: 'ls' },
      });
      const events = parseSse(res.text);
      const added = events.find(
        (e) => e.event === 'response.output_item.added' && e.data.item.type === 'function_call'
      );
      expect(added.data.item).toMatchObject({ name: 'ls', call_id: 'call_3' });
      expect(events[events.length - 1].data.response.status).toBe('requires_action');
    });

    test('a tool_use block that only arrives in the final result is back-filled', async () => {
      gatewayMock.generate.mockImplementation(async (_p, options) => {
        options.onChunk({ type: 'text', text: 'ok' });
        return {
          success: true,
          content: 'ok',
          toolUseBlocks: [{ id: 'call_5', name: 'ls', input: { path: '/' } }],
        };
      });
      const s = await boot();
      const res = await request({
        port: s.port,
        pathname: '/v1/responses',
        token: s.authToken,
        body: { model: 'api/gpt-5-codex', stream: true, input: 'ls' },
      });
      const events = parseSse(res.text);
      const added = events.find(
        (e) => e.event === 'response.output_item.added' && e.data.item.type === 'function_call'
      );
      expect(added.data.item).toMatchObject({ name: 'ls', call_id: 'call_5' });
    });

    test('an unknown previous_response_id is rejected with a Responses-style 400', async () => {
      const s = await boot();
      const res = await request({
        port: s.port,
        pathname: '/v1/responses',
        token: s.authToken,
        body: {
          model: 'api/gpt-5-codex',
          input: 'continue',
          previous_response_id: 'resp_does_not_exist',
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json.error).toMatchObject({
        type: 'invalid_request_error',
        code: 'previous_response_not_found',
        param: 'previous_response_id',
      });
      expect(res.json.error.message).toContain('resp_does_not_exist');
      expect(gatewayMock.generate).not.toHaveBeenCalled();
    });

    test('a mid-stream failure still terminates with response.completed', async () => {
      gatewayMock.generate.mockImplementation(async (_p, options) => {
        options.onChunk({ type: 'text', text: 'half' });
        throw new Error('upstream died');
      });
      const s = await boot();
      const res = await request({
        port: s.port,
        pathname: '/v1/responses',
        token: s.authToken,
        body: { model: 'api/gpt-5-codex', stream: true, input: 'hello' },
      });
      expect(res.statusCode).toBe(200);
      const events = parseSse(res.text);
      expect(events[events.length - 1].event).toBe('response.completed');
    });
  });

  describe('POST /v1beta/models/:model:generateContent (Gemini)', () => {
    test('non-stream returns the Gemini generateContent envelope', async () => {
      gatewayMock.generate.mockResolvedValue({
        success: true,
        content: 'gemini reply',
        model: 'gemini-2.0-flash',
      });
      const s = await boot();
      const res = await request({
        port: s.port,
        pathname: '/v1beta/models/gemini-2.0-flash:generateContent',
        token: s.authToken,
        body: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json.candidates[0].content.parts).toEqual([{ text: 'gemini reply' }]);
    });
  });

  describe('GET /v1/models', () => {
    test('aggregates, prefixes and de-duplicates the public adapters', async () => {
      const s = await boot();
      const res = await request({
        port: s.port,
        method: 'GET',
        pathname: '/v1/models',
        token: s.authToken,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json.object).toBe('list');
      const ids = res.json.data.map((m) => m.id);
      expect(ids).toContain('kiro/kiro-model');
      expect(ids).toContain('relay_api/relay-a');
      // Raw relay ids are exposed by default.
      expect(ids).toContain('relay-a');
      // trae compatibility aliases.
      expect(ids).toContain('antigravity/trae-model');
      expect(ids).toContain('nirvana/trae-model');
      // No duplicate ids.
      expect(new Set(ids).size).toBe(ids.length);
      const kiro = res.json.data.find((m) => m.id === 'kiro/kiro-model');
      expect(kiro).toEqual({
        id: 'kiro/kiro-model',
        object: 'model',
        created: expect.any(Number),
        owned_by: 'kiro',
        name: 'Kiro Model',
        description: 'from kiro',
        is_default: false,
      });
    });

    test('PROXY_EXPOSE_RAW_RELAY_MODELS=0 hides the raw relay ids', async () => {
      process.env.PROXY_EXPOSE_RAW_RELAY_MODELS = '0';
      const s = await boot();
      const res = await request({
        port: s.port,
        method: 'GET',
        pathname: '/v1/models',
        token: s.authToken,
      });
      const ids = res.json.data.map((m) => m.id);
      expect(ids).toContain('relay_api/relay-a');
      expect(ids).not.toContain('relay-a');
    });

    test('a throwing adapter is skipped instead of failing the whole listing', async () => {
      gatewayMock.listModels.mockImplementation(async (key) => {
        if (key === 'kiro') throw new Error('kiro offline');
        return MODELS_BY_KEY[key] || [];
      });
      const s = await boot();
      const res = await request({
        port: s.port,
        method: 'GET',
        pathname: '/v1/models',
        token: s.authToken,
      });
      expect(res.statusCode).toBe(200);
      const ids = res.json.data.map((m) => m.id);
      expect(ids).not.toContain('kiro/kiro-model');
      expect(ids).toContain('relay_api/relay-a');
    });

    test('the gateway is initialised lazily on first use', async () => {
      gatewayMock._initialized = false;
      const s = await boot();
      const res = await request({
        port: s.port,
        method: 'GET',
        pathname: '/v1/models',
        token: s.authToken,
      });
      expect(res.statusCode).toBe(200);
      expect(gatewayMock.init).toHaveBeenCalled();
    });
  });
});
