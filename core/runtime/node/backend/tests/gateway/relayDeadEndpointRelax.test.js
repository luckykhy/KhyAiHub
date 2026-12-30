'use strict';

/**
 * relayDeadEndpointRelax.test.js — a dead HTTP relay endpoint must not lock out
 * every other channel under env-level strict routing.
 *
 * Reproduction: `khy config set model.base_url <trae>` used to pin
 *   GATEWAY_PREFERRED_ADAPTER=relay_api + GATEWAY_PREFERRED_STRICT=true.
 * When that endpoint is dead (HTTP 404 → the gateway classifier reports
 * `model_not_found`), strict made the cascade `continue` past EVERY other
 * adapter — including a healthy native GLM/Claude channel — so the whole turn
 * failed 404. `khy test` only probes connectivity (GET), never a real chat, so
 * it kept returning 200 while chat always 404'd.
 *
 * Fix (change A): for HTTP relay adapters (relay_api / api / relay) under
 * env-level strict (NOT a per-call user pin), a dead-endpoint error type
 * (model_not_found / unavailable / bad_request / server_error) relaxes strict
 * and lets the cascade fall back to a working channel. Gated by
 * KHY_RELAY_DEADENDPOINT_RELAX (default on). auth / rate_limit are deliberately
 * excluded — a live-but-throttled endpoint (e.g. GLM code 1302) must be retried
 * in place / key-rotated, never cascaded away.
 *
 * These cases are the preserved reproduction + the invariants proving the fix
 * cannot spill into the two protected regimes (user-pinned; live-but-throttled).
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// [T-059 批43] 数据家钉选必须先于下面 aiGateway 的 require：本套件在网关单例上
// 驱动真实 generate()（不桩 routeLatencyStore / eventLog），账本经 getDataDir()
// 落 getDataHome()；且 aiGateway 加载链上的模块级单例（taskStore 一类）在
// require 时就会解析数据家。钉在 require 之前，单文件裸跑（无 --require 预置）
// 时写入全部落临时目录（本机便携部署下真实落点 = 仓内 works/data/khy）。
// 手法同 t057EnvPinWriteGuard.test.js:39-43；.env 侧钉选仍在下方既有隔离块。
const TMP_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'relayrelax-data-'));
process.env.KHY_DATA_HOME = TMP_DATA_DIR;
process.env.KHY_PROJECT_DATA_HOME = path.join(TMP_DATA_DIR, 'project');

const gateway = require('../../src/services/gateway/aiGateway');

// ── [T-059] 测试卫生隔离：本套件三个用例全部经 env 钉选 relay_api 并逐一失败,
// 跑在网关单例上且 resetGateway 不清租约状态 —— 第 2 个用例即达
// KHY_ENV_PIN_LEASE 默认上限(2),writeEnvPatch 会把 GATEWAY_PREFERRED_ADAPTER
// 改写成 auto 并落盘**用户真实 .env**(KHY_ENV_FILE 未钉时)。钉临时 .env +
// KHY_ENV_SYNC_ROOT=false 断 repo 镜像;手法同 t057EnvPinWriteGuard.test.js。
const TMP_ENV_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'relayrelax-env-'));
const TMP_ENV_FILE = path.join(TMP_ENV_DIR, '.env');
fs.writeFileSync(
  TMP_ENV_FILE,
  '# relayDeadEndpointRelax fixture — 临时 .env（T-059 隔离，绝不触碰用户真实 .env）\n' +
    'GATEWAY_PREFERRED_ADAPTER=relay_api\nGATEWAY_PREFERRED_STRICT=true\n',
  'utf8'
);

// Plain mock adapter entry (no jest): a closure-counted generate().
function mkAdapter(key, impl, opts = {}) {
  const calls = { n: 0, args: [] };
  const { available = true, enabled = true } = opts;
  return {
    key, enabled, available, priority: 1,
    adapter: {
      detect: () => available,
      getStatus: () => ({ name: key, available, detail: 'ok' }),
      generate: async (...a) => { calls.n++; calls.args.push(a); return impl(...a); },
    },
    _calls: calls,
  };
}

// A thrown HTTP error whose statusCode drives the gateway classifier.
function httpErr(statusCode, message) {
  const e = new Error(message || `HTTP ${statusCode}`);
  e.statusCode = statusCode;
  return e;
}

const ENV_KEYS = [
  'GATEWAY_PREFERRED_ADAPTER', 'GATEWAY_PREFERRED_STRICT',
  'GATEWAY_STRICT_AUTO_RELAX_ON_PROCESS', 'GATEWAY_STRICT_AUTO_RELAX_MIN_FAILURES',
  'KHY_RELAY_DEADENDPOINT_RELAX',
  // Determinism knobs: no retry backoff (fast, single attempt) and no lingering
  // cooldown self-heal timers that would leak fast-fail state into later tests.
  'GATEWAY_POOL_MAX_RETRIES', 'GATEWAY_MAX_RETRY_DELAY_BUDGET_MS',
  'GATEWAY_COOLDOWN_SELF_HEAL_ENABLED',
  // [T-059] 随 ENV_KEYS 保存/还原,但每个 beforeEach 重新钉回临时值(见下)——
  // delete 后不钉回,租约写回就会落到用户真实 .env。
  'KHY_ENV_FILE', 'KHY_ENV_SYNC_ROOT',
  // [T-059 批43] 数据家两键同纪律：delete 后不钉回,getDataDir 链就解析到
  // 真实数据家（route_latency.json / events / 指针）。
  'KHY_DATA_HOME', 'KHY_PROJECT_DATA_HOME',
];
let _saved;

// ── 环境解耦（2026-11-23 T-034）────────────────────────────────────────────
// 本文件测的是**死中继端点放宽 strict 的级联语义**，但 mock 的 relay_api/claude
// 会踩中两条隐藏的环境依赖，在干净 shell 里表现为「preferred 0 尝试」的假红：
//
// ① relay_api 的密钥池闸（aiGatewayGenerateMethod.js 的 API Key Pool 分支）：
//    relay_api 在级联里走 apiKeyPool 的 'relay' 提供者，环境池无 relay key 时
//    hasAvailableKeys('relay')=false → 池分支静默 continue（零尝试、零留痕），
//    mock 根本不被调用，后续放宽/不回退断言全部失去对象。经 env 注入一枚测试
//    key 并 reload() 进内存——reload() 只把磁盘/env 镜像进内存、绝不调 save()，
//    且 save() 本就跳过 label='env' 的条目，用户的 api_keys.json 不会被写入。
//
// ② 外部智能体委派审批闸（services/gateway/delegationGate.js）：默认策略 ask，
//    headless（无 onControlRequest）一律拒绝 → mock 的 claude 兜底通道进不到
//    generate。按闸自己的回滚开关放行（KHY_DELEGATION_APPROVAL=allow），把闸关在
//    本文件之外——与 tests/aiGateway.stability.regressions.test.js:80 同惯例。
//    闸自身由 src/services/gateway/delegationGate.test.js 覆盖，不因放行而失守。
let _savedDelegationApproval;
let _savedRelayApiKey;
function isolateFromAmbientEnv() {
  const pool = require('../../src/services/apiKeyPool');
  _savedDelegationApproval = process.env.KHY_DELEGATION_APPROVAL;
  _savedRelayApiKey = process.env.RELAY_API_KEY;
  process.env.KHY_DELEGATION_APPROVAL = 'allow';
  process.env.RELAY_API_KEY = 't034-test-relay-key';
  pool.reload();
}
function restoreAmbientEnv() {
  const pool = require('../../src/services/apiKeyPool');
  if (_savedDelegationApproval === undefined) delete process.env.KHY_DELEGATION_APPROVAL;
  else process.env.KHY_DELEGATION_APPROVAL = _savedDelegationApproval;
  if (_savedRelayApiKey === undefined) delete process.env.RELAY_API_KEY;
  else process.env.RELAY_API_KEY = _savedRelayApiKey;
  pool.reload();
}

function applyDeterminismEnv() {
  process.env.GATEWAY_POOL_MAX_RETRIES = '1';
  process.env.GATEWAY_MAX_RETRY_DELAY_BUDGET_MS = '0';
  process.env.GATEWAY_COOLDOWN_SELF_HEAL_ENABLED = 'false';
}

function resetGateway() {
  gateway._initialized = true;
  gateway._initPromise = null;
  gateway._adapters = [];
  gateway._failoverOrderCache = null;
  gateway._cooldownSelfHealMeta = {};
  gateway._cooldownSelfHealInFlight = new Map();
  // Drop any pending self-heal timers so a prior test cannot re-populate
  // _adapterLastError mid-run and skip a relay we expect to be tried.
  if (gateway._cooldownSelfHealMidpointTimers) {
    for (const t of gateway._cooldownSelfHealMidpointTimers.values?.() || []) { try { clearTimeout(t); } catch { /* noop */ } }
    gateway._cooldownSelfHealMidpointTimers = new Map();
  }
  if (gateway._cooldownSelfHealTimer) { try { clearInterval(gateway._cooldownSelfHealTimer); } catch { /* noop */ } gateway._cooldownSelfHealTimer = null; }
  if (gateway._adapterFailures) { for (const k of Object.keys(gateway._adapterFailures)) delete gateway._adapterFailures[k]; }
  if (gateway._adapterLastError) { for (const k of Object.keys(gateway._adapterLastError)) delete gateway._adapterLastError[k]; }
}

