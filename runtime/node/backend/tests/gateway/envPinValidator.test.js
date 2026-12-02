'use strict';

/**
 * envPinValidator.test.js — T-044:env/调用方钉选有效性校验的回归锁。
 *
 * 用户实测(2026-11-22):.env 死钉选(GATEWAY_PREFERRED_ADAPTER=codex 本机未安装
 * + GATEWAY_PREFERRED_MODEL=gpt-5.3-codex-review 路由表查无此项)→ 每请求先撞死通道
 * 再级联到免费池 → FreeUsageLimitError 全灭;页脚却显示 last_verified 的
 * step-5-preview(T-002 现场版)。本组用例锁住修复后的契约:
 *   - env 继承钉选无效 → 解钉降级到 Tier2 last_verified + 每进程每死钉选一次通知;
 *   - 调用方显式钉选无效 → 首轮快速失败(env_pin_invalid)+ 精确诊断,绝不级联;
 *   - 合法钉选行为逐字节不变;门控 KHY_ENV_PIN_VALIDATION 关 → 全链路回退。
 *
 * node:test 方言(jest.config.js 自动跳过;`node --test tests/gateway/envPinValidator.test.js` 跑)。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const validator = require('../../src/services/gateway/envPinValidator');
const gateway = require('../../src/services/gateway/aiGateway');
const lastVerifiedStore = require('../../src/services/gateway/lastVerifiedModelStore');

// ── 公共基建(mock 形状对齐 pinnedSkipRequestPath.test.js)───────────────────────

function mkAdapter(key, impl, opts = {}) {
  const calls = { n: 0, args: [] };
  const { available = true, enabled = true } = opts;
  return {
    key,
    enabled,
    available,
    priority: 1,
    adapter: {
      detect: () => available,
      getStatus: () => ({ name: key, available, detail: 'ok' }),
      generate: async (...a) => {
        calls.n++;
        calls.args.push(a);
        return impl(...a);
      },
    },
    _calls: calls,
  };
}

const ENV_KEYS = [
  'GATEWAY_PREFERRED_ADAPTER',
  'GATEWAY_PREFERRED_MODEL',
  'GATEWAY_PREFERRED_STRICT',
  'KHY_ENV_PIN_VALIDATION',
  'KHY_ENV_PIN_LEASE',
  'KHY_ENV_PIN_LEASE_LIMIT',
  'KHY_ENV_PIN_UNAVAILABLE_RELAX',
  'KHY_LAST_VERIFIED_MODEL_FILE',
  'PROXY_MODEL_ROUTE_MAP',
  'GATEWAY_MODEL_ROUTE_MAP',
  'KHY_ENV_FILE',
  'KHY_ENV_SYNC_ROOT',
  'GATEWAY_POOL_MAX_RETRIES',
  'GATEWAY_MAX_RETRY_DELAY_BUDGET_MS',
  'GATEWAY_COOLDOWN_SELF_HEAL_ENABLED',
  'KHY_ROUTE_APPLY',
  'GATEWAY_ROUTING_MODE',
];
let _savedEnv;

function saveEnv() {
  _savedEnv = {};
  for (const k of ENV_KEYS) _savedEnv[k] = process.env[k];
}

function restoreEnv() {
  for (const k of ENV_KEYS) {
    if (_savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = _savedEnv[k];
  }
  lastVerifiedStore._resetCache();
  delete gateway._envPinModelResolver;
  gateway._envPinInvalidNotified = new Set();
}

function resetGateway() {
  gateway._initialized = true;
  gateway._initPromise = null;
  gateway._adapters = [];
  gateway._failoverOrderCache = null;
  gateway._adapterFailures = {};
  gateway._adapterLastError = {};
  gateway._envPinLeaseState = { key: '', count: 0, at: 0 };
  gateway._envPinInvalidNotified = new Set();
  delete gateway._envPinModelResolver;
}

/** 把 last_verified 指到临时文件(隔离本机真实 store)。 */
function seedLastVerified(tmpDir, adapter, model) {
  const file = path.join(tmpDir, 'last_verified_model.json');
  if (adapter) {
    fs.writeFileSync(
      file,
      JSON.stringify({ adapter, model: model || null, timestamp: Date.now() })
    );
  } else if (fs.existsSync(file)) {
    fs.unlinkSync(file);
  }
  process.env.KHY_LAST_VERIFIED_MODEL_FILE = file;
  lastVerifiedStore._resetCache();
}

