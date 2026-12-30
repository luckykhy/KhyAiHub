'use strict';

/**
 * t057EnvPinWriteGuard.test.js — T-057 治本：picker 覆写 .env 前的可解析性校验。
 *
 * 病灶（2026-11-23 用户持续受损）：applyGatewayModelSelection 每次确认选择都经
 * persistGatewayPreference **无校验**覆写 .env 的 GATEWAY_PREFERRED_ADAPTER/MODEL
 * 两行——今日实测被覆写三次（stepfun→opencode-zen→trae+claude-3.5-sonnet），最后一次
 * 钉了「没安装的通道 + 不存在的模型」，请求路解析即败，用户毫无感知（T-054 只加了
 * 覆写告知，治标）。本套件锁死治本四态 + 会话可用性 + 门控回退：
 *   ① 通道未注册 → 拒绝覆写（.env 两行逐字节不变），会话内选择仍生效（lastVerified
 *      有记录），播报说人话（未写入 .env + 原因 + 本次会话仍可用 + 真 auto 的办法）；
 *   ② 模型不在池登记清单 → 拒绝覆写（同上会话可用性保证）；
 *   ③ 裸模型无登记依据（动态清单通道）→ 保守放行 + 播「未校验」；
 *   ④ 门控 KHY_ENV_PIN_WRITE_GUARD 显式关 → 逐字节回退今日无校验覆写（persist 真跑）。
 * 另锁：合法三段式照常覆写（对照组，证明闸不是恒拒）、auto 哨兵放行、纯函数文案金帧。
 *
 * 隔离纪律（硬要求）：KHY_DATA_HOME / KHY_ENV_FILE / KHY_LAST_VERIFIED_MODEL_FILE
 * 全部指向临时目录——**绝不许动用户真实 .env 与 api_keys.json**。apiKeyPool 用
 * require.cache 可编程假池（照 repo 既有手法）；aiGateway 单例同法注入假适配器表。
 * 覆写器用**真实** host persistGatewayPreference（写临时 .env），证明被闸住的是
 * 真实写手而不是测试替身。
 *
 * node:test 方言（jest.config.js 自动跳过；`node --test tests/gateway/` 跑）。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const BE = path.resolve(__dirname, '..', '..');
const SRC = (rel) => path.join(BE, 'src', rel);
const LEAF = SRC('cli/handlers/gatewayModelChoices');
const HOST = SRC('cli/handlers/gateway');

// ── 环境隔离（在任何业务模块 require 之前钉死临时家）─────────────────────────
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 't057-'));
process.env.KHY_DATA_HOME = TMP;
process.env.KHY_ENV_FILE = path.join(TMP, '.env');
process.env.KHY_ENV_SYNC_ROOT = 'false';
process.env.KHY_LAST_VERIFIED_MODEL_FILE = path.join(TMP, 'last_verified_model.json');

// 临时 custom_providers.json：一个登记了模型清单的池 + 一个清单里没有目标模型的池。
fs.writeFileSync(
  path.join(TMP, 'custom_providers.json'),
  JSON.stringify(
    [
      {
        name: 'T057 Pool',
        poolKey: 't057-pool',
        endpoint: 'https://t057.example/v1',
        defaultModel: 't057-model-a',
        serviceType: 'openai',
        models: ['t057-model-a', 't057-model-b'],
      },
      {
        name: 'T057 Empty',
        poolKey: 't057-empty',
        endpoint: 'https://t057e.example/v1',
        defaultModel: '',
        serviceType: 'openai',
        models: [],
      },
    ],
    null,
    2
  )
);

const ENV_KEYS = [
  'KHY_ENV_PIN_WRITE_GUARD',
  'KHY_ENV_FILE',
  'KHY_ENV_SYNC_ROOT',
  'KHY_DATA_HOME',
  'KHY_LAST_VERIFIED_MODEL_FILE',
  'GATEWAY_PREFERRED_ADAPTER',
  'GATEWAY_PREFERRED_MODEL',
  'GATEWAY_PREFERRED_STRICT',
  'GATEWAY_ROUTING_MODE',
  'KHY_SELECTION_NOTICE_DUAL',
  'KHY_INK_TUI_ACTIVE',
  'KHY_ENV_PIN_VALIDATION',
];

// 必须 await fn() 后再还原——applyGatewayModelSelection 是异步的，同步 return
// 会让 finally 在请求在飞时删 env，被测代码读到的已是下一个用例的环境。
async function withEnv(overrides, fn) {
  const saved = {};
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, {
    KHY_DATA_HOME: TMP,
    KHY_ENV_FILE: path.join(TMP, '.env'),
    KHY_ENV_SYNC_ROOT: 'false',
    KHY_LAST_VERIFIED_MODEL_FILE: path.join(TMP, 'last_verified_model.json'),
  });
  for (const [k, v] of Object.entries(overrides || {})) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

// ── 模块桩基建（require.cache 注入，repo 既有手法）──────────────────────────
function stubModule(rel, exportsObj) {
  const abs = require.resolve(SRC(rel));
  require.cache[abs] = {
    id: abs,
    filename: abs,
    loaded: true,
    children: [],
    paths: [],
    exports: exportsObj,
  };
  return abs;
}

// 可编程假 apiKeyPool：只有 t057-pool / t057-empty 有 key；t057-nokeys 恒无 key。
const FAKE_POOL = {
  init() {},
  getProviders: () => ['t057-pool', 't057-empty'],
  hasAvailableKeys: (name) => name === 't057-pool' || name === 't057-empty',
  listAvailableKeys: (name) =>
    name === 't057-pool' || name === 't057-empty'
      ? [{ keyId: `${name}-1`, key: 'k', endpoint: 'e', label: name }]
      : [],
  pick: () => null,
  pickById: () => null,
};
stubModule('services/apiKeyPool', FAKE_POOL);

// 假网关联接册：api（注册+启用+可用）、trae（注册+启用+**不可用**=没装/没登录）、
// t057-codex（注册+启用+可用，无静态模型目录 → 裸模型走 unknown）。
const FAKE_GATEWAY = {
  getAdapters: () => [
    {
      key: 'api',
      adapter: { getStatus: () => ({ name: 'API 云端服务', type: 'api', available: true }) },
      priority: 5,
      enabled: true,
    },
    {
      key: 'trae',
      adapter: { getStatus: () => ({ name: 'Trae', type: 'trae', available: false }) },
      priority: 2,
      enabled: true,
    },
    {
      key: 't057-codex',
      adapter: { getStatus: () => ({ name: 'Codex CLI', type: 'codex', available: true }) },
      priority: 4,
      enabled: true,
    },
  ],
  getStatus: () => [],
  syncModelSwitch() {},
  async refreshAdapters() {},
};
stubModule('services/gateway/aiGateway', FAKE_GATEWAY);

// DI：真实覆写器（host 的同名导出，写 KHY_ENV_FILE 临时 .env）+ 最小周边。
const leaf = require(LEAF);
const host = require(HOST);
const persistCalls = [];
leaf.setGatewayModelChoicesDeps({
  persistGatewayPreference: (selected) => {
    persistCalls.push(selected);
    return host.persistGatewayPreference(selected);
  },
  getTokenInfoForSelection: () => ({ source: 'test', detail: 'test' }),
  withTimeout: (p) => p,
  askLine: async () => '',
  recoverGatewayPromptInput() {},
  promptWithReplGuard: async () => ({}),
});

const ENV_BEFORE = [
  '# t057 fixture',
  'GATEWAY_PREFERRED_ADAPTER=api',
  'GATEWAY_PREFERRED_STRICT=false',
  'GATEWAY_PREFERRED_MODEL=api:t057-pool:t057-model-a',
  '',
].join('\n');

function resetEnvFile() {
  fs.writeFileSync(process.env.KHY_ENV_FILE, ENV_BEFORE, 'utf8');
  try {
    fs.unlinkSync(process.env.KHY_LAST_VERIFIED_MODEL_FILE);
  } catch {
    /* 不存在 */
  }
}

