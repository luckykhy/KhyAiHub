'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const mi = require('../../../src/services/gateway/modelIdentity');
const catalog = require('../../../src/services/gateway/modelIdentityCatalog');

// ── 别名/路由解析 ──────────────────────────────────────────────────────────

test('parseRoute: 三段式 api:pool:model 抽出真实模型与 provider', () => {
  const p = mi.parseRoute('api:commandcode-free:stealth/crux-alpha:free', 'api');
  assert.strictEqual(p.provider, 'api:commandcode-free');
  assert.strictEqual(p.resolvedModel, 'stealth/crux-alpha:free');
  assert.strictEqual(p.poolKey, 'commandcode-free');
});

test('parseRoute: 剥掉选项 id 的适配器前缀 api/ 后再解', () => {
  const p = mi.parseRoute('api/api:commandcode-free:stealth/crux-alpha:free', 'api');
  assert.strictEqual(p.provider, 'api:commandcode-free');
  assert.strictEqual(p.resolvedModel, 'stealth/crux-alpha:free');
});

test('parseRoute: 裸模型名（含冒号尾缀）原样保留', () => {
  const p = mi.parseRoute('stealth/crux-alpha:free', 'api');
  assert.strictEqual(p.resolvedModel, 'stealth/crux-alpha:free');
});

test('parseRoute: claude 适配器 claude-opus-4::auto 不被冒号误拆', () => {
  const p = mi.parseRoute('claude-opus-4-8::auto', 'claude');
  assert.strictEqual(p.resolvedModel, 'claude-opus-4-8::auto');
});

// ── tier 归类 ──────────────────────────────────────────────────────────────

test('classifyTier: 强/中/弱/flash', () => {
  assert.strictEqual(mi.classifyTier('claude-opus-4-8'), 'strong');
  assert.strictEqual(mi.classifyTier('deepseek-v4.1-flash'), 'flash');
  assert.strictEqual(mi.classifyTier('stealth/crux-alpha:free'), 'flash');
  assert.strictEqual(mi.classifyTier('qwen3-7b'), 'weak');
  assert.strictEqual(mi.classifyTier('gpt-4.1'), 'medium');
  assert.strictEqual(mi.isLightTier('flash'), true);
  assert.strictEqual(mi.isLightTier('weak'), true);
  assert.strictEqual(mi.isLightTier('strong'), false);
});

// ── 身份构造与解析 ─────────────────────────────────────────────────────────

test('identityFromRoute: 构造完整 ModelIdentity', () => {
  const id = mi.identityFromRoute({
    route: 'api:commandcode-free:stealth/crux-alpha:free',
    adapterType: 'api',
    modelName: 'stealth/crux-alpha:free',
    contextWindow: 1048576,
    now: 1700000000000,
  });
  assert.deepStrictEqual(id, {
    alias: 'api:commandcode-free:stealth/crux-alpha:free',
    displayName: 'stealth/crux-alpha:free',
    resolvedModel: 'stealth/crux-alpha:free',
    provider: 'api:commandcode-free',
    tier: 'flash',
    contextWindow: 1048576,
    updatedAt: 1700000000000,
  });
});

test('resolveIdentity: 精确命中 / 选项 id / 裸模型名兜底 / 未知返回 null（绝不回退默认）', () => {
  const list = [
    mi.buildIdentity({
      alias: 'api:commandcode-free:stealth/crux-alpha:free',
      displayName: 'stealth/crux-alpha:free',
      resolvedModel: 'stealth/crux-alpha:free',
      provider: 'api:commandcode-free',
    }),
  ];
  assert.strictEqual(mi.resolveIdentity('api:commandcode-free:stealth/crux-alpha:free', list), list[0]);
  assert.strictEqual(mi.resolveIdentity('api/api:commandcode-free:stealth/crux-alpha:free', list), list[0]);
  assert.strictEqual(mi.resolveIdentity('stealth/crux-alpha:free', list), list[0]);
  assert.strictEqual(mi.resolveIdentity('missing/model', list), null);
  assert.strictEqual(mi.resolveIdentity('', list), null);
});

// ── 降级判定 ───────────────────────────────────────────────────────────────

test('detectDowngrade: tier 降低 → downgrade', () => {
  const selected = { resolvedModel: 'claude-opus-4-8', tier: 'strong' };
  const resolved = { resolvedModel: 'deepseek-v4.1-flash', tier: 'flash' };
  const v = mi.detectDowngrade(selected, resolved);
  assert.deepStrictEqual(v, {
    downgrade: true,
    tierDropped: true,
    mappingMismatch: false,
    from: 'claude-opus-4-8',
    to: 'deepseek-v4.1-flash',
  });
});

test('detectDowngrade: 同档但映射不一致 → downgrade（mappingMismatch）', () => {
  const v = mi.detectDowngrade(
    { resolvedModel: 'stealth/crux-alpha:free', tier: 'flash' },
    { resolvedModel: 'deepseek-v4.1-flash', tier: 'flash' },
    { expectedResolvedModel: 'stealth/crux-alpha:free' }
  );
  assert.strictEqual(v.downgrade, true);
  assert.strictEqual(v.tierDropped, false);
  assert.strictEqual(v.mappingMismatch, true);
});