// ── A. 纯叶子(envPinValidator)────────────────────────────────────────────────

test('A1 门控关 → validateEnvPin 恒 {valid:true},逐字节回退今日行为', () => {
  const saved = process.env.KHY_ENV_PIN_VALIDATION;
  try {
    process.env.KHY_ENV_PIN_VALIDATION = '0';
    assert.equal(validator.isEnabled(process.env), false);
    assert.deepEqual(
      validator.validateEnvPin({
        adapter: 'codex',
        model: 'gpt-5.3-codex-review',
        pinSource: 'env',
        isAdapterAvailable: false,
        resolveModel: () => 'unroutable',
      }),
      { valid: true }
    );
  } finally {
    if (saved === undefined) delete process.env.KHY_ENV_PIN_VALIDATION;
    else process.env.KHY_ENV_PIN_VALIDATION = saved;
  }
});

test('A2 死通道 + 模型路由表未命中 → 两维度并报(unregistered)', () => {
  const v = validator.validateEnvPin({
    adapter: 'codex',
    model: 'gpt-5.3-codex-review',
    pinSource: 'env',
    isAdapterAvailable: false,
    resolveModel: () => 'unknown',
  });
  assert.equal(v.valid, false);
  assert.equal(v.adapterOk, false);
  assert.equal(v.modelOk, false);
  assert.equal(v.modelIssue, 'unregistered');
  assert.match(v.reason, /codex 通道不可用/);
  assert.match(v.reason, /gpt-5.3-codex-review 未在路由表注册/);
});

test('A3 死通道 + 无模型 → 只报通道维度(不虚构模型问题)', () => {
  const v = validator.validateEnvPin({
    adapter: 'deadad',
    model: '',
    pinSource: 'env',
    isAdapterAvailable: false,
  });
  assert.equal(v.valid, false);
  assert.equal(v.adapterOk, false);
  assert.equal(v.modelOk, true);
  assert.equal(v.modelIssue, '');
  assert.match(v.reason, /deadad 通道不可用/);
  assert.doesNotMatch(v.reason, /模型/);
});

test('A4 活通道 + 明确目录未命中(unroutable) → 只报模型维度', () => {
  const v = validator.validateEnvPin({
    adapter: 'api',
    model: 'totally-fake-model-xyz',
    pinSource: 'caller',
    isAdapterAvailable: true,
    resolveModel: () => 'unroutable',
  });
  assert.equal(v.valid, false);
  assert.equal(v.adapterOk, true);
  assert.equal(v.modelOk, false);
  assert.equal(v.modelIssue, 'not_in_catalog');
  assert.doesNotMatch(v.reason, /通道不可用/);
  assert.match(v.reason, /totally-fake-model-xyz/);
});

test('A5 活通道 + 动态清单 unknown → valid(不可证伪的怀疑不拦请求)', () => {
  const v = validator.validateEnvPin({
    adapter: 'ollama',
    model: 'llama3:8b',
    pinSource: 'env',
    isAdapterAvailable: true,
    resolveModel: () => 'unknown',
  });
  assert.equal(v.valid, true);
  assert.equal(v.modelOk, true);
});

test('A6 未钉选 / auto → valid', () => {
  for (const adapter of ['', 'auto']) {
    const v = validator.validateEnvPin({ adapter, model: 'x', pinSource: 'env' });
    assert.equal(v.valid, true);
  }
});

test('A7 注入项异常 → fail-soft 回 valid(绝不抛)', () => {
  assert.doesNotThrow(() =>
    validator.validateEnvPin({
      adapter: 'codex',
      model: 'm',
      isAdapterAvailable: () => {
        throw new Error('boom');
      },
      resolveModel: () => {
        throw new Error('boom');
      },
    })
  );
  const v = validator.validateEnvPin({
    adapter: 'codex',
    model: 'm',
    isAdapterAvailable: () => {
      throw new Error('boom');
    },
    resolveModel: () => {
      throw new Error('boom');
    },
  });
  assert.equal(v.valid, true);
});