// Capture gateway status chunks so we can assert the relax notice fired.
function statusCollector() {
  const seen = [];
  return {
    seen,
    onChunk: (chunk) => { if (chunk && chunk.type === 'status' && chunk.text) seen.push(String(chunk.text)); },
  };
}

describe('aiGateway — dead relay endpoint relaxes env-level strict', () => {
  beforeEach(() => {
    _saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    for (const k of ENV_KEYS) delete process.env[k];
    isolateFromAmbientEnv();
    applyDeterminismEnv();
    // [T-059] 钉死临时 .env:租约到期写回只许碰它(用户真实 .env 一字节不动)。
    process.env.KHY_ENV_FILE = TMP_ENV_FILE;
    process.env.KHY_ENV_SYNC_ROOT = 'false';
    // [T-059 批43] 数据家每轮重新钉死:getDataDir 链只许落临时数据家。
    process.env.KHY_DATA_HOME = TMP_DATA_DIR;
    process.env.KHY_PROJECT_DATA_HOME = path.join(TMP_DATA_DIR, 'project');
    process.env.GATEWAY_PREFERRED_ADAPTER = 'relay_api';
    process.env.GATEWAY_PREFERRED_STRICT = 'true';
    resetGateway();
  });
  afterEach(() => {
    restoreAmbientEnv();
    for (const k of ENV_KEYS) {
      if (_saved[k] === undefined) delete process.env[k];
      else process.env[k] = _saved[k];
    }
  });

  test('relay_api 404 (model_not_found) → relax, fall back to a healthy channel', async () => {
    const relay = mkAdapter('relay_api', async () => { throw httpErr(404, 'Request failed with status code 404'); });
    const claude = mkAdapter('claude', async () => ({ success: true, content: 'GLM FALLBACK', provider: 'claude', adapter: 'claude', attempts: [] }));
    gateway._adapters = [relay, claude];

    const { seen, onChunk } = statusCollector();
    const result = await gateway.generate('relay-relax-404', { onChunk });

    assert.equal(result.success, true, 'a dead relay endpoint must not fail the whole turn');
    assert.ok(relay._calls.n >= 1, 'the preferred relay is tried');
    assert.equal(claude._calls.n, 1, 'the cascade falls back to the healthy channel');
    assert.match(String(result.content || ''), /GLM FALLBACK/);
    assert.ok(seen.some((s) => /临时放宽 strict/.test(s)), 'a relax notice is surfaced to the user');
  });

  test('relay_api 400 (bad_request) also relaxes and falls back', async () => {
    const relay = mkAdapter('relay_api', async () => { throw httpErr(400, 'HTTP 400 bad request'); });
    const claude = mkAdapter('claude', async () => ({ success: true, content: 'FB', provider: 'claude', adapter: 'claude', attempts: [] }));
    gateway._adapters = [relay, claude];

    const result = await gateway.generate('relay-relax-400', { onChunk: () => {} });
    assert.equal(result.success, true);
    assert.ok(relay._calls.n >= 1);
    assert.equal(claude._calls.n, 1);
  });

  test('relay_api 502 (server_error) also relaxes and falls back', async () => {
    const relay = mkAdapter('relay_api', async () => { throw httpErr(502, 'HTTP 502 bad gateway'); });
    const claude = mkAdapter('claude', async () => ({ success: true, content: 'FB', provider: 'claude', adapter: 'claude', attempts: [] }));
    gateway._adapters = [relay, claude];

    const result = await gateway.generate('relay-relax-502', { onChunk: () => {} });
    assert.equal(result.success, true);
    assert.ok(relay._calls.n >= 1);
    assert.equal(claude._calls.n, 1);
  });
});