test('detectDowngrade: 同档同映射 → 不降级', () => {
  const v = mi.detectDowngrade(
    { resolvedModel: 'stealth/crux-alpha:free', tier: 'flash' },
    { resolvedModel: 'stealth/crux-alpha:free', tier: 'flash' },
    { expectedResolvedModel: 'stealth/crux-alpha:free' }
  );
  assert.strictEqual(v.downgrade, false);
});

// ── 响应身份 / 故障转移 ────────────────────────────────────────────────────

test('responseIdentity: 别名→解析模型；同模型不标 failover', () => {
  const id = mi.responseIdentity({
    requestedModel: 'api/api:commandcode-free:stealth/crux-alpha:free',
    servedModel: 'stealth/crux-alpha:free',
    adapterType: 'api',
  });
  assert.strictEqual(id.alias, 'api/api:commandcode-free:stealth/crux-alpha:free');
  assert.strictEqual(id.resolvedModel, 'stealth/crux-alpha:free');
  assert.strictEqual(id.failoverFrom, '');
});

test('responseIdentity: 实际 serving 模型与请求不同 → failoverFrom 记录原别名', () => {
  const id = mi.responseIdentity({
    requestedModel: 'stealth/crux-alpha:free',
    servedModel: 'deepseek/deepseek-v4.1-flash',
    adapterType: 'api',
  });
  assert.strictEqual(id.resolvedModel, 'deepseek/deepseek-v4.1-flash');
  assert.strictEqual(id.failoverFrom, 'stealth/crux-alpha:free');
});

test('buildFailoverNotice: 模型变化返回「已从 X 切换到 Y」，同模型返回 null', () => {
  assert.strictEqual(
    mi.buildFailoverNotice({
      requestedModel: 'stealth/crux-alpha:free',
      servedModel: 'deepseek/deepseek-v4.1-flash',
      adapterType: 'api',
    }),
    '已从 stealth/crux-alpha:free 切换到 deepseek/deepseek-v4.1-flash'
  );
  assert.strictEqual(
    mi.buildFailoverNotice({
      requestedModel: 'api/api:commandcode-free:stealth/crux-alpha:free',
      servedModel: 'stealth/crux-alpha:free',
      adapterType: 'api',
    }),
    null
  );
  assert.strictEqual(mi.buildFailoverNotice({ requestedModel: 'a', servedModel: '' }), null);
});

test('responseIdentity: 流式预知路由目标（无 servedModel）按 routeModel 归一', () => {
  const id = mi.responseIdentity({
    requestedModel: 'gpt-4o',
    routeModel: 'openai:gpt-4o',
    adapterType: 'api',
  });
  assert.strictEqual(id.resolvedModel, 'gpt-4o');
  assert.strictEqual(id.failoverFrom, '');
});

// ── 统一展示文案 ───────────────────────────────────────────────────────────

test('describeIdentity: displayName (resolvedModel)，同名不重复括号', () => {
  assert.strictEqual(
    mi.describeIdentity({ displayName: 'Crux Alpha', resolvedModel: 'stealth/crux-alpha:free' }),
    'Crux Alpha (stealth/crux-alpha:free)'
  );
  assert.strictEqual(
    mi.describeIdentity({ displayName: 'stealth/crux-alpha:free', resolvedModel: 'stealth/crux-alpha:free' }),
    'stealth/crux-alpha:free'
  );
});

test('tierLabel 词表', () => {
  assert.strictEqual(mi.tierLabel('strong'), '强');
  assert.strictEqual(mi.tierLabel('medium'), '中');
  assert.strictEqual(mi.tierLabel('flash'), 'flash');
  assert.strictEqual(mi.tierLabel('weak'), '弱');
});

// ── 身份目录（/models 与 /models/:alias/resolve 的数据源）───────────────────

function fakeGateway() {
  return {
    listModels: async (adapter) => {
      if (adapter === 'api') {
        return [
          {
            id: 'api:commandcode-free:stealth/crux-alpha:free',
            name: 'Command Code (Free) / stealth/crux-alpha:free',
            upstreamProvider: 'Command Code (Free)',
            contextWindow: 1048576,
          },
          {
            id: 'pool:commandcode-free:__no_models__',
            name: '占位行',
            disabled: true,
          },
        ];
      }
      if (adapter === 'claude') {
        return [{ id: 'claude-opus-4-8', name: 'Claude Opus 4.8' }];
      }
      return [];
    },
  };
}