test('A8 默认解析器:路由表命中 ok / 死路 unknown / api 目录未命中 unroutable', () => {
  const saved = process.env.PROXY_MODEL_ROUTE_MAP;
  try {
    process.env.PROXY_MODEL_ROUTE_MAP = JSON.stringify({
      'step-5-preview': { target: 'api:stepfun-step-plan:step-5-preview', strict: true },
    });
    const resolveModel = validator.buildDefaultModelResolver();
    assert.equal(resolveModel('api', 'step-5-preview'), 'ok', '路由表命中 → ok');
    assert.equal(resolveModel('codex', 'step-5-preview'), 'ok', '路由表命中与通道无关 → ok');
    assert.equal(resolveModel('codex', 'gpt-5.3-codex-review'), 'unknown', '无目录 → unknown(不假阳性)');
    assert.equal(resolveModel('api', 'totally-fake-model-xyz'), 'unroutable', 'api 目录明确未命中');
    assert.equal(resolveModel('api', ''), 'ok', '空模型 = 通道自有默认');
  } finally {
    if (saved === undefined) delete process.env.PROXY_MODEL_ROUTE_MAP;
    else process.env.PROXY_MODEL_ROUTE_MAP = saved;
  }
});

// ── B. 请求路(gateway.generate 端到端 mock)────────────────────────────────────

test('B1 用户场景:env 死钉选(codex+未路由模型) → 降级直走 last_verified,不撞死通道', async () => {
  saveEnv();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'envpin-user-'));
  try {
    const envFile = path.join(tmp, '.env');
    fs.writeFileSync(
      envFile,
      'GATEWAY_PREFERRED_ADAPTER=codex\nGATEWAY_PREFERRED_STRICT=false\nGATEWAY_PREFERRED_MODEL=gpt-5.3-codex-review\n'
    );
    process.env.KHY_ENV_FILE = envFile;
    process.env.KHY_ENV_SYNC_ROOT = 'false';
    process.env.GATEWAY_PREFERRED_ADAPTER = 'codex';
    process.env.GATEWAY_PREFERRED_MODEL = 'gpt-5.3-codex-review';
    delete process.env.GATEWAY_PREFERRED_STRICT;
    process.env.PROXY_MODEL_ROUTE_MAP = JSON.stringify({
      'gpt-5.3-codex': { target: 'api:opencode-zen-responses:gpt-5.3-codex', strict: true },
      'step-5-preview': { target: 'api:stepfun-step-plan:step-5-preview', strict: true },
    });
    process.env.GATEWAY_POOL_MAX_RETRIES = '1';
    process.env.GATEWAY_MAX_RETRY_DELAY_BUDGET_MS = '0';
    process.env.GATEWAY_COOLDOWN_SELF_HEAL_ENABLED = 'false';
    seedLastVerified(tmp, 'api', 'step-5-preview');

    resetGateway();
    const codex = mkAdapter('codex', async () => ({ success: true, content: 'CODEX' }), {
      available: false,
    });
    const api = mkAdapter(
      'api',
      async () => ({ success: true, content: 'API-OK', provider: 'api', adapter: 'api' })
    );
    gateway._adapters = [codex, api];

    const chunks = [];
    const r = await gateway.generate('t044-user-case-1', { onChunk: (c) => chunks.push(c) });

    assert.equal(r.success, true, '应成功落到 last_verified 通道');
    assert.equal(codex._calls.n, 0, '死钉选通道不得被尝试');
    assert.equal(api._calls.n, 1, '直接走 last_verified 的 api 通道');
    assert.equal(r.actualAdapter, 'api');
    assert.equal(
      api._calls.args[0][1].model,
      'step-5-preview',
      '请求挂 last_verified 模型,而不是死钉选的 gpt-5.3-codex-review'
    );
    const statusTexts = chunks.filter((c) => c && c.type === 'status').map((c) => c.text || '');
    const notice = statusTexts.find(
      (t) => t.includes('env 钉选无效') && t.includes('codex 通道不可用')
    );
    assert.ok(notice, '应有一次明确通知');
    assert.match(notice, /gpt-5.3-codex-review 未在路由表注册/);
    assert.match(notice, /本次已回退到上次可用的 step-5-preview/);
    assert.match(notice, /\/model 可改写钉选/);
  } finally {
    restoreEnv();
  }
});

