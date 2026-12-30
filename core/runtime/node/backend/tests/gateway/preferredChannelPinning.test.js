'use strict';

/**
 * preferredChannelPinning.test.js — retry must not spill into unselected channels.
 *
 * [EvoRequirement] 重试机制中的渠道选择错位: a user explicitly picked a non-trae
 * channel; after consecutive failures the cascade relaxed `strictPreferredOnly`
 * and re-walked the FULL adapter list (kiro→cursor→trae→…), calling trae — a
 * channel the user never selected — and burning retry budget on its HTTP 404.
 *
 * Root cause: `strictPreferredOnly` is a mutable flag the auto-relax / self-heal
 * machinery downgrades to false (pre-loop, on process/timeout/network failure,
 * on language mismatch). Once false, the per-iteration guard
 *   `if (strictPreferredOnly && entry.key !== preferredAdapter) continue;`
 * stops skipping unselected adapters, so the cascade reaches trae.
 *
 * Fix: a DURABLE `userPinned` signal (modelRouter) threaded as
 * `userPinnedAdapter` (proxyServer → gateway) that distinguishes "user explicitly
 * pinned this channel" from "strict because of an env default". When pinned, the
 * relax sites are suppressed so strict can never be downgraded — the cascade
 * skips every unselected adapter and the request fails within the chosen channel
 * with a clear cause. env-default strict KEEPS its auto-relax resilience (the
 * hard constraint: normal retry/cascade must not regress).
 *
 * These cases are the PRESERVED reproduction set + the invariants proving it
 * cannot regress.
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// [T-059 批43] 数据家钉选必须先于下面 modelRouter / aiGateway 的 require：本套件
// 在网关单例上驱动真实 generate()（不桩 routeLatencyStore / eventLog），账本经
// getDataDir() 落 getDataHome()；且 aiGateway 加载链上的模块级单例（taskStore
// 一类）在 require 时就会解析数据家。钉在 require 之前，单文件裸跑（无 --require
// 预置）时写入全部落临时目录（本机便携部署下真实落点 = 仓内 works/data/khy）。
// 手法同 t057EnvPinWriteGuard.test.js:39-43；.env 侧钉选仍在下方既有隔离块。
const TMP_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pinchannel-data-'));
process.env.KHY_DATA_HOME = TMP_DATA_DIR;
process.env.KHY_PROJECT_DATA_HOME = path.join(TMP_DATA_DIR, 'project');

const { resolveModelRoute } = require('../../src/services/gateway/modelRouter');
const gateway = require('../../src/services/gateway/aiGateway');

// ── [T-059] 测试卫生隔离：本套件在网关单例上驱动真实 generate(),「env-default
// strict」用例经 env 钉选通道并失败 —— 租约(KHY_ENV_PIN_LEASE)计数落在单例
// _envPinLeaseState 上,KHY_ENV_FILE 未钉时一旦到期,writeEnvPatch 会改写
// **用户真实 .env**。钉临时 .env + KHY_ENV_SYNC_ROOT=false 断 repo 镜像;
// 手法同 t057EnvPinWriteGuard.test.js / relayDeadEndpointRelax.test.js。
const TMP_ENV_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pinchannel-env-'));
const TMP_ENV_FILE = path.join(TMP_ENV_DIR, '.env');
fs.writeFileSync(
  TMP_ENV_FILE,
  '# preferredChannelPinning fixture — 临时 .env（T-059 隔离，绝不触碰用户真实 .env）\n' +
    'GATEWAY_PREFERRED_ADAPTER=codex\nGATEWAY_PREFERRED_STRICT=true\n',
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

const ENV_KEYS = [
  'GATEWAY_PREFERRED_ADAPTER', 'GATEWAY_PREFERRED_STRICT',
  'GATEWAY_STRICT_AUTO_RELAX_ON_PROCESS', 'GATEWAY_STRICT_AUTO_RELAX_MIN_FAILURES',
  // [T-059] 随 ENV_KEYS 保存/还原,但每个 beforeEach 重新钉回临时值(见下)——
  // delete 后不钉回,租约写回就会落到用户真实 .env。
  'KHY_ENV_FILE', 'KHY_ENV_SYNC_ROOT',
  // [T-059 批43] 数据家两键同纪律：delete 后不钉回,getDataDir 链就解析到
  // 真实数据家（route_latency.json / events / 指针）。
  'KHY_DATA_HOME', 'KHY_PROJECT_DATA_HOME',
];
let _saved;

// ── 环境解耦（2026-11-23 T-034）────────────────────────────────────────────
// 本文件测的是**钉选/级联语义**，但 mock 的 codex/claude/relay_api 会踩中两条
// 隐藏的环境依赖，在干净 shell 里表现为「钉选通道 0 尝试」的假红（与钉选逻辑无关）：
//
// ① 外部智能体委派审批闸（services/gateway/delegationGate.js）：默认策略 ask，
//    headless（无 onControlRequest）一律拒绝 → mock 的 codex/claude 根本进不到
//    generate，attempts 里只有 delegation_denied。按闸自己的回滚开关放行
//    （KHY_DELEGATION_APPROVAL=allow），把闸关在本文件之外——与
//    tests/aiGateway.stability.regressions.test.js:80 同惯例（该文件头部注释
//    即为此设：本文件测网关失败路径，不是委派闸）。闸自身由
//    src/services/gateway/delegationGate.test.js 覆盖，不因本文件放行而失守。
//
// ② relay_api 的密钥池闸（aiGatewayGenerateMethod.js 的 API Key Pool 分支）：
//    relay_api 在级联里走 apiKeyPool 的 'relay' 提供者，环境池无 relay key 时
//    hasAvailableKeys('relay')=false → 池分支静默 continue（零尝试、零留痕），
//    mock 同样不被调用。经 env 注入一枚测试 key 并 reload() 进内存——reload()
//    只把磁盘/env 镜像进内存、绝不调 save()，且 save() 本就跳过 label='env' 的
//    条目，用户的 api_keys.json 不会被写入。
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

describe('modelRouter — userPinned signal (explicit vs env-default)', () => {
  test('adapter-scoped model string (claude/sonnet) is user-pinned', () => {
    const r = resolveModelRoute({ model: 'claude/sonnet' });
    assert.equal(r.preferredAdapter, 'claude');
    assert.equal(r.userPinned, true);
    assert.equal(r.metadata.userPinned, true);
  });

  test('colon syntax (codex:gpt-5) is user-pinned', () => {
    const r = resolveModelRoute({ model: 'codex:gpt-5' });
    assert.equal(r.preferredAdapter, 'codex');
    assert.equal(r.userPinned, true);
  });

  test('caller forcing strictPreferred on a routed adapter is user-pinned', () => {
    const r = resolveModelRoute({ model: 'claude/sonnet', strictPreferred: true });
    assert.equal(r.userPinned, true);
  });

  test('an explicit strict route rule is user-pinned', () => {
    // BUILTIN_MODEL_ROUTE_MAP marks sensenova-u1-fast strict:true.
    const r = resolveModelRoute({ model: 'sensenova-u1-fast' });
    assert.equal(r.userPinned, true);
  });

  test('a plain model (no explicit selection) is NOT pinned — cascade stays flexible', () => {
    const r = resolveModelRoute({ model: 'gpt-4o' });
    assert.equal(r.userPinned, false);
    assert.equal(r.metadata.userPinned, false);
  });

  test('auto / no adapter is never pinned', () => {
    const r = resolveModelRoute({ model: '', defaultPreferredAdapter: 'auto' });
    assert.equal(r.userPinned, false);
  });
});

describe('aiGateway — pinned channel must not cascade into unselected adapters', () => {
  beforeEach(() => {
    _saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    for (const k of ENV_KEYS) delete process.env[k];
    isolateFromAmbientEnv();
    // [T-059] 钉死临时 .env:租约到期写回只许碰它(用户真实 .env 一字节不动)。
    process.env.KHY_ENV_FILE = TMP_ENV_FILE;
    process.env.KHY_ENV_SYNC_ROOT = 'false';
    // [T-059 批43] 数据家每轮重新钉死:getDataDir 链只许落临时数据家。
    process.env.KHY_DATA_HOME = TMP_DATA_DIR;
    process.env.KHY_PROJECT_DATA_HOME = path.join(TMP_DATA_DIR, 'project');
    process.env.GATEWAY_STRICT_AUTO_RELAX_ON_PROCESS = 'true';
    gateway._initialized = true;
    gateway._initPromise = null;
    gateway._adapters = [];
    // Clear accumulated failure / fast-fail / circuit state so it can't leak
    // across tests (a prior test's recorded failure would otherwise trip a
    // circuit breaker and skip the adapter, masking the real cascade behavior).
    if (gateway._adapterFailures) { for (const k of Object.keys(gateway._adapterFailures)) delete gateway._adapterFailures[k]; }
    if (gateway._adapterLastError) { for (const k of Object.keys(gateway._adapterLastError)) delete gateway._adapterLastError[k]; }
  });
  afterEach(() => {
    restoreAmbientEnv();
    for (const k of ENV_KEYS) {
      if (_saved[k] === undefined) delete process.env[k];
      else process.env[k] = _saved[k];
    }
  });

  test('pinned channel fails with HTTP 404 → trae (unselected) is NEVER called', async () => {
    const codex = mkAdapter('codex', async () => { const e = new Error('HTTP 404 not found'); e.statusCode = 404; throw e; });
    const trae = mkAdapter('trae', async () => ({ success: true, content: 'TRAE REPLY', provider: 'trae', adapter: 'trae', attempts: [] }));
    gateway._adapters = [codex, trae];

    const result = await gateway.generate('hi', {
      preferredAdapter: 'codex', strictPreferred: true, userPinnedAdapter: true, onChunk: () => {},
    });

    assert.equal(result.success, false, 'pinned channel failure must not be masked by a fallback success');
    assert.equal(codex._calls.n, 1, 'the pinned channel is tried');
    assert.equal(trae._calls.n, 0, 'the unselected trae channel must NOT be called');
    assert.match(String(result.content || ''), /404/, 'the real cause is surfaced to the user');
  });

  test('pinned channel with a PROCESS error also stays in-channel (no relax spill)', async () => {
    // process errors are exactly what relaxes strict for non-pinned requests.
    const codex = mkAdapter('codex', async () => { const e = new Error('spawn ENOENT: process crashed'); e.errorType = 'process'; throw e; });
    const trae = mkAdapter('trae', async () => ({ success: true, content: 'TRAE', provider: 'trae', adapter: 'trae', attempts: [] }));
    const relay = mkAdapter('relay_api', async () => ({ success: true, content: 'RELAY', provider: 'relay_api', adapter: 'relay_api', attempts: [] }));
    gateway._adapters = [codex, trae, relay];

    const result = await gateway.generate('hi', {
      preferredAdapter: 'codex', strictPreferred: true, userPinnedAdapter: true, onChunk: () => {},
    });

    assert.equal(result.success, false);
    assert.equal(codex._calls.n, 1);
    assert.equal(trae._calls.n, 0, 'trae must stay untouched under process-error relax pressure');
    assert.equal(relay._calls.n, 0, 'no other adapter is tried for a pinned channel');
  });

  test('pinning via explicit options (preferredAdapter + strictPreferred) also suppresses spill', async () => {
    // No userPinnedAdapter flag: the gateway derives the pin from an explicit
    // concrete preferredAdapter + strictPreferred === true.
    const claude = mkAdapter('claude', async () => { const e = new Error('connection timeout'); e.errorType = 'timeout'; throw e; });
    const trae = mkAdapter('trae', async () => ({ success: true, content: 'TRAE', provider: 'trae', adapter: 'trae', attempts: [] }));
    gateway._adapters = [claude, trae];

    const result = await gateway.generate('hi', {
      preferredAdapter: 'claude', strictPreferred: true, onChunk: () => {},
    });

    assert.equal(result.success, false);
    assert.equal(claude._calls.n, 1);
    assert.equal(trae._calls.n, 0, 'explicit pin via options must not spill to trae');
  });
});

describe('aiGateway — env-default strict KEEPS its auto-relax cascade (hard constraint)', () => {
  beforeEach(() => {
    _saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    for (const k of ENV_KEYS) delete process.env[k];
    isolateFromAmbientEnv();
    // [T-059] 钉死临时 .env:租约到期写回只许碰它(用户真实 .env 一字节不动)。
    process.env.KHY_ENV_FILE = TMP_ENV_FILE;
    process.env.KHY_ENV_SYNC_ROOT = 'false';
    // [T-059 批43] 数据家每轮重新钉死:getDataDir 链只许落临时数据家。
    process.env.KHY_DATA_HOME = TMP_DATA_DIR;
    process.env.KHY_PROJECT_DATA_HOME = path.join(TMP_DATA_DIR, 'project');
    process.env.GATEWAY_STRICT_AUTO_RELAX_ON_PROCESS = 'true';
    gateway._initialized = true;
    gateway._initPromise = null;
    gateway._adapters = [];
    if (gateway._adapterFailures) { for (const k of Object.keys(gateway._adapterFailures)) delete gateway._adapterFailures[k]; }
  });
  afterEach(() => {
    restoreAmbientEnv();
    for (const k of ENV_KEYS) {
      if (_saved[k] === undefined) delete process.env[k];
      else process.env[k] = _saved[k];
    }
  });

  test('env-default strict (NOT user-pinned) still relaxes on process failure and cascades', async () => {
    process.env.GATEWAY_PREFERRED_ADAPTER = 'codex';
    process.env.GATEWAY_PREFERRED_STRICT = 'true';
    const codex = mkAdapter('codex', async () => { const e = new Error('spawn ENOENT: process crashed'); e.errorType = 'process'; throw e; });
    const trae = mkAdapter('trae', async () => ({ success: true, content: 'TRAE FALLBACK', provider: 'trae', adapter: 'trae', attempts: [] }));
    gateway._adapters = [codex, trae];

    // No userPinnedAdapter, no explicit options.strictPreferred → env-default strict.
    const result = await gateway.generate('hi', { onChunk: () => {} });

    assert.equal(result.success, true, 'env-default strict must still fall back (resilience preserved)');
    assert.equal(codex._calls.n, 1, 'preferred is tried first');
    assert.equal(trae._calls.n, 1, 'cascade to the fallback still happens for env-default strict');
    assert.match(String(result.content || ''), /TRAE FALLBACK/);
  });
});

describe('aiGateway — GPT/OpenAI model hints prefer protocol-matched adapters', () => {
  beforeEach(() => {
    _saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    for (const k of ENV_KEYS) delete process.env[k];
    isolateFromAmbientEnv();
    // [T-059] 钉死临时 .env:租约到期写回只许碰它(用户真实 .env 一字节不动)。
    process.env.KHY_ENV_FILE = TMP_ENV_FILE;
    process.env.KHY_ENV_SYNC_ROOT = 'false';
    // [T-059 批43] 数据家每轮重新钉死:getDataDir 链只许落临时数据家。
    process.env.KHY_DATA_HOME = TMP_DATA_DIR;
    process.env.KHY_PROJECT_DATA_HOME = path.join(TMP_DATA_DIR, 'project');
    gateway._initialized = true;
    gateway._initPromise = null;
    gateway._adapters = [];
    gateway._failoverOrderCache = null;
    gateway._cooldownSelfHealMeta = {};
    gateway._cooldownSelfHealInFlight = new Map();
    if (gateway._adapterFailures) { for (const k of Object.keys(gateway._adapterFailures)) delete gateway._adapterFailures[k]; }
    if (gateway._adapterLastError) { for (const k of Object.keys(gateway._adapterLastError)) delete gateway._adapterLastError[k]; }
  });
  afterEach(() => {
    restoreAmbientEnv();
    for (const k of ENV_KEYS) {
      if (_saved[k] === undefined) delete process.env[k];
      else process.env[k] = _saved[k];
    }
  });

  test('plain gpt-4o tries api before claude when no adapter is pinned', async () => {
    const claude = mkAdapter('claude', async () => ({ success: true, content: 'CLAUDE', provider: 'claude', adapter: 'claude', attempts: [] }));
    const api = mkAdapter('api', async () => ({ success: true, content: 'API', provider: 'api', adapter: 'api', attempts: [] }));
    gateway._adapters = [claude, api];

    const result = await gateway.generate('gpt api routing check', {
      model: 'gpt-4o',
      onChunk: () => {},
      _toolCapProbe: true,
    });

    assert.equal(result.success, true);
    assert.equal(api._calls.n, 1, 'OpenAI-compatible api should be the first attempted adapter');
    assert.equal(claude._calls.n, 0, 'Claude should not be attempted before a matching OpenAI path succeeds');
    assert.match(String(result.content || ''), /API/);
  });

  test('when api is unavailable, gpt-4o falls through to relay_api before claude', async () => {
    const claude = mkAdapter('claude', async () => ({ success: true, content: 'CLAUDE', provider: 'claude', adapter: 'claude', attempts: [] }));
    const api = mkAdapter('api', async () => ({ success: true, content: 'API', provider: 'api', adapter: 'api', attempts: [] }), { available: false });
    const relayApi = mkAdapter('relay_api', async () => ({ success: true, content: 'RELAY', provider: 'relay_api', adapter: 'relay_api', attempts: [] }));
    gateway._adapters = [claude, api, relayApi];

    const result = await gateway.generate('gpt relay fallback check', {
      model: 'gpt-4o',
      onChunk: () => {},
      _toolCapProbe: true,
    });

    assert.equal(result.success, true);
    assert.equal(api._calls.n, 0, 'Unavailable api should be skipped without a generate call');
    assert.equal(relayApi._calls.n, 1, 'relay_api should be attempted before a mismatched Claude fallback');
    assert.equal(claude._calls.n, 0, 'Claude should stay behind OpenAI-compatible fallbacks');
    assert.match(String(result.content || ''), /RELAY/);
  });
});
