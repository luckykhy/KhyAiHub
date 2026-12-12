'use strict';

/**
 * cardProtocolBridge.candidates — 同模型多上游候选接线。
 *
 * 触发条件与生产一致：卡片被桥接到 relay_api（非 OpenAI 卡，或槽位显式把该模型
 * 指到 openai 线 —— deepseek 现在正是后者）。覆盖：候选两条且当前卡第一、只有
 * 一个上游时不带 candidates、门控关、健康影响排序、protocolSource 标记。
 */

const { describe, test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-bridge-cand-'));
process.env.KHY_DATA_HOME = TMP;
process.env.KHY_SAME_MODEL_MULTI_UPSTREAM = '1';

const bridge = require('../../src/services/gateway/cardProtocolBridge');
const pools = require('../../src/services/gateway/sameModelUpstreamPools');
const slotProtocols = require('../../src/services/gateway/slotProtocols');

const MODEL = 'deepseek/deepseek-v4.1-flash';
const ROUTED = `api:cc_switch_c_one:${MODEL}`;

function writeSlotProtocols(map) {
  fs.writeFileSync(
    path.join(TMP, 'cc_slot_protocols.json'),
    JSON.stringify(map, null, 2),
    'utf8'
  );
  slotProtocols.__test__._reset();
}

function makeDeps({ cards, keysByPool }) {
  return {
    store: {
      listCards: () => cards,
      getCard: (id) => cards.find((c) => c.id === id) || null,
    },
    pool: {
      init: () => {},
      listAvailableKeys: (poolId) => keysByPool[poolId] || [],
      pick: (poolId) => (keysByPool[poolId] || [])[0] || null,
    },
    resolvePoolKey: (card) => `cc_switch_${card.id}`,
  };
}

function route(poolId, requestedModel) {
  return {
    adapterKey: 'api',
    modelId: MODEL,
    preferredModel: MODEL,
    apiPoolProvider: poolId,
    metadata: {
      source: 'cc-switch-card',
      ccSwitchCardId: poolId.replace('cc_switch_', ''),
      requestedModel,
    },
  };
}

const CARDS = [
  {
    id: 'c_one',
    name: 'Card One',
    baseUrl: 'https://one.example.com/v1',
    protocol: 'openai',
    models: [MODEL],
    enabled: true,
  },
  {
    id: 'c_two',
    name: 'Card Two',
    baseUrl: 'https://two.example.com/v1',
    protocol: 'openai',
    models: [MODEL],
    enabled: true,
  },
];

const KEYS = {
  cc_switch_c_one: [{ key: 'k-one', endpoint: 'https://one.example.com/v1', priority: 0 }],
  cc_switch_c_two: [{ key: 'k-two', endpoint: 'https://two.example.com/v1', priority: 0 }],
};

describe('cardProtocolBridge · 同模型多上游候选', () => {
  beforeEach(() => {
    pools._resetMemo();
    process.env.KHY_SAME_MODEL_MULTI_UPSTREAM = '1';
    writeSlotProtocols({ [ROUTED]: 'openai' });
  });

  test('槽位把该模型指到 openai 线 → 桥到 relay_api，候选两条且当前卡第一', () => {
    const deps = makeDeps({ cards: CARDS, keysByPool: KEYS });
    const out = bridge.applyCardProtocolBridge(route('cc_switch_c_two', ROUTED), deps);
    assert.equal(out.adapterKey, 'relay_api', '槽位显式线应触发桥接');
    assert.ok(Array.isArray(out._relayBridge.candidates), '应有候选');
    assert.equal(out._relayBridge.candidates.length, 2);
    assert.equal(out._relayBridge.candidates[0].cardId, 'c_two', '当前卡必须排第一');
    assert.equal(out.metadata.sameModelUpstreams, 2);
  });

  test('只有一个上游时路由不带 candidates（逐字节回退）', () => {
    const deps = makeDeps({ cards: [CARDS[0]], keysByPool: KEYS });
    const out = bridge.applyCardProtocolBridge(route('cc_switch_c_one', ROUTED), deps);
    assert.equal(out._relayBridge.candidates, undefined);
    assert.equal(out.metadata.sameModelUpstreams, 1);
  });

  test('门关时既不建候选也不改路由', () => {
    process.env.KHY_SAME_MODEL_MULTI_UPSTREAM = '0';
    try {
      const deps = makeDeps({ cards: CARDS, keysByPool: KEYS });
      const out = bridge.applyCardProtocolBridge(route('cc_switch_c_one', ROUTED), deps);
      assert.equal(out._relayBridge.candidates, undefined);
    } finally {
      process.env.KHY_SAME_MODEL_MULTI_UPSTREAM = '1';
    }
  });

  test('失败过的上游被标为 tripped 并排在后面', () => {
    pools.noteUpstreamFailure('cc_switch_c_one', 'server_error');
    assert.equal(pools.upstreamHealth('cc_switch_c_one').status, 'tripped');
    const deps = makeDeps({ cards: CARDS, keysByPool: KEYS });
    const out = bridge.applyCardProtocolBridge(route('cc_switch_c_two', ROUTED), deps);
    const ids = out._relayBridge.candidates.map((c) => c.cardId);
    assert.equal(ids[0], 'c_two');
    assert.equal(ids[1], 'c_one');
  });

  test('protocolSource：卡片声明记 card，槽位显式记 slot', () => {
    const deps = makeDeps({ cards: CARDS, keysByPool: KEYS });
    const bySlot = bridge.applyCardProtocolBridge(route('cc_switch_c_one', ROUTED), deps);
    assert.equal(bySlot._relayBridge.protocolSource, 'slot', '槽位覆盖存在时不算卡片声明');

    writeSlotProtocols({});
    const byCard = bridge.applyCardProtocolBridge(
      route('cc_switch_c_one', ''),
      makeDeps({ cards: [{ ...CARDS[0], protocol: 'anthropic' }], keysByPool: KEYS })
    );
    assert.equal(byCard._relayBridge.protocolSource, 'card');
  });

  test('候选里带 key 但不带任何凭据字段到 metadata', () => {
    const deps = makeDeps({ cards: CARDS, keysByPool: KEYS });
    const out = bridge.applyCardProtocolBridge(route('cc_switch_c_one', ROUTED), deps);
    assert.ok(out._relayBridge.candidates.every((c) => typeof c.key === 'string'));
    assert.equal(JSON.stringify(out.metadata).includes('k-one'), false, 'metadata 不得含 key');
  });
});
