'use strict';
// Tests for the provider-redirection guard in services/childEnvPolicy.js.
// Run: node --require ./tests/nodeTestEnvPin.cjs --test tests/childEnvPolicy.test.js tests/childEnvPolicy.providerGuard.test.js
// node:test by design: jest.config.js excludes suites that require('node:test').

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const policy = require(path.join(__dirname, '..', 'src', 'services', 'childEnvPolicy'));
const {
  buildProviderGuardedEnv,
  isProviderRedirectName,
  isProviderEnvPolicyEnabled,
} = policy;

const BASE = {
  PATH: 'C:\\Windows\\system32',
  COMSPEC: 'C:\\Windows\\system32\\cmd.exe',
  TEMP: 'C:\\Temp',
  HOME: 'C:\\Users\\u',
  ANTHROPIC_AUTH_TOKEN: 'relay-token',
  ANTHROPIC_API_KEY: 'sk-ant-xxx',
  CLAUDE_CODE_USE_BEDROCK: '1',
  CLAUDE_CODE_USE_VERTEX: '1',
  CLAUDE_CODE_USE_GATEWAY: '1',
  AWS_REGION: 'us-east-1',
  AWS_PROFILE: 'prod',
  GOOGLE_CLOUD_PROJECT: 'p',
  CLOUD_ML_REGION: 'us-central1',
  ANTHROPIC_CUSTOM_HEADERS: 'x-api-key: leaked',
  ANTHROPIC_BEDROCK_REGION: 'eu',
  ANTHROPIC_FOUNDRY_API_KEY: 'f',
  ANTHROPIC_VERTEX_PROJECT_ID: 'v',
  ANTHROPIC_AWS_REGION: 'ap',
};

test('默认剥离 provider 重定向键，保留基础环境与凭据', () => {
  const out = buildProviderGuardedEnv(BASE);
  for (const k of [
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_GATEWAY',
    'AWS_REGION',
    'AWS_PROFILE',
    'GOOGLE_CLOUD_PROJECT',
    'CLOUD_ML_REGION',
    'ANTHROPIC_CUSTOM_HEADERS',
    'ANTHROPIC_BEDROCK_REGION',
    'ANTHROPIC_FOUNDRY_API_KEY',
    'ANTHROPIC_VERTEX_PROJECT_ID',
    'ANTHROPIC_AWS_REGION',
  ]) {
    assert.ok(!(k in out), `${k} must be stripped`);
  }
  for (const k of [
    'PATH',
    'COMSPEC',
    'TEMP',
    'HOME',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_API_KEY',
  ]) {
    assert.equal(out[k], BASE[k], `${k} must be preserved`);
  }
  assert.equal(out.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST, '1');
});

test('allowProviders 放行指定的重定向键（含前缀族），其余仍剥离', () => {
  const out = buildProviderGuardedEnv(BASE, {
    allowProviders: ['CLAUDE_CODE_USE_BEDROCK', 'ANTHROPIC_BEDROCK_REGION'],
  });
  assert.equal(out.CLAUDE_CODE_USE_BEDROCK, '1');
  assert.equal(out.ANTHROPIC_BEDROCK_REGION, 'eu');
  assert.ok(!('AWS_REGION' in out));
  assert.ok(!('ANTHROPIC_FOUNDRY_API_KEY' in out));
});

test('allow 可放行任意键（与 allowProviders 独立）', () => {
  const out = buildProviderGuardedEnv(BASE, { allow: ['ANTHROPIC_CUSTOM_HEADERS'] });
  assert.equal(out.ANTHROPIC_CUSTOM_HEADERS, BASE.ANTHROPIC_CUSTOM_HEADERS);
  assert.ok(!('AWS_REGION' in out));
});

test('门控 KHY_CLAUDE_PROVIDER_ENV_POLICY=0/false/off/no → 返回原输入引用', () => {
  for (const v of ['0', 'false', 'off', 'no']) {
    const env = { KHY_CLAUDE_PROVIDER_ENV_POLICY: v, AWS_REGION: 'x', PATH: 'p' };
    const out = buildProviderGuardedEnv(env, { envOverrides: env });
    assert.equal(out, env, `gate off (${v}) must return the input reference`);
  }
});

test('门控默认开（未设置时剥离生效）', () => {
  const out = buildProviderGuardedEnv({ AWS_REGION: 'x', PATH: 'p' }, { envOverrides: {} });
  assert.ok(!('AWS_REGION' in out));
  assert.equal(out.PATH, 'p');
});

test('baseUrl 只按参数覆盖；未传入时保留父值；空白不覆盖', () => {
  const external = { ANTHROPIC_BASE_URL: 'https://external.example' };
  assert.equal(
    buildProviderGuardedEnv(external, { baseUrl: 'http://127.0.0.1:9100' }).ANTHROPIC_BASE_URL,
    'http://127.0.0.1:9100',
  );
  assert.equal(
    buildProviderGuardedEnv(external).ANTHROPIC_BASE_URL,
    'https://external.example',
  );
  assert.equal(
    buildProviderGuardedEnv({}, { baseUrl: '   ' }).ANTHROPIC_BASE_URL,
    undefined,
  );
});

test('纯函数：不 mutate 输入；非字符串值原样保留；null env 只留宿主标记', () => {
  const env = { AWS_REGION: 'x', PATH: 'p', PORT: 3000 };
  const snapshot = JSON.stringify(env);
  const out = buildProviderGuardedEnv(env);
  assert.equal(JSON.stringify(env), snapshot, 'input must not be mutated');
  assert.equal(out.PORT, 3000);
  assert.deepEqual(buildProviderGuardedEnv(null), {
    CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1',
  });
});

test('isProviderRedirectName：精确名、前缀族、大小写；不误伤普通键', () => {
  assert.equal(isProviderRedirectName('CLAUDE_CODE_USE_BEDROCK'), true);
  assert.equal(isProviderRedirectName('anthropic_bedrock_region'), true);
  assert.equal(isProviderRedirectName('ANTHROPIC_CUSTOM_HEADERS'), true);
  assert.equal(isProviderRedirectName('ANTHROPIC_AUTH_TOKEN'), false);
  assert.equal(isProviderRedirectName('ANTHROPIC_API_KEY'), false);
  assert.equal(isProviderRedirectName('PATH'), false);
  assert.equal(isProviderRedirectName(null), false);
});

test('isProviderEnvPolicyEnabled 谓词：默认开；0/false/off/no → 关', () => {
  assert.equal(isProviderEnvPolicyEnabled({}), true);
  for (const v of ['0', 'false', 'off', 'no']) {
    assert.equal(isProviderEnvPolicyEnabled({ KHY_CLAUDE_PROVIDER_ENV_POLICY: v }), false, v);
  }
  assert.equal(isProviderEnvPolicyEnabled({ KHY_CLAUDE_PROVIDER_ENV_POLICY: '1' }), true);
});