test('catalog.listIdentities: alias→resolvedModel 映射覆盖路由写法与选项写法', async () => {
  catalog.resetIdentityCatalogCache();
  const out = await catalog.listIdentities({ gateway: fakeGateway(), force: true });
  assert.strictEqual(
    out.mapping['api:commandcode-free:stealth/crux-alpha:free'],
    'stealth/crux-alpha:free'
  );
  assert.strictEqual(
    out.mapping['api/api:commandcode-free:stealth/crux-alpha:free'],
    'stealth/crux-alpha:free'
  );
  assert.strictEqual(out.mapping['claude/claude-opus-4-8'], 'claude-opus-4-8');
  assert.strictEqual(out.mapping['pool:commandcode-free:__no_models__'], undefined);
  const row = out.data.find((x) => x.alias === 'api:commandcode-free:stealth/crux-alpha:free');
  assert.strictEqual(row.resolvedModel, 'stealth/crux-alpha:free');
  assert.strictEqual(row.tier, 'flash');
  assert.strictEqual(row.contextWindow, 1048576);
});

test('catalog.resolveAlias: 命中返回实际路由；未知别名 available:false 不回退', async () => {
  catalog.resetIdentityCatalogCache();
  const gw = fakeGateway();
  const hit = await catalog.resolveAlias({
    gateway: gw,
    alias: 'api/api:commandcode-free:stealth/crux-alpha:free',
    force: true,
  });
  assert.strictEqual(hit.available, true);
  assert.strictEqual(hit.identity.resolvedModel, 'stealth/crux-alpha:free');
  assert.ok(hit.route, '应带当前路由目标');
  const miss = await catalog.resolveAlias({ gateway: gw, alias: 'nobody/nothing' });
  assert.strictEqual(miss.available, false);
  assert.strictEqual(miss.reason, 'alias_not_found');
  const empty = await catalog.resolveAlias({ gateway: gw, alias: '' });
  assert.strictEqual(empty.available, false);
});

test('extractAliasFromPath: 解码路径里的转义斜杠', () => {
  assert.strictEqual(
    catalog.extractAliasFromPath('/models/api%2Fstealth%2Fcrux-alpha%3Afree/resolve'),
    'api/stealth/crux-alpha:free'
  );
  assert.strictEqual(
    catalog.extractAliasFromPath('/models/stealth/crux-alpha:free/resolve'),
    'stealth/crux-alpha:free'
  );
  assert.strictEqual(catalog.extractAliasFromPath('/models'), '');
});

// ── 选择判据：auto 允许自动切换，非 auto 钉选模型不得换模型 ──────────────────

test('isAutoSelection: auto 哨兵形状（字符串/对象/大小写）', () => {
  assert.strictEqual(mi.isAutoSelection('auto'), true);
  assert.strictEqual(mi.isAutoSelection('AUTO'), true);
  assert.strictEqual(mi.isAutoSelection({ preferredAdapter: 'auto' }), true);
  assert.strictEqual(mi.isAutoSelection({ preferredAdapter: 'api', preferredModel: 'auto' }), true);
  assert.strictEqual(mi.isAutoSelection({ adapter: 'api', model: 'auto' }), true);
  assert.strictEqual(mi.isAutoSelection({ preferredAdapter: 'api', preferredModel: 'x' }), false);
  assert.strictEqual(mi.isAutoSelection(''), false);
  assert.strictEqual(mi.isAutoSelection(null), false);
});

test('isPinnedModelRequest: auto 选择一律不钉选，允许网关自动切换', () => {
  assert.strictEqual(
    mi.isPinnedModelRequest({ preferredAdapter: 'auto', strictPreferred: true, userPinnedAdapter: true }),
    false
  );
  assert.strictEqual(
    mi.isPinnedModelRequest({ preferredModel: 'auto', userPinnedAdapter: true }),
    false
  );
  assert.strictEqual(mi.isPinnedModelRequest({}), false);
});

test('isPinnedModelRequest: 非 auto 且具体模型 + 钉选信号 → 保持所选模型', () => {
  assert.strictEqual(
    mi.isPinnedModelRequest({
      preferredAdapter: 'api',
      preferredModel: 'stealth/crux-alpha:free',
      userPinnedAdapter: true,
    }),
    true
  );
  assert.strictEqual(
    mi.isPinnedModelRequest({
      preferredAdapter: 'claude',
      preferredModel: 'claude-opus-4-8',
      strictPreferred: true,
    }),
    true
  );
  assert.strictEqual(
    mi.isPinnedModelRequest({ preferredAdapter: 'api', preferredModel: 'api:opencode-zen:muse-ember-1.1-free' }),
    true
  );
  // 非 auto + 裸模型名（无前缀）也算钉选具体模型：仅 auto 允许自动切换
  assert.strictEqual(
    mi.isPinnedModelRequest({ preferredAdapter: 'api', preferredModel: 'glm-5.3' }),
    true
  );
  // auto 选择 + 具体模型仍不视为钉选模型（auto 允许自动切换）
  assert.strictEqual(
    mi.isPinnedModelRequest({ preferredAdapter: 'auto', preferredModel: 'glm-5.3' }),
    false
  );
  // 裸 model + 无钉选信号：旧调用方语义不变，不视为钉选
  assert.strictEqual(
    mi.isPinnedModelRequest({ preferredAdapter: 'api', model: 'stealth/crux-alpha:free' }),
    false
  );
  // 有 preferredAdapter 无模型名：无模型可保持
  assert.strictEqual(mi.isPinnedModelRequest({ preferredAdapter: 'api', userPinnedAdapter: true }), false);
});