function readLastVerified() {
  try {
    return JSON.parse(fs.readFileSync(process.env.KHY_LAST_VERIFIED_MODEL_FILE, 'utf8'));
  } catch {
    return null;
  }
}

// 驱动一次真实 applyGatewayModelSelection（覆写闸的唯一入口）。
async function applySelection(selected) {
  const notices = [];
  persistCalls.length = 0;
  const res = await leaf.applyGatewayModelSelection(selected, {
    onNotice: (m) => notices.push(String(m)),
  });
  return { notices, persistCalls: persistCalls.slice(), tokenInfo: res.tokenInfo };
}

// ══════════════════════════════════════════════════════════════════════════
// ① 通道未注册 → 拒绝覆写 + 会话仍生效 + 播报说人话
// ══════════════════════════════════════════════════════════════════════════

test('通道未注册 → 拒绝覆写：.env 两行逐字节不变、lastVerified 有记录、播报含原因', async () => {
  await withEnv({}, async () => {
    resetEnvFile();
    const before = fs.readFileSync(process.env.KHY_ENV_FILE, 'utf8');
    const { notices, persistCalls: calls } = await applySelection({
      adapter: 't057-ghost',
      model: 'ghost-model',
    });
    const after = fs.readFileSync(process.env.KHY_ENV_FILE, 'utf8');
    assert.strictEqual(after, before, '拒绝覆写后 .env 必须逐字节不变');
    assert.strictEqual(calls.length, 0, '未注册通道不得触达真实覆写器');
    // 会话内选择仍生效：lastVerifiedModelStore 内存/文件记录照写。
    const rec = readLastVerified();
    assert.ok(rec, '拒绝覆写不应顺子拒绝会话内生效');
    assert.strictEqual(rec.adapter, 't057-ghost');
    assert.strictEqual(rec.model, 'ghost-model');
    // 播报说人话：未写入 .env + 通道未注册 + 本次会话仍可用 + 真 auto 的办法。
    const text = notices.join('\n');
    assert.match(text, /未写入 \.env/, `实际: ${text}`);
    assert.match(text, /通道 t057-ghost 未在网关注册/, `实际: ${text}`);
    assert.match(text, /本次会话仍可用/, `实际: ${text}`);
    assert.match(text, /清空 GATEWAY_PREFERRED_ADAPTER \/ GATEWAY_PREFERRED_MODEL 两行/, `实际: ${text}`);
    assert.ok(!/已将默认通道/.test(text), '拒绝覆写不得再播「已写入」告知');
  });
});

