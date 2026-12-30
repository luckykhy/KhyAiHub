'use strict';

/**
 * pinnedSkipRequestPath.test.js — 展示路径与请求路径的钉选真相必须对齐(T-002/T-003)。
 *
 * 背景(台账 2026-11-22):
 *   T-002:getActiveAdapter() 在钉选通道不可用时静默落 Tier2/3 并打 pinnedSkipped,
 *         页脚据此渲染「⟲ X 通道不可用，已自动回退」;但请求路径 generate() 仍把
 *         钉选通道排 orderedAdapters 第一位先试 —— 页脚宣称的回退并未在请求侧发生。
 *         修法:pinnedSkipped 带上请求路径实判 requestTriesFirst,页脚按实情渲染
 *         (同步回退=黄 vs 仍先试死通道=红),两种语义着色区分。
 *   T-003:env 钉选租约(KHY_ENV_PIN_LEASE:连续 N 次不可用自动解钉写回 .env)被
 *         `preferredAdapterFromOptions` 判据挡死 —— aiChatCore 每请求把 env 钉选
 *         快照进 options.preferredAdapter,租约对 TUI 用户恒为死代码,坏钉选永不自愈。
 *         修法:aiChatCore 标注 options._pinSource='env';租约判据收窄为
 *         「调用方显式指定」(_pinSource!=='env');userPinnedAdapter 语义不变。
 *
 * 本文件是两条修复的回归锁:租约写回 .env(env 快照 vs 调用方显式 vs 用户钉选)、
 * 以及 getActiveAdapter 实判矩阵 + 页脚双语义渲染。
 */

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// [T-059 批43] 数据家钉选必须先于下面 aiGateway 的 require：本套件在网关单例上
// 驱动真实 generate()（不桩 routeLatencyStore / eventLog），账本经 getDataDir()
// 落 getDataHome()；且 aiGateway 加载链上的模块级单例（taskStore 一类）在
// require 时就会解析数据家。钉在 require 之前，单文件裸跑（无 --require 预置）
// 时写入全部落临时目录（本机便携部署下真实落点 = 仓内 works/data/khy）。
// 手法同 t057EnvPinWriteGuard.test.js:39-43。不进 ENV_KEYS：本文件没有任何
// 用例删改数据家两键（.env 侧是逐用例自建临时文件），顶层钉选全程有效。
const TMP_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pinlease-data-'));
process.env.KHY_DATA_HOME = TMP_DATA_DIR;
process.env.KHY_PROJECT_DATA_HOME = path.join(TMP_DATA_DIR, 'project');

const gateway = require('../../src/services/gateway/aiGateway');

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
  'KHY_ENV_PIN_LEASE', 'KHY_ENV_PIN_UNAVAILABLE_RELAX',
  'GATEWAY_POOL_MAX_RETRIES', 'GATEWAY_MAX_RETRY_DELAY_BUDGET_MS',
  'GATEWAY_COOLDOWN_SELF_HEAL_ENABLED',
  'KHY_ENV_FILE', 'KHY_ENV_SYNC_ROOT',
];
let _saved;

function saveEnv() {
  _saved = {};
  for (const k of ENV_KEYS) _saved[k] = process.env[k];
}
function restoreEnv() {
  for (const k of ENV_KEYS) {
    if (_saved[k] === undefined) delete process.env[k];
    else process.env[k] = _saved[k];
  }
}

function resetGateway() {
  gateway._initialized = true;
  gateway._initPromise = null;
  gateway._adapters = [];
  gateway._failoverOrderCache = null;
  gateway._cooldownSelfHealMeta = {};
  gateway._cooldownSelfHealInFlight = new Map();
  if (gateway._cooldownSelfHealMidpointTimers) {
    for (const t of gateway._cooldownSelfHealMidpointTimers.values?.() || []) {
      try { clearTimeout(t); } catch { /* noop */ }
    }
    gateway._cooldownSelfHealMidpointTimers = new Map();
  }
  if (gateway._cooldownSelfHealTimer) {
    try { clearInterval(gateway._cooldownSelfHealTimer); } catch { /* noop */ }
    gateway._cooldownSelfHealTimer = null;
  }
  if (gateway._adapterFailures) {
    for (const k of Object.keys(gateway._adapterFailures)) delete gateway._adapterFailures[k];
  }
  if (gateway._adapterLastError) {
    for (const k of Object.keys(gateway._adapterLastError)) delete gateway._adapterLastError[k];
  }
  // 租约状态必须逐用例清空,否则上一个用例的计数会替本用例「提前到期」。
  gateway._envPinLeaseState = { key: '', count: 0, at: 0 };
}

// ── T-003:env 钉选租约 ────────────────────────────────────────────────────────