test('B2 env 死钉选 + 无 last_verified → 默认级联兜底,通知一次', async () => {
  saveEnv();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'envpin-nolv-'));
  try {
    process.env.GATEWAY_PREFERRED_ADAPTER = 'deadad';
    delete process.env.GATEWAY_PREFERRED_MODEL;
    delete process.env.GATEWAY_PREFERRED_STRICT;
    process.env.GATEWAY_POOL_MAX_RETRIES = '1';
    process.env.GATEWAY_MAX_RETRY_DELAY_BUDGET_MS = '0';
    process.env.GATEWAY_COOLDOWN_SELF_HEAL_ENABLED = 'false';
    seedLastVerified(tmp, null);

    resetGateway();
    const dead = mkAdapter('deadad', async () => ({ success: true }), { available: false });
    const live = mkAdapter(
      'liveok',
      async () => ({ success: true, content: 'OK', provider: 'liveok', adapter: 'liveok' })
    );
    gateway._adapters = [dead, live];

    const chunks = [];
    const r = await gateway.generate('t044-user-case-2', { onChunk: (c) => chunks.push(c) });
    assert.equal(r.success, true);
    assert.equal(dead._calls.n, 0);
    assert.equal(live._calls.n, 1);
    const statusTexts = chunks.filter((c) => c && c.type === 'status').map((c) => c.text || '');
    const notice = statusTexts.find((t) => t.includes('env 钉选无效'));
    assert.ok(notice, '应有一次明确通知');
    assert.match(notice, /deadad 通道不可用/);
    assert.match(notice, /本次已回退到默认级联/);
    // 第二次请求:同一死钉选不再重复通知(每进程每死钉选一次)。
    const chunks2 = [];
    await gateway.generate('t044-user-case-2b', { onChunk: (c) => chunks2.push(c) });
    const repeat = chunks2
      .filter((c) => c && c.type === 'status')
      .map((c) => c.text || '')
      .filter((t) => t.includes('env 钉选无效'));
    assert.equal(repeat.length, 0, '同一死钉选第二次请求不得重复通知');
  } finally {
    restoreEnv();
  }
});

test('B3 调用方显式钉选死通道 → 首轮快速失败(env_pin_invalid),不级联', async () => {
  saveEnv();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'envpin-caller-'));
  try {
    process.env.GATEWAY_POOL_MAX_RETRIES = '1';
    process.env.GATEWAY_MAX_RETRY_DELAY_BUDGET_MS = '0';
    process.env.GATEWAY_COOLDOWN_SELF_HEAL_ENABLED = 'false';
    seedLastVerified(tmp, null);
    delete process.env.GATEWAY_PREFERRED_ADAPTER;
    delete process.env.GATEWAY_PREFERRED_MODEL;

    resetGateway();
    const dead = mkAdapter('deadad', async () => ({ success: true }), { available: false });
    const live = mkAdapter(
      'liveok',
      async () => ({ success: true, content: 'OK', provider: 'liveok', adapter: 'liveok' })
    );
    gateway._adapters = [dead, live];

    const r = await gateway.generate('t044-caller-pin', {
      preferredAdapter: 'deadad',
      strictPreferred: true,
      onChunk: () => {},
    });
    assert.equal(r.success, false);
    assert.equal(r.errorType, 'env_pin_invalid');
    assert.equal(r.attempts.length, 0, '快速失败 = 零次级联尝试');
    assert.equal(live._calls.n, 0, '绝不擅自级联到用户未选渠道');
    assert.match(String(r.content || ''), /deadad/);
    assert.match(String(r.content || ''), /\/model 重选/);
    assert.ok(r.pinInvalid && r.pinInvalid.adapter === 'deadad');
  } finally {
    restoreEnv();
  }
});

test('B3b 调用方钉选活通道 + 未路由模型 → 快速失败并点名模型', async () => {
  saveEnv();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'envpin-caller2-'));
  try {
    delete process.env.PROXY_MODEL_ROUTE_MAP;
    delete process.env.GATEWAY_MODEL_ROUTE_MAP;
    process.env.GATEWAY_POOL_MAX_RETRIES = '1';
    process.env.GATEWAY_MAX_RETRY_DELAY_BUDGET_MS = '0';
    process.env.GATEWAY_COOLDOWN_SELF_HEAL_ENABLED = 'false';
    seedLastVerified(tmp, null);
    delete process.env.GATEWAY_PREFERRED_ADAPTER;
    delete process.env.GATEWAY_PREFERRED_MODEL;

    resetGateway();
    const api = mkAdapter(
      'api',
      async () => ({ success: true, content: 'API-OK', provider: 'api', adapter: 'api' })
    );
    gateway._adapters = [api];

    const r = await gateway.generate('t044-caller-model', {
      preferredAdapter: 'api',
      preferredModel: 'totally-fake-model-xyz',
      strictPreferred: true,
      onChunk: () => {},
    });
    assert.equal(r.success, false);
    assert.equal(r.errorType, 'env_pin_invalid');
    assert.equal(api._calls.n, 0, '模型未注册 → 不把必败请求发给通道');
    assert.match(String(r.content || ''), /totally-fake-model-xyz/);
    assert.match(String(r.content || ''), /\/model 重选/);
  } finally {
    restoreEnv();
  }
});