describe('aiGateway — dead relay relax does NOT spill into protected regimes', () => {
  beforeEach(() => {
    _saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    for (const k of ENV_KEYS) delete process.env[k];
    isolateFromAmbientEnv();
    applyDeterminismEnv();
    // [T-059] 钉死临时 .env:租约到期写回只许碰它(用户真实 .env 一字节不动)。
    process.env.KHY_ENV_FILE = TMP_ENV_FILE;
    process.env.KHY_ENV_SYNC_ROOT = 'false';
    // [T-059 批43] 数据家每轮重新钉死:getDataDir 链只许落临时数据家。
    process.env.KHY_DATA_HOME = TMP_DATA_DIR;
    process.env.KHY_PROJECT_DATA_HOME = path.join(TMP_DATA_DIR, 'project');
    resetGateway();
  });
  afterEach(() => {
    restoreAmbientEnv();
    for (const k of ENV_KEYS) {
      if (_saved[k] === undefined) delete process.env[k];
      else process.env[k] = _saved[k];
    }
  });

  test('process-sensitive codex 404 does NOT relax via the relay branch (non-relay stays strict)', async () => {
    process.env.GATEWAY_PREFERRED_ADAPTER = 'codex';
    process.env.GATEWAY_PREFERRED_STRICT = 'true';
    const codex = mkAdapter('codex', async () => { throw httpErr(404, 'Request failed with status code 404'); });
    const claude = mkAdapter('claude', async () => ({ success: true, content: 'FB', provider: 'claude', adapter: 'claude', attempts: [] }));
    gateway._adapters = [codex, claude];

    const result = await gateway.generate('no-relax-codex-404', { onChunk: () => {} });
    assert.equal(result.success, false, 'codex is not an HTTP relay; a 404 must not relax strict');
    assert.ok(codex._calls.n >= 1);
    assert.equal(claude._calls.n, 0, 'no cascade for a non-relay strict adapter on a non-process error');
  });

  test('user-pinned relay_api 404 does NOT relax (explicit pin is honored)', async () => {
    const relay = mkAdapter('relay_api', async () => { throw httpErr(404, 'Request failed with status code 404'); });
    const claude = mkAdapter('claude', async () => ({ success: true, content: 'FB', provider: 'claude', adapter: 'claude', attempts: [] }));
    gateway._adapters = [relay, claude];

    const result = await gateway.generate('no-relax-pinned-404', {
      preferredAdapter: 'relay_api', strictPreferred: true, userPinnedAdapter: true, onChunk: () => {},
    });
    assert.equal(result.success, false, 'a per-call pinned channel must fail in-channel, not cascade');
    assert.ok(relay._calls.n >= 1);
    assert.equal(claude._calls.n, 0);
  });

  test('gate off (KHY_RELAY_DEADENDPOINT_RELAX=false) → 404 keeps old strict behavior (fails)', async () => {
    process.env.GATEWAY_PREFERRED_ADAPTER = 'relay_api';
    process.env.GATEWAY_PREFERRED_STRICT = 'true';
    process.env.KHY_RELAY_DEADENDPOINT_RELAX = 'false';
    const relay = mkAdapter('relay_api', async () => { throw httpErr(404, 'Request failed with status code 404'); });
    const claude = mkAdapter('claude', async () => ({ success: true, content: 'FB', provider: 'claude', adapter: 'claude', attempts: [] }));
    gateway._adapters = [relay, claude];

    const result = await gateway.generate('no-relax-gateoff-404', { onChunk: () => {} });
    assert.equal(result.success, false, 'with the gate off the relax must not fire');
    assert.ok(relay._calls.n >= 1);
    assert.equal(claude._calls.n, 0);
  });

  test('relay_api 429 (rate_limit) does NOT relax — a live-but-throttled endpoint stays in-channel', async () => {
    process.env.GATEWAY_PREFERRED_ADAPTER = 'relay_api';
    process.env.GATEWAY_PREFERRED_STRICT = 'true';
    const relay = mkAdapter('relay_api', async () => { throw httpErr(429, 'HTTP 429 too many requests'); });
    const claude = mkAdapter('claude', async () => ({ success: true, content: 'FB', provider: 'claude', adapter: 'claude', attempts: [] }));
    gateway._adapters = [relay, claude];

    const result = await gateway.generate('no-relax-429', { onChunk: () => {} });
    assert.equal(result.success, false, 'rate_limit must not cascade away — retry/key-rotate in place');
    assert.equal(claude._calls.n, 0);
  });

  test('relay_api 401 (auth) does NOT relax — an auth-rejected endpoint stays in-channel', async () => {
    process.env.GATEWAY_PREFERRED_ADAPTER = 'relay_api';
    process.env.GATEWAY_PREFERRED_STRICT = 'true';
    const relay = mkAdapter('relay_api', async () => { throw httpErr(401, 'HTTP 401 unauthorized'); });
    const claude = mkAdapter('claude', async () => ({ success: true, content: 'FB', provider: 'claude', adapter: 'claude', attempts: [] }));
    gateway._adapters = [relay, claude];

    const result = await gateway.generate('no-relax-401', { onChunk: () => {} });
    assert.equal(result.success, false, 'auth failure must not cascade away — fix the key');
    assert.equal(claude._calls.n, 0);
  });
});