test('T-003: env 钉选不可用 + 租约默认 → 连续 2 次 generate() 后 .env 被改写为 auto', async () => {
  saveEnv();
  try {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pinlease-env-'));
    const envFile = path.join(tmp, '.env');
    fs.writeFileSync(
      envFile,
      'GATEWAY_PREFERRED_ADAPTER=deadad\nGATEWAY_PREFERRED_STRICT=true\n'
    );
    process.env.KHY_ENV_FILE = envFile;
    process.env.KHY_ENV_SYNC_ROOT = 'false'; // 绝不镜像写进仓库 .env
    process.env.GATEWAY_PREFERRED_ADAPTER = 'deadad';
    process.env.GATEWAY_PREFERRED_STRICT = 'true';
    process.env.GATEWAY_POOL_MAX_RETRIES = '1';
    process.env.GATEWAY_MAX_RETRY_DELAY_BUDGET_MS = '0';
    process.env.GATEWAY_COOLDOWN_SELF_HEAL_ENABLED = 'false';
    delete process.env.KHY_ENV_PIN_LEASE; // 默认开

    resetGateway();
    const dead = mkAdapter('deadad', async () => ({ success: true }), { available: false });
    const live = mkAdapter('liveok', async () => ({ success: true, content: 'OK', provider: 'liveok', adapter: 'liveok', attempts: [] }));
    gateway._adapters = [dead, live];

    // 第一次:租约计数 1 —— 不写 .env。
    // 注意 prompt 必须逐轮不同:请求去重(requestDedup)对同 prompt 有 30s 桶窗口,
    // 第二次会直接返回第一次的缓存响应,级联根本不会重跑(租约也就不会计数)。
    await gateway.generate('lease-probe-1', { onChunk: () => {} });
    let text = fs.readFileSync(envFile, 'utf-8');
    assert.match(text, /GATEWAY_PREFERRED_ADAPTER=deadad/, '第 1 次不可用不得解钉');

    // 第二次:租约计数 2 → 写回 auto + strict=false
    const r2 = await gateway.generate('lease-probe-2', { onChunk: () => {} });
    assert.equal(r2.success, true, '放宽后应级联到可用通道');
    assert.equal(live._calls.n, 2, '活通道在两次请求里各被兜底调用一次');
    text = fs.readFileSync(envFile, 'utf-8');
    assert.match(text, /GATEWAY_PREFERRED_ADAPTER=auto/, '租约到期应写回 auto');
    assert.match(text, /GATEWAY_PREFERRED_STRICT=false/, '解钉同时放宽 strict');
  } finally {
    restoreEnv();
  }
});

test('T-003: 调用方显式传 preferredAdapter(无 _pinSource) → 不改写 .env', async () => {
  saveEnv();
  try {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pinlease-caller-'));
    const envFile = path.join(tmp, '.env');
    fs.writeFileSync(
      envFile,
      'GATEWAY_PREFERRED_ADAPTER=deadad\nGATEWAY_PREFERRED_STRICT=true\n'
    );
    process.env.KHY_ENV_FILE = envFile;
    process.env.KHY_ENV_SYNC_ROOT = 'false';
    process.env.GATEWAY_PREFERRED_ADAPTER = 'deadad';
    process.env.GATEWAY_PREFERRED_STRICT = 'true';
    process.env.GATEWAY_POOL_MAX_RETRIES = '1';
    process.env.GATEWAY_MAX_RETRY_DELAY_BUDGET_MS = '0';
    process.env.GATEWAY_COOLDOWN_SELF_HEAL_ENABLED = 'false';
    delete process.env.KHY_ENV_PIN_LEASE;

    resetGateway();
    const dead = mkAdapter('deadad', async () => ({ success: true }), { available: false });
    const live = mkAdapter('liveok', async () => ({ success: true, content: 'OK', provider: 'liveok', adapter: 'liveok', attempts: [] }));
    gateway._adapters = [dead, live];

    for (let i = 0; i < 3; i++) {
      await gateway.generate(`caller-pin-${i}`, {
        preferredAdapter: 'deadad', onChunk: () => {},
      });
    }
    const text = fs.readFileSync(envFile, 'utf-8');
    assert.match(text, /GATEWAY_PREFERRED_ADAPTER=deadad/, '调用方显式钉选不得被租约清掉');
  } finally {
    restoreEnv();
  }
});

