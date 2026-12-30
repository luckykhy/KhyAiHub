'use strict';

// otel.js lazy-loads optional OpenTelemetry peer packages. In a default install
// those packages are absent, and the designed behavior is graceful degradation:
// initialization reports disabled/failed, logs a copy-pasteable install hint,
// and never throws. These tests exercise that real missing-dependency path
// without mocking the module or starting an OTLP exporter. If the SDK packages
// happen to be installed, the degradation cases skip rather than attempt a real
// SDK start / network export.

const otel = require('../../src/observability/otel');

const ENV_KEYS = [
  'KHY_OTEL_ENABLED',
  'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_TRACES_EXPORTER',
  'KHY_OTEL_EXPORTER',
  'KHY_OTEL_OTLP_ENDPOINT',
  'KHY_OTEL_OTLP_HEADERS',
  'OTEL_EXPORTER_OTLP_HEADERS',
  'KHY_OTEL_SERVICE_NAME',
  'KHY_OTEL_SERVICE_VERSION',
];

// Resolve synchronously at collection time so the conditional test registration
// below knows whether the optional peer is genuinely absent.
let sdkMissing = false;
try {
  require.resolve('@opentelemetry/sdk-node');
} catch (e) {
  sdkMissing = e && e.code === 'MODULE_NOT_FOUND';
}

function silentLogger() {
  const warns = [];
  return {
    warns,
    warn(...args) {
      warns.push(args.map((a) => (typeof a === 'string' ? a : '')).join(' '));
    },
    info() {},
    error() {},
  };
}

describe('observability/otel optional dependency handling', () => {
  let saved = {};

  beforeAll(() => {
    saved = {};
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    for (const k of ENV_KEYS) delete process.env[k];
  });

  afterAll(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  test('no enablement env -> disabled status and shutdown with no active SDK is a no-op', async () => {
    const log = silentLogger();
    const result = otel.initializeOpenTelemetry({ logger: log });

    expect(result).toEqual({ enabled: false, status: 'disabled' });
    expect(otel.getOpenTelemetryStatus()).toBe('disabled');

    await expect(otel.shutdownOpenTelemetry(log)).resolves.toBeUndefined();
  });

  (sdkMissing ? test : test.skip)(
    'KHY_OTEL_ENABLED with missing optional deps -> failed status plus install hint, no throw',
    () => {
      process.env.KHY_OTEL_ENABLED = '1';
      const log = silentLogger();
      try {
        const result = otel.initializeOpenTelemetry({ logger: log });

        expect(result.enabled).toBe(false);
        expect(result.status).toBe('failed');
        expect(otel.getOpenTelemetryStatus()).toBe('failed');

        const allWarns = log.warns.join('\n');
        expect(allWarns).toContain('npm install --no-save');
        expect(allWarns).toContain('@opentelemetry/sdk-node');
        // ready/total package count is reported as N/7.
        expect(allWarns).toMatch(/\d+\/7/);
      } finally {
        delete process.env.KHY_OTEL_ENABLED;
      }
    }
  );

  (sdkMissing ? test : test.skip)(
    'OTLP endpoint env enables resolution but missing SDK still degrades before any network use',
    () => {
      delete process.env.KHY_OTEL_ENABLED;
      // The exporter is only constructed AFTER the sdk-node require succeeds;
      // with the package missing, no OTLPTraceExporter is ever created, so this
      // loopback endpoint is never contacted.
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://127.0.0.1:4318';
      const log = silentLogger();
      try {
        const result = otel.initializeOpenTelemetry({ logger: log });

        expect(result.enabled).toBe(false);
        expect(result.status).toBe('failed');
        expect(log.warns.join('\n')).toContain('@opentelemetry/sdk-node');
      } finally {
        delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      }
    }
  );
});
