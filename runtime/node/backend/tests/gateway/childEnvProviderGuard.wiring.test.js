'use strict';
/**
 * childEnvProviderGuard.wiring.test.js — provider-redirection guard wiring.
 *
 * Claude spawn points must strip provider selectors (Bedrock/Vertex/region/...)
 * while leaving ANTHROPIC_BASE_URL ownership where it already lives. Non-Claude
 * CLI tools keep the legacy full environment.
 */
const cliTool = require('../../src/services/gateway/adapters/cliToolAdapter');
const claude = require('../../src/services/gateway/adapters/claudeAdapter');

const KEYS = [
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'AWS_REGION',
  'GOOGLE_CLOUD_PROJECT',
  'ANTHROPIC_CUSTOM_HEADERS',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_BASE_URL',
  'KHY_GATEWAY_BRIDGE_RECURSION_GUARD',
  'KHY_CLAUDE_PROVIDER_ENV_POLICY',
  'PROXY_AUTH_TOKEN',
  'KHY_GATEWAY_BRIDGE_DEPTH',
];

describe('provider-redirection guard wiring', () => {
  const saved = {};

  beforeEach(() => {
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  test('cliToolAdapter: Claude child env strips selectors, keeps credentials', () => {
    process.env.CLAUDE_CODE_USE_BEDROCK = '1';
    process.env.AWS_REGION = 'us-east-1';
    process.env.GOOGLE_CLOUD_PROJECT = 'p';
    process.env.ANTHROPIC_CUSTOM_HEADERS = 'x-api-key: leaked';
    process.env.ANTHROPIC_AUTH_TOKEN = 'relay-token';

    const env = cliTool.__test__._cliToolChildEnv({ cmd: 'claude' });
    expect(env.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
    expect(env.AWS_REGION).toBeUndefined();
    expect(env.GOOGLE_CLOUD_PROJECT).toBeUndefined();
    expect(env.ANTHROPIC_CUSTOM_HEADERS).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe('relay-token');
    expect(env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBe('1');
  });

  test('cliToolAdapter: non-Claude tools keep the legacy full env', () => {
    process.env.CLAUDE_CODE_USE_BEDROCK = '1';
    const env = cliTool.__test__._cliToolChildEnv({ cmd: 'codex' });
    expect(env.CLAUDE_CODE_USE_BEDROCK).toBe('1');
  });

  test('claudeAdapter: bridge child env strips selectors and bumps depth', () => {
    process.env.CLAUDE_CODE_USE_BEDROCK = '1';
    process.env.CLAUDE_CODE_USE_VERTEX = '1';
    process.env.AWS_REGION = 'us-east-1';
    process.env.ANTHROPIC_BASE_URL = 'https://external.example';

    const env = claude.__test__._resolveBridgeChildEnv();
    expect(env.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
    expect(env.CLAUDE_CODE_USE_VERTEX).toBeUndefined();
    expect(env.AWS_REGION).toBeUndefined();
    expect(env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBe('1');
    expect(env.KHY_GATEWAY_BRIDGE_DEPTH).toBe('1');
    // Pre-existing self-origin rule: resolveAnthropicBaseUrl() returns the
    // caller's BASE_URL, so the bridge may delete it as "self". The new guard
    // must not rewrite it to some other endpoint either way.
    expect([undefined, 'https://external.example']).toContain(env.ANTHROPIC_BASE_URL);
  });

  test('claudeAdapter: recursion guard off returns process.env reference', () => {
    process.env.KHY_GATEWAY_BRIDGE_RECURSION_GUARD = '0';
    expect(claude.__test__._resolveBridgeChildEnv()).toBe(process.env);
  });
});