test('T-003: aiChatCore 形状(options.preferredAdapter + _pinSource=env) → 租约照常写回', async () => {
  saveEnv();
  try {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pinlease-tui-'));
    const envFile = path.join(tmp, '.env');
    fs.writeFileSync(
      envFile,
      'GATEWAY_PREFERRED_ADAPTER=deadad\nGATEWAY_PREFERRED_STRICT=false\n'
    );
    process.env.KHY_ENV_FILE = envFile;
    process.env.KHY_ENV_SYNC_ROOT = 'false';
    process.env.GATEWAY_PREFERRED_ADAPTER = 'deadad';
    process.env.GATEWAY_PREFERRED_STRICT = 'false';
    process.env.GATEWAY_POOL_MAX_RETRIES = '1';
    process.env.GATEWAY_MAX_RETRY_DELAY_BUDGET_MS = '0';
    process.env.GATEWAY_COOLDOWN_SELF_HEAL_ENABLED = 'false';
    delete process.env.KHY_ENV_PIN_LEASE;

    resetGateway();
    const dead = mkAdapter('deadad', async () => ({ success: true }), { available: false });
    const live = mkAdapter('liveok', async () => ({ success: true, content: 'OK', provider: 'liveok', adapter: 'liveok', attempts: [] }));
    gateway._adapters = [dead, live];

    // aiChatCore 每请求快照 env 钉选进 options(带 _pinSource='env')—— 这正是旧判据
    // 把租约挡死的形状;修复后它必须照常计数并写回。
    for (let i = 0; i < 2; i++) {
      await gateway.generate(`tui-pin-${i}`, {
        preferredAdapter: 'deadad', _pinSource: 'env', onChunk: () => {},
      });
    }
    const text = fs.readFileSync(envFile, 'utf-8');
    assert.match(text, /GATEWAY_PREFERRED_ADAPTER=auto/, '_pinSource=env 不得豁免租约');
  } finally {
    restoreEnv();
  }
});

test('T-003: 用户显式钉选(userPinnedAdapter)仍永不自动解钉', async () => {
  saveEnv();
  try {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pinlease-user-'));
    const envFile = path.join(tmp, '.env');
    fs.writeFileSync(
      envFile,
      'GATEWAY_PREFERRED_ADAPTER=deadad\nGATEWAY_PREFERRED_STRICT=true\n'
    );
    process.env.KHY_ENV_FILE = envFile;
    process.env.KHY_ENV_SYNC_ROOT = 'false';
    process.env.GATEWAY_PREFERRED_ADAPTER = 'deadad';
    process.env.GATEWAY_PREFERRED_STRICT = 'true';
    process.env.GATEWAY_POOL_MAX_RETRIES = '1';
    process.env.GATEWAY_MAX_RETRY_DELAY_BUDGET_MS = '0';
    process.env.GATEWAY_COOLDOWN_SELF_HEAL_ENABLED = 'false';
    delete process.env.KHY_ENV_PIN_LEASE;

    resetGateway();
    const dead = mkAdapter('deadad', async () => ({ success: true }), { available: false });
    const live = mkAdapter('liveok', async () => ({ success: true, content: 'OK', provider: 'liveok', adapter: 'liveok', attempts: [] }));
    gateway._adapters = [dead, live];

    for (let i = 0; i < 3; i++) {
      await gateway.generate(`user-pin-${i}`, {
        preferredAdapter: 'deadad', strictPreferred: true, userPinnedAdapter: true, onChunk: () => {},
      });
    }
    const text = fs.readFileSync(envFile, 'utf-8');
    assert.match(text, /GATEWAY_PREFERRED_ADAPTER=deadad/, 'userPinned 不得被租约清掉');
  } finally {
    restoreEnv();
  }
});

// ── T-002:请求路径实判 requestTriesFirst ─────────────────────────────────────

describeActiveAdapter();
function describeActiveAdapter() {}

test('T-002: pinnedSkipped.requestTriesFirst —— 入口不可用/未注册/冷却 → false(同步回退)', () => {
  saveEnv();
  try {
    process.env.GATEWAY_PREFERRED_ADAPTER = 'deadad';
    delete process.env.GATEWAY_PREFERRED_STRICT;
    resetGateway();

    // 情形 1:注册但 available:false → generate 会走「不可用，跳过」→ 同步回退
    gateway._adapters = [
      mkAdapter('deadad', async () => ({ success: true }), { available: false }),
      mkAdapter('liveok', async () => ({ success: true }), { available: true }),
    ];
    let st = gateway.getActiveAdapter();
    assert.equal(st.pinnedSkipped.active, true);
    assert.equal(st.pinnedSkipped.requestTriesFirst, false, 'available:false 时请求侧同步跳过');

    // 情形 2:入口未注册 → generate 预检 not registered → 请求侧不碰它
    resetGateway();
    gateway._adapters = [mkAdapter('liveok', async () => ({ success: true }))];
    st = gateway.getActiveAdapter();
    assert.equal(st.pinnedSkipped.active, true);
    assert.equal(st.pinnedSkipped.requestTriesFirst, false, '未注册时请求侧不会先试');

    // 情形 3:注册、enabled、available,但失败冷却在册 → generate 虚拟跳过 → 同步回退
    resetGateway();
    gateway._adapters = [
      mkAdapter('deadad', async () => ({ success: true }), { available: false, enabled: true }),
      mkAdapter('liveok', async () => ({ success: true })),
    ];
    gateway._adapterLastError.deadad = {
      at: Date.now(), errorType: 'auth', error: 'boom', cooldownMs: 30000,
    };
    st = gateway.getActiveAdapter();
    assert.equal(st.pinnedSkipped.active, true);
    assert.equal(st.pinnedSkipped.requestTriesFirst, false, '快速失败冷却在册时请求侧虚拟跳过');

    // 情形 4:disabled → 请求侧 adapter_disabled 跳过
    resetGateway();
    gateway._adapters = [
      mkAdapter('deadad', async () => ({ success: true }), { available: true, enabled: false }),
      mkAdapter('liveok', async () => ({ success: true })),
    ];
    st = gateway.getActiveAdapter();
    assert.equal(st.pinnedSkipped.active, true);
    assert.equal(st.pinnedSkipped.requestTriesFirst, false, 'disabled 时请求侧跳过');
  } finally {
    restoreEnv();
  }
});