test('B4 合法钉选(env) → 行为不变:钉选通道先试且成功', async () => {
  saveEnv();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'envpin-ok-'));
  try {
    process.env.GATEWAY_PREFERRED_ADAPTER = 'api';
    process.env.GATEWAY_PREFERRED_MODEL = 'step-5-preview';
    delete process.env.GATEWAY_PREFERRED_STRICT;
    process.env.PROXY_MODEL_ROUTE_MAP = JSON.stringify({
      'step-5-preview': { target: 'api:stepfun-step-plan:step-5-preview', strict: true },
    });
    process.env.GATEWAY_POOL_MAX_RETRIES = '1';
    process.env.GATEWAY_MAX_RETRY_DELAY_BUDGET_MS = '0';
    process.env.GATEWAY_COOLDOWN_SELF_HEAL_ENABLED = 'false';
    seedLastVerified(tmp, null);

    resetGateway();
    const other = mkAdapter('other', async () => ({ success: true, content: 'OTHER' }));
    const api = mkAdapter(
      'api',
      async () => ({ success: true, content: 'API-OK', provider: 'api', adapter: 'api' })
    );
    gateway._adapters = [other, api];

    const chunks = [];
    const r = await gateway.generate('t044-valid-pin', { onChunk: (c) => chunks.push(c) });
    assert.equal(r.success, true);
    assert.equal(api._calls.n, 1, '钉选通道先试');
    assert.equal(other._calls.n, 0);
    assert.equal(r.actualAdapter, 'api');
    assert.equal(api._calls.args[0][1].model, 'step-5-preview', '钉选模型照常挂载');
    const degraded = chunks
      .filter((c) => c && c.type === 'status')
      .map((c) => c.text || '')
      .filter((t) => t.includes('env 钉选无效'));
    assert.equal(degraded.length, 0, '合法钉选不得触发降级通知');
  } finally {
    restoreEnv();
  }
});

test('B5 门控关 + env 死钉选 → 全链路回退(级联兜底,无降级通知)', async () => {
  saveEnv();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'envpin-off-'));
  try {
    process.env.KHY_ENV_PIN_VALIDATION = '0';
    process.env.GATEWAY_PREFERRED_ADAPTER = 'deadad';
    delete process.env.GATEWAY_PREFERRED_MODEL;
    delete process.env.GATEWAY_PREFERRED_STRICT;
    process.env.GATEWAY_POOL_MAX_RETRIES = '1';
    process.env.GATEWAY_MAX_RETRY_DELAY_BUDGET_MS = '0';
    process.env.GATEWAY_COOLDOWN_SELF_HEAL_ENABLED = 'false';
    seedLastVerified(tmp, null);

    resetGateway();
    const dead = mkAdapter('deadad', async () => ({ success: true }), { available: false });
    const live = mkAdapter(
      'liveok',
      async () => ({ success: true, content: 'OK', provider: 'liveok', adapter: 'liveok' })
    );
    gateway._adapters = [dead, live];

    const chunks = [];
    const r = await gateway.generate('t044-gate-off', { onChunk: (c) => chunks.push(c) });
    assert.equal(r.success, true, '既有 envPinUnavailableRelax 路径照常兜底');
    assert.notEqual(r.errorType, 'env_pin_invalid');
    const degraded = chunks
      .filter((c) => c && c.type === 'status')
      .map((c) => c.text || '')
      .filter((t) => t.includes('env 钉选无效'));
    assert.equal(degraded.length, 0, '门控关 → 无降级通知');
  } finally {
    restoreEnv();
  }
});

