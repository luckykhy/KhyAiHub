'use strict';

const { EventEmitter } = require('events');

const metricsMod = require('../../src/observability/metrics');
// Required so the slow-request debounce timer/buffer can be reset between tests.
const slowRequest = require('../../src/observability/slowRequest');

const ENV_KEYS = [
  'KHY_METRICS_ENABLED',
  'KHY_METRICS_PATH',
  'KHY_METRICS_PREFIX',
  'METRICS_SECRET',
  'NODE_ENV',
  'KHY_SLOW_REQUEST_ENABLED',
  'KHY_SLOW_REQUEST_THRESHOLD_MS',
];

function silentLogger() {
  return { warn() {}, error() {}, info() {}, debug() {} };
}

function makeReq(overrides = {}) {
  return {
    method: 'GET',
    path: '/api/users/123',
    originalUrl: '/api/users/123',
    url: '/',
    headers: {},
    id: 'req-test-1',
    ...overrides,
  };
}

// EventEmitter-based response: the metrics middleware subscribes to
// 'finish'/'close', so the double must behave like a real ServerResponse.
function makeRes() {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.writableEnded = false;
  res.headers = {};
  res.set = (k, v) => {
    res.headers[k] = v;
    return res;
  };
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.end = function end(chunk) {
    res.body = chunk;
    res.writableEnded = true;
    res.emit('finish');
    return res;
  };
  return res;
}

// Drive an express Router directly with minimal req/res mocks. The router is a
// callable (req, res, next) function; res.end resolves the scrape promise.
function callRouter(router, { method = 'GET', url = '/', headers = {} } = {}) {
  return new Promise((resolve) => {
    const req = {
      method,
      url,
      originalUrl: url,
      path: url,
      baseUrl: '',
      headers,
      params: {},
      query: {},
    };
    const res = {
      statusCode: 200,
      headers: {},
      body: undefined,
      set(k, v) {
        this.headers[k] = v;
        return this;
      },
      status(code) {
        this.statusCode = code;
        return this;
      },
      end(chunk) {
        this.body = chunk;
        resolve({ statusCode: this.statusCode, headers: this.headers, body: chunk });
      },
    };
    router(req, res, (err) => {
      resolve({
        statusCode: err ? 500 : 404,
        headers: res.headers,
        body: err ? String((err && err.message) || err) : '',
      });
    });
  });
}

function scrape(router, headers) {
  return callRouter(router, { method: 'GET', url: '/', headers });
}

describe('observability/metrics normalizePath', () => {
  const { normalizePath } = metricsMod;

  test.each([
    ['/', '/'],
    ['/health', '/health'],
    ['/api/health', '/api/health'],
    ['/api', '/api'],
    ['/api/', '/api'],
    ['/api/users', '/api/users/#path'],
    ['/api/users/123', '/api/users/#path'],
    ['/api/users/123/items', '/api/users/#path'],
    ['/foo/bar', '/foo/#path'],
    ['/api/users?x=1', '/api/users/#path'],
    ['/api/users/123?a=b&c=d', '/api/users/#path'],
    ['', '/'],
    [null, '/'],
    [undefined, '/'],
    ['?only-query', '/'],
    // Duplicate slashes collapse: empty segments are filtered, so this is the
    // same route shape as '/api/users'.
    ['//api//users', '/api/users/#path'],
  ])('normalizes %j to %j', (input, expected) => {
    expect(normalizePath(input)).toBe(expected);
  });
});