test('通道已注册但不可用（没装/没登录）→ 同样拒绝覆写', async () => {
  await withEnv({}, async () => {
    resetEnvFile();
    const before = fs.readFileSync(process.env.KHY_ENV_FILE, 'utf8');
    const { notices, persistCalls: calls } = await applySelection({
      adapter: 'trae',
      model: 'claude-3.5-sonnet',
    });
    assert.strictEqual(fs.readFileSync(process.env.KHY_ENV_FILE, 'utf8'), before);
    assert.strictEqual(calls.length, 0);
    const rec = readLastVerified();
    assert.strictEqual(rec.adapter, 'trae');
    const text = notices.join('\n');
    assert.match(text, /未写入 \.env/, `实际: ${text}`);
    assert.match(text, /通道 trae 当前不可用/, `实际: ${text}`);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ② 模型不在池登记清单 / 池无可用 key → 拒绝覆写
// ══════════════════════════════════════════════════════════════════════════

test('三段式模型不在池登记清单 → 拒绝覆写并点名池', async () => {
  await withEnv({}, async () => {
    resetEnvFile();
    const before = fs.readFileSync(process.env.KHY_ENV_FILE, 'utf8');
    const { notices, persistCalls: calls } = await applySelection({
      adapter: 'api',
      model: 'api:t057-pool:t057-not-registered',
    });
    assert.strictEqual(fs.readFileSync(process.env.KHY_ENV_FILE, 'utf8'), before);
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(readLastVerified().model, 'api:t057-pool:t057-not-registered');
    const text = notices.join('\n');
    assert.match(text, /模型 t057-not-registered 不在密钥池 t057-pool 的登记清单/, `实际: ${text}`);
  });
});

test('三段式池无可用 key → 拒绝覆写（无 key 的池不配被钉）', async () => {
  await withEnv({}, async () => {
    resetEnvFile();
    const before = fs.readFileSync(process.env.KHY_ENV_FILE, 'utf8');
    const { notices, persistCalls: calls } = await applySelection({
      adapter: 'api',
      model: 'api:t057-nokeys:any-model',
    });
    assert.strictEqual(fs.readFileSync(process.env.KHY_ENV_FILE, 'utf8'), before);
    assert.strictEqual(calls.length, 0);
    const text = notices.join('\n');
    assert.match(text, /密钥池 t057-nokeys 无可用 key/, `实际: ${text}`);
  });
});

test('裸模型名路由表/池目录双未命中（unroutable）→ 拒绝覆写', async () => {
  await withEnv({}, async () => {
    resetEnvFile();
    const before = fs.readFileSync(process.env.KHY_ENV_FILE, 'utf8');
    const { notices, persistCalls: calls } = await applySelection({
      adapter: 'api',
      model: 'zzz-bogus-777',
    });
    assert.strictEqual(fs.readFileSync(process.env.KHY_ENV_FILE, 'utf8'), before);
    assert.strictEqual(calls.length, 0);
    const text = notices.join('\n');
    assert.match(text, /模型 zzz-bogus-777 不在 api 的已登记清单/, `实际: ${text}`);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ③ 裸模型无依据（动态清单通道）→ 保守放行 + 播「未校验」
// ══════════════════════════════════════════════════════════════════════════

test('裸模型无登记依据 → 保守放行（覆写照常）+ 播「未校验」', async () => {
  await withEnv({}, async () => {
    resetEnvFile();
    const { notices, persistCalls: calls } = await applySelection({
      adapter: 't057-codex',
      model: 'some-dynamic-model',
    });
    assert.strictEqual(calls.length, 1, '无依据不得拦覆写（不可证伪的怀疑不拦）');
    const after = fs.readFileSync(process.env.KHY_ENV_FILE, 'utf8');
    assert.match(after, /GATEWAY_PREFERRED_ADAPTER=t057-codex/);
    assert.match(after, /GATEWAY_PREFERRED_MODEL=some-dynamic-model/);
    const text = notices.join('\n');
    assert.match(text, /未校验/, `实际: ${text}`);
    assert.ok(!/未写入 \.env/.test(text), '放行路径不得播拒绝文案');
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 对照组：合法三段式 → 照常覆写（证明闸不是恒拒）
// ══════════════════════════════════════════════════════════════════════════

test('合法三段式（池有 key + 模型在登记清单）→ 照常覆写并播既有告知', async () => {
  await withEnv({}, async () => {
    resetEnvFile();
    const { notices, persistCalls: calls } = await applySelection({
      adapter: 'api',
      model: 'api:t057-pool:t057-model-b',
    });
    assert.strictEqual(calls.length, 1, '合法选择必须照常覆写');
    const after = fs.readFileSync(process.env.KHY_ENV_FILE, 'utf8');
    assert.match(after, /GATEWAY_PREFERRED_MODEL=api:t057-pool:t057-model-b/);
    assert.match(after, /GATEWAY_PREFERRED_STRICT=false/, 'RUNTIME-006 合规值不得被改');
    const text = notices.join('\n');
    assert.match(text, /已将默认通道\/模型写入 \.env/, `实际: ${text}`);
    assert.ok(!/未校验/.test(text), '有登记依据不得播未校验');
    assert.strictEqual(readLastVerified().model, 'api:t057-pool:t057-model-b');
  });
});

test('auto 哨兵 → 放行（无可校验对象；auto 本身合规）', async () => {
  await withEnv({}, async () => {
    resetEnvFile();
    const { persistCalls: calls } = await applySelection({ adapter: 'auto', model: 'auto' });
    assert.strictEqual(calls.length, 1);
    const after = fs.readFileSync(process.env.KHY_ENV_FILE, 'utf8');
    assert.match(after, /GATEWAY_PREFERRED_ADAPTER=auto/);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ④ 门控关 → 逐字节回退今日无校验覆写
// ══════════════════════════════════════════════════════════════════════════

for (const off of ['0', 'false', 'off', 'no']) {
  test(`门控 KHY_ENV_PIN_WRITE_GUARD=${off} → 未注册通道也照常覆写（逐字节回退今日）`, async () => {
    await withEnv({ KHY_ENV_PIN_WRITE_GUARD: off }, async () => {
      resetEnvFile();
      const { notices, persistCalls: calls } = await applySelection({
        adapter: 't057-ghost',
        model: 'ghost-model',
      });
      assert.strictEqual(calls.length, 1, '门控关必须触达真实覆写器（今日行为）');
      const after = fs.readFileSync(process.env.KHY_ENV_FILE, 'utf8');
      assert.match(after, /GATEWAY_PREFERRED_ADAPTER=t057-ghost/);
      assert.match(after, /GATEWAY_PREFERRED_MODEL=ghost-model/);
      const text = notices.join('\n');
      assert.ok(!/未写入 \.env/.test(text), '回退路径不得播拒绝文案');
      assert.ok(!/未校验/.test(text), '回退路径不得播未校验文案');
    });
  });
}

test('门控缺省（undefined）→ 默认开：未注册通道被拒', async () => {
  await withEnv({}, async () => {
    resetEnvFile();
    const { persistCalls: calls } = await applySelection({
      adapter: 't057-ghost',
      model: 'ghost-model',
    });
    assert.strictEqual(calls.length, 0, '缺省必须默认开（不靠显式开才生效）');
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 纯函数金帧（文案形状 + 输入不足降级）
// ══════════════════════════════════════════════════════════════════════════

test('buildEnvPinRejectNotice：四要素齐备 + 输入不足为空', () => {
  const text = leaf.buildEnvPinRejectNotice({
    adapter: 'trae',
    model: 'claude-3.5-sonnet',
    reason: '通道 trae 当前不可用（未安装或未登录）',
    envPath: 'D:\\x\\.env',
  });
  assert.match(text, /未写入 \.env（D:\\x\\\.env）：trae · claude-3.5-sonnet —— 通道 trae 当前不可用/);
  assert.match(text, /本次会话仍可用/);
  assert.match(text, /如需真 auto，请清空 GATEWAY_PREFERRED_ADAPTER \/ GATEWAY_PREFERRED_MODEL 两行后重启/);
  assert.strictEqual(leaf.buildEnvPinRejectNotice(null), '');
  assert.strictEqual(leaf.buildEnvPinRejectNotice({ adapter: '', reason: 'x' }), '');
  assert.strictEqual(leaf.buildEnvPinRejectNotice({ adapter: 'api', reason: '' }), '');
});

test('buildEnvPinUnverifiedNotice：说清「未校验」+ 输入不足为空', () => {
  const text = leaf.buildEnvPinUnverifiedNotice({ adapter: 't057-codex', model: 'm1', envPath: '' });
  assert.match(text, /已写入 \.env：t057-codex · m1 —— 未校验/);
  assert.match(text, /重启后请以 gateway status 复核/);
  assert.strictEqual(leaf.buildEnvPinUnverifiedNotice({ adapter: '' }), '');
});

test('validateEnvPinWrite 纯判定矩阵（不驱动 apply，直测裁决）', () => {
  const gw = FAKE_GATEWAY;
  const v = (sel) => leaf.validateEnvPinWrite(sel, { gateway: gw });
  assert.strictEqual(v({ adapter: 'api', model: 'api:t057-pool:t057-model-a' }).decision, 'allow');
  assert.strictEqual(v({ adapter: 'api', model: 'api:t057-pool:t057-model-a' }).unverified, false);
  assert.strictEqual(v({ adapter: 'api', model: 'api:t057-pool:t057-model-b' }).decision, 'allow');
  assert.strictEqual(v({ adapter: 'api', model: 'api:t057-pool:nope' }).decision, 'reject');
  assert.strictEqual(v({ adapter: 'api', model: 'api:t057-nokeys:nope' }).decision, 'reject');
  assert.strictEqual(v({ adapter: 't057-ghost', model: 'm' }).decision, 'reject');
  assert.strictEqual(v({ adapter: 'trae', model: 'm' }).decision, 'reject');
  assert.strictEqual(v({ adapter: 'auto', model: 'auto' }).decision, 'allow');
  assert.strictEqual(v({}).decision, 'allow');
  // 无 key 但池已登记（t057-empty 有 key 但清单空）→ 清单空 = 任何模型都「不在登记清单」。
  assert.strictEqual(v({ adapter: 'api', model: 'api:t057-empty:whatever' }).decision, 'reject');
  // 无依据通道（getAdapters 抛）→ tableQueried=false → 保守放行 + 未校验。
  const brokenGw = {
    getAdapters() {
      throw new Error('boom');
    },
    getStatus() {
      throw new Error('boom');
    },
  };
  const bv = leaf.validateEnvPinWrite({ adapter: 'whatever', model: 'm' }, { gateway: brokenGw });
  assert.strictEqual(bv.decision, 'allow');
  assert.strictEqual(bv.unverified, true, '读不到注册表必须播未校验而不是静默放行');
});