test('B6 env 死钉选 × 2 → 验证期租约到期写回 .env(adapter=auto)', async () => {
  saveEnv();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'envpin-lease-'));
  try {
    const envFile = path.join(tmp, '.env');
    fs.writeFileSync(envFile, 'GATEWAY_PREFERRED_ADAPTER=deadad\nGATEWAY_PREFERRED_STRICT=true\n');
    process.env.KHY_ENV_FILE = envFile;
    process.env.KHY_ENV_SYNC_ROOT = 'false';
    process.env.GATEWAY_PREFERRED_ADAPTER = 'deadad';
    process.env.GATEWAY_PREFERRED_STRICT = 'true';
    delete process.env.GATEWAY_PREFERRED_MODEL;
    process.env.GATEWAY_POOL_MAX_RETRIES = '1';
    process.env.GATEWAY_MAX_RETRY_DELAY_BUDGET_MS = '0';
    process.env.GATEWAY_COOLDOWN_SELF_HEAL_ENABLED = 'false';
    delete process.env.KHY_ENV_PIN_LEASE; // 默认开
    seedLastVerified(tmp, null);

    resetGateway();
    const dead = mkAdapter('deadad', async () => ({ success: true }), { available: false });
    const live = mkAdapter(
      'liveok',
      async () => ({ success: true, content: 'OK', provider: 'liveok', adapter: 'liveok' })
    );
    gateway._adapters = [dead, live];

    await gateway.generate('t044-lease-1', { onChunk: () => {} });
    let text = fs.readFileSync(envFile, 'utf-8');
    assert.match(text, /GATEWAY_PREFERRED_ADAPTER=deadad/, '第 1 次不得解钉');

    const r2 = await gateway.generate('t044-lease-2', { onChunk: () => {} });
    assert.equal(r2.success, true);
    text = fs.readFileSync(envFile, 'utf-8');
    assert.match(text, /GATEWAY_PREFERRED_ADAPTER=auto/, '验证期租约到期应写回 auto');
    assert.match(text, /GATEWAY_PREFERRED_STRICT=false/);
  } finally {
    restoreEnv();
  }
});

// ── C. 展示路(getActiveAdapter 的 pinnedSkipped 扩展)──────────────────────────

test('C1 死钉选 + 未路由模型 → pinnedSkipped 两维度并报 + 回退目标', () => {
  saveEnv();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'envpin-display-'));
  try {
    process.env.GATEWAY_PREFERRED_ADAPTER = 'codex';
    process.env.GATEWAY_PREFERRED_MODEL = 'gpt-5.3-codex-review';
    delete process.env.GATEWAY_PREFERRED_STRICT;
    process.env.PROXY_MODEL_ROUTE_MAP = JSON.stringify({
      'step-5-preview': { target: 'api:stepfun-step-plan:step-5-preview', strict: true },
    });
    seedLastVerified(tmp, 'api', 'step-5-preview');

    resetGateway();
    const codex = mkAdapter('codex', async () => ({ success: true }), { available: false });
    const api = mkAdapter('api', async () => ({ success: true }));
    gateway._adapters = [codex, api];

    const st = gateway.getActiveAdapter();
    assert.ok(st && st.pinnedSkipped && st.pinnedSkipped.active);
    assert.equal(st.pinnedSkipped.adapter, 'codex');
    assert.equal(st.pinnedSkipped.adapterUnavailable, true);
    assert.equal(st.pinnedSkipped.model, 'gpt-5.3-codex-review');
    assert.equal(st.pinnedSkipped.modelUnroutable, true, '模型未路由维度应单独成立');
    assert.equal(st.pinnedSkipped.fallbackAdapter, 'api');
    assert.equal(st.pinnedSkipped.fallbackModel, 'step-5-preview');
    assert.equal(st.pinnedSkipped.requestTriesFirst, false);
    assert.equal(st.modelSource, 'lastVerified');
  } finally {
    restoreEnv();
  }
});

test('C2 死钉选 + 模型在路由表 → 只报通道维度(modelUnroutable=false)', () => {
  saveEnv();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'envpin-display2-'));
  try {
    process.env.GATEWAY_PREFERRED_ADAPTER = 'codex';
    process.env.GATEWAY_PREFERRED_MODEL = 'gpt-5.3-codex';
    delete process.env.GATEWAY_PREFERRED_STRICT;
    process.env.PROXY_MODEL_ROUTE_MAP = JSON.stringify({
      'gpt-5.3-codex': { target: 'api:opencode-zen-responses:gpt-5.3-codex', strict: true },
    });
    seedLastVerified(tmp, 'api', 'step-5-preview');

    resetGateway();
    const codex = mkAdapter('codex', async () => ({ success: true }), { available: false });
    const api = mkAdapter('api', async () => ({ success: true }));
    gateway._adapters = [codex, api];

    const st = gateway.getActiveAdapter();
    assert.ok(st && st.pinnedSkipped && st.pinnedSkipped.active);
    assert.equal(st.pinnedSkipped.adapterUnavailable, true);
    assert.equal(st.pinnedSkipped.modelUnroutable, false, '模型可解析 → 只报通道');
    assert.equal(st.pinnedSkipped.fallbackModel, 'step-5-preview');
  } finally {
    restoreEnv();
  }
});