test('T-002: pinnedSkipped.requestTriesFirst —— 陈旧 available:true → true(仍先试死通道)', () => {
  saveEnv();
  try {
    process.env.GATEWAY_PREFERRED_ADAPTER = 'deadad';
    delete process.env.GATEWAY_PREFERRED_STRICT;
    resetGateway();
    // 注册期探测说可用(entry.available=true),但活跃期 getStatus().available=false
    // —— 展示路据此跳过钉选通道;而 generate 级联准入看的是 entry.available,
    // 于是请求仍会把该通道排第一先试,失败后才级联。这正是页脚旧文案
    // 「已自动回退」说谎的形状。
    const stale = {
      key: 'deadad', enabled: true, available: true, priority: 1,
      adapter: {
        detect: () => true,
        getStatus: () => ({ name: 'deadad', available: false, detail: 'ok' }),
        generate: async () => ({ success: true }),
      },
    };
    gateway._adapters = [stale, mkAdapter('liveok', async () => ({ success: true }))];

    const st = gateway.getActiveAdapter();
    assert.equal(st.pinnedSkipped.active, true);
    assert.equal(st.pinnedSkipped.requestTriesFirst, true, '陈旧 available:true 时请求仍先试');
  } finally {
    restoreEnv();
  }
});

// ── T-002:页脚双语义渲染 ─────────────────────────────────────────────────────

test('T-002: 页脚按 requestTriesFirst 渲染两种语义(同步回退 vs 仍先试)', async () => {
  const React = require('react');
  const { Writable } = require('stream');
  const { EventEmitter } = require('events');
  const rt = require('../../../../../../terminal/src/cli/tui/inkRuntime');
  await rt.loadInk();
  const ink = rt.get();
  const FooterBar = require('../../../../../../terminal/src/cli/tui/ink-components/FooterBar');

  const fakeStdout = () => {
    let buffer = '';
    const stream = new Writable({
      write(chunk, _enc, cb) { buffer += chunk.toString(); cb(); },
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
      React.createElement(FooterBar, { model: 'claude-opus-4-8', contextPct: 5, contextLimit: 200000, ...props }),
      { stdout, stdin: fakeStdin(), exitOnCtrlC: false, patchConsole: false },
    );
    await new Promise((r) => setTimeout(r, 40));
    const frame = stdout.getBuffer();
    instance.unmount();
    return frame;
  };

  // 同步回退(黄):请求侧也会跳过死通道 —— 旧文案此时才为真。
  const syncFrame = await renderFooter({
    pinnedSkip: { active: true, adapter: 'deadad', strict: false, requestTriesFirst: false },
  });
  assert.match(syncFrame, /deadad 通道不可用，已自动回退/);
  assert.doesNotMatch(syncFrame, /请求仍会先试/);

  // 仍先试(红):请求侧仍会把死通道排第一 —— 不得宣称「已回退」。
  const tryFirstFrame = await renderFooter({
    pinnedSkip: { active: true, adapter: 'deadad', strict: true, requestTriesFirst: true },
  });
  assert.match(tryFirstFrame, /deadad 通道不可用，请求仍会先试该通道/);
  assert.doesNotMatch(tryFirstFrame, /已自动回退/);

  // 旧形状(无 requestTriesFirst,历史数据/读不到)按保守的「仍先试」渲染。
  const legacyFrame = await renderFooter({
    pinnedSkip: { active: true, adapter: 'deadad', strict: false },
  });
  assert.match(legacyFrame, /deadad 通道不可用，请求仍会先试该通道/);
});
