'use strict';

/**
 * delegationDeclaration.test.js — 委派审批只拦「通道自述要委派」的那次请求。
 *
 * 人的规矩（2026-12-14）：「模型通道不说明需要委派时就不要委派，只作为 api 渠道使用」。
 * claude 一家两条腿：`::direct` 走 Messages HTTP（纯 api 渠道），`::bridge` 才 spawn
 * 本地 claude CLI。按 key 一刀切会把纯 HTTP 请求也押去审批——用户看到的是
 * 「我只是用 API，为什么弹委派」。
 */

const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

// 拒绝路径会落观察样本（ruleguard/delegation-gate.jsonl）：测试改落临时文件，
// 不往真数据根里掺桩样本。
process.env.KHY_DELEGATION_GATE_OBSERVE_FILE = path.join(
  os.tmpdir(),
  `delegation-observe-${process.pid}.jsonl`
);

const gate = require('../../../src/services/gateway/delegationGate.js');
const claudeAdapter = require('../../../src/services/gateway/adapters/claudeAdapter.js');
const {
  AIGatewayRoutingMethods,
  setAiGatewayRoutingMethodsDeps,
} = require('../../../src/services/gateway/aiGatewayRoutingMethods.js');

// 这三个注入项平时由 aiGateway.js 在宿主加载时塞进来；直调路由方法只要 identity 桩，
// 提示词注水与本测试无关。
setAiGatewayRoutingMethodsDeps({
  _injectKhyProtocolSystem: (system) => system,
  _injectKhyExpectedLanguageSystem: (system) => system,
  _injectKhyProtocolPrompt: (prompt) => prompt,
});

const CLAUDE = { key: 'claude' };

test('resolveDelegationRequirement：自述 false 才免闸，其余一律 fail-closed', () => {
  assert.equal(
    gate.resolveDelegationRequirement({ ...CLAUDE, adapter: {} }).gated,
    true,
    '没自述 → 过闸'
  );
  assert.equal(
    gate.resolveDelegationRequirement({ ...CLAUDE, adapter: { declaresDelegation: () => true } })
      .reason,
    'declared-delegation'
  );
  assert.deepEqual(
    gate.resolveDelegationRequirement({ ...CLAUDE, adapter: { declaresDelegation: () => false } }),
    { gated: false, declared: true, reason: 'declared-api' },
    '自述 api → 不过闸'
  );
  assert.equal(
    gate.resolveDelegationRequirement({
      ...CLAUDE,
      adapter: {
        declaresDelegation: () => {
          throw new Error('boom');
        },
      },
    }).gated,
    true,
    '自述抛错 → 过闸'
  );
  assert.equal(
    gate.resolveDelegationRequirement({ ...CLAUDE, adapter: { declaresDelegation: () => 'yes' } })
      .gated,
    true,
    '非布尔自述 → 过闸'
  );
  assert.equal(
    gate.resolveDelegationRequirement({ key: 'api', adapter: { declaresDelegation: () => true } })
      .gated,
    false,
    '表外通道永不过闸'
  );
});

test('claude 自述跟连接模式走：::direct 是 api，::bridge 是委派', () => {
  assert.equal(claudeAdapter.declaresDelegation('claude-sonnet-5-5::direct', {}), false);
  assert.equal(claudeAdapter.declaresDelegation('claude-sonnet-5-5::bridge', {}), true);
  assert.equal(claudeAdapter.declaresDelegation('claude-sonnet-5-5', { directMode: true }), false);
  assert.equal(claudeAdapter.declaresDelegation('claude-sonnet-5-5', { directMode: false }), true);
});

test('codex 自述跟模式走：direct 是 Responses API，cli 是本地 CLI', () => {
  // CODEX_MODE 在模块加载时定格，只能在子进程按不同 env 各读一次。
  const codexPath = path.resolve(
    __dirname,
    '../../../src/services/gateway/adapters/codexAdapter.js'
  );
  const ask = (mode) =>
    execFileSync(
      process.execPath,
      ['-e', `process.stdout.write(String(require(${JSON.stringify(codexPath)}).declaresDelegation()))`],
      {
        env: { ...process.env, ...(mode ? { GATEWAY_CODEX_MODE: mode } : {}) },
        encoding: 'utf8',
      }
    );
  assert.equal(ask('direct'), 'false', 'direct 模式只走 HTTP，不该委派');
  assert.equal(ask('cli'), 'true', 'cli 模式 spawn 本地 codex，要委派');
  assert.equal(ask(''), 'true', '默认 cli → 要委派');
});

test('委派表里的每个通道适配器都自述是否委派（没有靠 key 猜的）', () => {
  const adapterByKey = {
    claude: 'claudeAdapter',
    codex: 'codexAdapter',
    opencode: 'opencodeAdapter',
    openclaw: 'openclawAdapter',
    acp: 'acpAgentAdapter',
    commandcode: 'commandCodeAdapter',
    cli: 'cliToolAdapter',
  };
  assert.deepEqual(
    Object.keys(adapterByKey).sort(),
    [...gate.EXTERNAL_DELEGATION_ADAPTER_KEYS].sort(),
    '映射表须覆盖委派表全部 key'
  );
  for (const [key, file] of Object.entries(adapterByKey)) {
    const mod = require(`../../../src/services/gateway/adapters/${file}.js`);
    assert.equal(typeof mod.declaresDelegation, 'function', `${key}(${file}) 必须自述`);
  }
});

// 直调网关唯一的内容生成执行点：不构造网关实例，只给它需要的两个方法。
const ctx = { _shouldSerializeAdapter: () => false, _delegationApprovals: new Set() };

function entryWith(declaresDelegation) {
  return {
    key: 'claude',
    adapter: {
      getStatus: () => ({ name: 'Claude Code', enabled: true, available: true }),
      generate: async () => ({ success: true, content: 'ok', adapter: 'claude' }),
      ...(declaresDelegation ? { declaresDelegation } : {}),
    },
  };
}

test('自述 api 的 ::direct 请求不问审批，直接生成', async () => {
  let asked = 0;
  const res = await AIGatewayRoutingMethods._generateWithAdapterIsolation.call(
    ctx,
    entryWith(claudeAdapter.declaresDelegation),
    'hi',
    {
      model: 'claude-sonnet-5-5::direct',
      onControlRequest: async () => {
        asked += 1;
        return true;
      },
    }
  );
  assert.equal(res.success, true, '纯 api 请求应当直接生成');
  assert.equal(asked, 0, '::direct 不得弹委派审批');
});

test('::bridge 仍过闸：拒绝即返回委派拒绝信封', async () => {
  let asked = 0;
  const res = await AIGatewayRoutingMethods._generateWithAdapterIsolation.call(
    ctx,
    entryWith(claudeAdapter.declaresDelegation),
    'hi',
    {
      model: 'claude-sonnet-5-5::bridge',
      onControlRequest: async () => {
        asked += 1;
        return false;
      },
    }
  );
  assert.equal(asked, 1, '::bridge 必须问一次');
  assert.equal(res.success, false);
  assert.equal(res.errorType, 'delegation_denied');
});