test('C3 合法钉选命中 Tier1 → 不产生 pinnedSkipped(行为不变)', () => {
  saveEnv();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'envpin-display3-'));
  try {
    process.env.GATEWAY_PREFERRED_ADAPTER = 'api';
    process.env.GATEWAY_PREFERRED_MODEL = 'step-5-preview';
    delete process.env.GATEWAY_PREFERRED_STRICT;
    process.env.PROXY_MODEL_ROUTE_MAP = JSON.stringify({
      'step-5-preview': { target: 'api:stepfun-step-plan:step-5-preview', strict: true },
    });
    seedLastVerified(tmp, null);

    resetGateway();
    const api = mkAdapter('api', async () => ({ success: true }));
    gateway._adapters = [api];

    const st = gateway.getActiveAdapter();
    assert.ok(st);
    assert.equal(st.pinnedSkipped, undefined, 'Tier1 命中 → 无跳过标记');
    assert.equal(st.activeModel, 'step-5-preview');
    assert.equal(st.modelSource, 'env');
  } finally {
    restoreEnv();
  }
});

// ── D. 页脚渲染(FooterBar 最小扩展)────────────────────────────────────────────

test('D1 页脚渲染:模型维度 + 回退目标追加', async () => {
  const React = require('react');
  const { Writable } = require('stream');
  const { EventEmitter } = require('events');
  const rt = require('../../src/cli/tui/inkRuntime');
  await rt.loadInk();
  const ink = rt.get();
  const FooterBar = require('../../src/cli/tui/ink-components/FooterBar');

  const fakeStdout = () => {
    let buffer = '';
    const stream = new Writable({
      write(chunk, _enc, cb) {
        buffer += chunk.toString();
        cb();
      },
    });
    stream.columns = 200;
    stream.rows = 24;
    stream.isTTY = false;
    stream.getBuffer = () => buffer;
    return stream;
  };
  const fakeStdin = () => {
    const stream = new EventEmitter();
    stream.isTTY = true;
    stream.setRawMode = () => stream;
    stream.setEncoding = () => stream;
    stream.resume = () => stream;
    stream.pause = () => stream;
    stream.ref = () => {};
    stream.unref = () => {};
    stream.read = () => null;
    return stream;
  };
  const renderFooter = async (props) => {
    const stdout = fakeStdout();
    const instance = ink.render(
      React.createElement(FooterBar, {
        model: 'step-5-preview',
        contextPct: 5,
        contextLimit: 200000,
        ...props,
      }),
      { stdout, stdin: fakeStdin(), exitOnCtrlC: false, patchConsole: false }
    );
    await new Promise((r) => setTimeout(r, 40));
    const frame = stdout.getBuffer();
    instance.unmount();
    return frame;
  };

  const frame = await renderFooter({
    pinnedSkip: {
      active: true,
      adapter: 'codex',
      strict: false,
      requestTriesFirst: false,
      adapterUnavailable: true,
      model: 'gpt-5.3-codex-review',
      modelUnroutable: true,
      fallbackAdapter: 'api',
      fallbackModel: 'step-5-preview',
    },
  });
  assert.match(frame, /codex 通道不可用/);
  assert.match(frame, /且模型 gpt-5.3-codex-review 未在路由表注册/);
  assert.match(frame, /已自动回退到 step-5-preview/);

  // 旧形状(无扩展字段)→ 基础文案逐字节回退。
  const legacyFrame = await renderFooter({
    pinnedSkip: { active: true, adapter: 'deadad', strict: false, requestTriesFirst: false },
  });
  assert.match(legacyFrame, /deadad 通道不可用，已自动回退/);
  assert.doesNotMatch(legacyFrame, /未在路由表注册/);
  assert.doesNotMatch(legacyFrame, /已自动回退到/);
});