describe('observability/metrics createMetrics', () => {
  let saved = {};

  beforeEach(() => {
    saved = {};
    for (const k of ENV_KEYS) saved[k] = process.env[k];

    delete process.env.KHY_METRICS_ENABLED;
    delete process.env.KHY_METRICS_PATH;
    delete process.env.KHY_METRICS_PREFIX;
    delete process.env.METRICS_SECRET;
    process.env.NODE_ENV = 'test';
    // Slow-request side path is off unless a test explicitly enables it.
    process.env.KHY_SLOW_REQUEST_ENABLED = '0';
    delete process.env.KHY_SLOW_REQUEST_THRESHOLD_MS;
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    try {
      slowRequest._resetForTest();
    } catch {
      /* module state reset is best-effort */
    }
  });

  test('disabled via env returns a passthrough middleware and a router', () => {
    process.env.KHY_METRICS_ENABLED = '0';
    const m = metricsMod.createMetrics({ logger: silentLogger() });

    expect(m.enabled).toBe(false);
    expect(m.authMode).toBe('none');
    expect(typeof m.metricsRouter).toBe('function');

    const next = jest.fn();
    const req = makeReq();
    const res = makeRes();
    m.metricsMiddleware(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    // Disabled mode must not instrument the response at all.
    expect(res.listenerCount('finish')).toBe(0);
    expect(res.listenerCount('close')).toBe(0);
  });

  test('production without secret -> deny authMode, warning, and 401 on scrape', async () => {
    process.env.NODE_ENV = 'production';
    const warn = jest.fn();
    const m = metricsMod.createMetrics({ logger: { ...silentLogger(), warn } });

    expect(m.authMode).toBe('deny');
    expect(warn).toHaveBeenCalled();

    const r = await scrape(m.metricsRouter);
    expect(r.statusCode).toBe(401);
  });

  test('open mode records a finished request and scrapes prometheus text', async () => {
    const m = metricsMod.createMetrics({ logger: silentLogger() });
    expect(m.authMode).toBe('none');

    const req = makeReq({ path: '/api/users/123', originalUrl: '/api/users/123' });
    const res = makeRes();
    const next = jest.fn();

    m.metricsMiddleware(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.listenerCount('finish')).toBe(1);

    res.end();

    const r = await scrape(m.metricsRouter);
    expect(r.statusCode).toBe(200);
    expect(r.body).toContain('khy_http_requests_total');
    expect(r.body).toMatch(/path="\/api\/users\/#path"/);
    expect(r.body).toMatch(/khy_http_requests_total\{[^}]*\}\s+1/);
    // In-flight gauge is decremented when the response finishes.
    expect(r.body).toMatch(/khy_http_requests_in_flight\{[^}]*\}\s+0/);
  });

  test('requests to the metrics path bypass instrumentation', () => {
    process.env.KHY_METRICS_PATH = '/custom-metrics';
    const m = metricsMod.createMetrics({ logger: silentLogger() });

    expect(m.path).toBe('/custom-metrics');

    const req = makeReq({ path: '/custom-metrics', originalUrl: '/custom-metrics' });
    const res = makeRes();
    const next = jest.fn();

    m.metricsMiddleware(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.listenerCount('finish')).toBe(0);
    expect(res.listenerCount('close')).toBe(0);
  });

  test('custom prefix is applied to emitted series names', async () => {
    process.env.KHY_METRICS_PREFIX = 'khy_test_';
    const m = metricsMod.createMetrics({ logger: silentLogger() });

    const req = makeReq({ path: '/api/x', originalUrl: '/api/x' });
    const res = makeRes();
    m.metricsMiddleware(req, res, jest.fn());
    res.end();

    const r = await scrape(m.metricsRouter);
    expect(r.statusCode).toBe(200);
    expect(r.body).toContain('khy_test_http_requests_total');
  });

  test('client disconnect before finish decrements the in-flight gauge', async () => {
    const m = metricsMod.createMetrics({ logger: silentLogger() });

    const req = makeReq({ path: '/api/abort', originalUrl: '/api/abort' });
    const res = makeRes();
    m.metricsMiddleware(req, res, jest.fn());

    // Connection closes while the response is still unfinished.
    res.writableEnded = false;
    res.emit('close');

    const r = await scrape(m.metricsRouter);
    expect(r.statusCode).toBe(200);
    expect(r.body).toMatch(/khy_http_requests_in_flight\{[^}]*\}\s+0/);
  });

  test('slow request over threshold increments the slow counter and records', async () => {
    process.env.KHY_SLOW_REQUEST_ENABLED = '1';
    process.env.KHY_SLOW_REQUEST_THRESHOLD_MS = '1';
    const m = metricsMod.createMetrics({ logger: silentLogger() });

    const req = makeReq({
      method: 'POST',
      path: '/api/slow',
      originalUrl: '/api/slow',
    });
    const res = makeRes();
    m.metricsMiddleware(req, res, jest.fn());

    // Real elapsed time beyond the 1ms threshold; the finish handler measures
    // the same timer prom-client started, no clock mocking involved.
    await new Promise((resolve) => setTimeout(resolve, 30));
    res.end();

    const r = await scrape(m.metricsRouter);
    expect(r.statusCode).toBe(200);
    expect(r.body).toMatch(/khy_http_slow_requests_total\{[^}]*\}\s+1/);
    expect(r.body).toMatch(/path="\/api\/slow\/#path"/);
  });

  describe('bearer auth mode', () => {
    beforeEach(() => {
      process.env.METRICS_SECRET = 'test-secret-123';
    });

    test('missing authorization header -> 401 with WWW-Authenticate challenge', async () => {
      const m = metricsMod.createMetrics({ logger: silentLogger() });
      expect(m.authMode).toBe('bearer');

      const r = await scrape(m.metricsRouter, {});
      expect(r.statusCode).toBe(401);
      expect(r.headers['WWW-Authenticate']).toBe('Bearer');
    });

    test('non-bearer scheme -> 401', async () => {
      const m = metricsMod.createMetrics({ logger: silentLogger() });

      const r = await scrape(m.metricsRouter, { authorization: 'Basic abc123' });
      expect(r.statusCode).toBe(401);
    });

    test('token with different length -> 401 before timing-safe compare', async () => {
      const m = metricsMod.createMetrics({ logger: silentLogger() });

      const r = await scrape(m.metricsRouter, { authorization: 'Bearer short' });
      expect(r.statusCode).toBe(401);
    });

    test('same-length wrong token -> 401 via timingSafeEqual false', async () => {
      const m = metricsMod.createMetrics({ logger: silentLogger() });

      // Both strings are 15 characters; only the trailing digits differ.
      const r = await scrape(m.metricsRouter, { authorization: 'Bearer test-secret-999' });
      expect(r.statusCode).toBe(401);
    });

    test('correct bearer token -> 200 and metrics payload', async () => {
      const m = metricsMod.createMetrics({ logger: silentLogger() });

      const r = await scrape(m.metricsRouter, { authorization: 'Bearer test-secret-123' });
      expect(r.statusCode).toBe(200);
      expect(r.body).toContain('khy_http_requests_total');
    });
  });
});
