'use strict';

/**
 * cardProtocolBridge — ccSwitch card wire → relay_api route rewrite.
 *
 * The bridge is the seam that makes per-slot endpoint routing work for
 * Anthropic-wire cards: `api:cc_switch_<id>:<model>` would otherwise take the
 * generic api adapter (OpenAI wire, streaming/tools stripped for relays).
 * These tests pin the rewrite, the bare-model extraction and the fail-soft
 * paths with injected store/pool fakes (zero IO).
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// slot-protocol overrides read <KHY_DATA_HOME>/cc_slot_protocols.json; pin a
// temp home before the bridge first resolves one (never touch real user data).
const SLOT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-slot-proto-'));
process.env.KHY_DATA_HOME = SLOT_HOME;

const { applyCardProtocolBridge, __test__ } = require('../../src/services/gateway/cardProtocolBridge');

function makeDeps(cards, entries = {}, poolKeys = {}) {
  const byId = new Map(cards.map((c) => [c.id, c]));
  return {
    store: {
      getCard: (id) => byId.get(id) || null,
      listCards: () => cards.slice(),
    },
    resolvePoolKey: (card) => poolKeys[card.id] || `cc_switch_${card.id}`,
    pool: {
      init() {},
      pick: (key) => entries[key] || null,
    },
  };
}

function routeFor(pool, modelId, proto) {
  return {
    adapterKey: 'api',
    preferredAdapter: 'api',
    modelId,
    preferredModel: modelId,
    strictPreferred: true,
    apiPoolProvider: pool,
    metadata: proto ? { ccSwitchCardProtocol: proto } : {},
  };
}

describe('cardProtocolBridge', () => {
  test('anthropic card → relay_api with endpoint/key/serviceType and bare model', () => {
    const deps = makeDeps(
      [{ id: 'c_ab12', name: 'Command Code', protocol: 'anthropic', baseUrl: 'https://x/provider' }],
      {
        cc_switch_c_ab12: { key: 'sk-secret', endpoint: 'https://x/provider' },
      }
    );
    const out = applyCardProtocolBridge(routeFor('cc_switch_c_ab12', 'cc_switch_c_ab12:claude-sonnet-5-5'), deps);
    assert.equal(out.adapterKey, 'relay_api');
    assert.equal(out.preferredAdapter, 'relay_api');
    assert.equal(out.modelId, 'claude-sonnet-5-5');
    assert.equal(out.preferredModel, 'claude-sonnet-5-5');
    assert.equal(out.strictPreferred, true);
    assert.equal(out.apiPoolProvider, undefined, 'pool hint must stay off (relay gets endpoint/key directly)');
    assert.deepEqual(out._relayBridge, {
      endpoint: 'https://x/provider',
      key: 'sk-secret',
      serviceType: 'anthropic',
      model: 'claude-sonnet-5-5',
      // 2026-12-08 新增：学到的线只允许覆盖卡片声明（槽位显式钉的不动）。
      protocolSource: 'card',
    });
    assert.equal(out.metadata.protocolBridge, 'anthropic');
    assert.equal(out.metadata.ccSwitchCardProtocol, 'anthropic');
  });

  test('openai cards stay on the api adapter (byte-identical route)', () => {
    const route = routeFor('cc_switch_c_openai', 'cc_switch_c_openai:gpt-4o');
    const deps = makeDeps(
      [{ id: 'c_openai', name: 'OpenAI', protocol: 'openai' }],
      { cc_switch_c_openai: { key: 'k', endpoint: 'https://api.openai.com/v1' } }
    );
    assert.equal(applyCardProtocolBridge(route, deps), route);
  });

  test('gemini / responses cards keep their relay service mapping', () => {
    const deps = makeDeps(
      [
        { id: 'c_g', name: 'G', protocol: 'gemini' },
        { id: 'c_r', name: 'R', protocol: 'openai_responses' },
      ],
      {
        cc_switch_c_g: { key: 'g', endpoint: 'https://generativelanguage.googleapis.com' },
        cc_switch_c_r: { key: 'r', endpoint: 'https://api.openai.com' },
      }
    );
    assert.equal(
      applyCardProtocolBridge(routeFor('cc_switch_c_g', 'cc_switch_c_g:gemini-2.5-pro'), deps)._relayBridge
        .serviceType,
      'gemini'
    );
    assert.equal(
      applyCardProtocolBridge(routeFor('cc_switch_c_r', 'cc_switch_c_r:gpt-5-codex'), deps)._relayBridge
        .serviceType,
      'responses'
    );
  });

  test('protocol can come from metadata alone (active-card route, no store hit)', () => {
    const deps = makeDeps([], {
      cc_switch_c_x: { key: 'k', endpoint: 'https://api.anthropic.com' },
    });
    const out = applyCardProtocolBridge(routeFor('cc_switch_c_x', 'cc_switch_c_x:claude-x', 'anthropic'), deps);
    assert.equal(out.adapterKey, 'relay_api');
    assert.equal(out.modelId, 'claude-x');
  });

  test('explicit route without apiPoolProvider derives the pool from the model id', () => {
    // modelRouter output for `api:cc_switch_x:m`: modelId === 'cc_switch_x:m'
    const deps = makeDeps(
      [{ id: 'c_x', name: 'X', protocol: 'anthropic' }],
      { cc_switch_c_x: { key: 'k', endpoint: 'https://x' } }
    );
    const route = {
      adapterKey: 'api',
      modelId: 'cc_switch_c_x:m',
      preferredModel: 'cc_switch_c_x:m',
      strictPreferred: true,
      metadata: { source: 'explicit' },
    };
    const out = applyCardProtocolBridge(route, deps);
    assert.equal(out.adapterKey, 'relay_api');
    assert.equal(out.modelId, 'm');
    assert.equal(out._relayBridge.serviceType, 'anthropic');
    assert.equal(out._relayBridge.model, 'm');
  });

  test('fail-soft: pool miss / missing key / unknown pool returns the original route', () => {
    const route = routeFor('cc_switch_c_missing', 'cc_switch_c_missing:m');
    const deps = makeDeps([{ id: 'c_missing', name: 'M', protocol: 'anthropic' }], {});
    assert.equal(applyCardProtocolBridge(route, deps), route);

    const noPool = makeDeps([{ id: 'c_missing', name: 'M', protocol: 'anthropic' }], {
      cc_switch_c_missing: { endpoint: 'https://x' },
    });
    assert.equal(applyCardProtocolBridge(route, noPool), route);

    const unknown = routeFor('tierflow', 'tierflow:claude-x');
    assert.equal(applyCardProtocolBridge(unknown, makeDeps([])), unknown);
  });

  test('card id parsing and bare model stripping', () => {
    assert.equal(__test__.cardIdFromPool('cc_switch_c_ab12'), 'c_ab12');
    assert.equal(__test__.cardIdFromPool('cc-switch:c_ab12'), 'c_ab12');
    assert.equal(__test__.cardIdFromPool('tierflow'), '');
    assert.equal(__test__.bareModel({ modelId: 'api:cc_switch_x:m' }, 'cc_switch_x'), 'm');
    assert.equal(__test__.bareModel({ modelId: 'cc_switch_x:m' }, 'cc_switch_x'), 'm');
    assert.equal(__test__.bareModel({ modelId: 'm' }, 'cc_switch_x'), 'm');
  });

  test('scan fallback finds a card whose key lives in a non-card pool', () => {
    const deps = makeDeps(
      [{ id: 'c_tf', name: 'Tierflow', protocol: 'anthropic' }],
      { tierflow: { key: 'k', endpoint: 'https://tierflow.cn' } },
      { c_tf: 'tierflow' }
    );
    const out = applyCardProtocolBridge(routeFor('tierflow', 'tierflow:tierflow_pro'), deps);
    assert.equal(out.adapterKey, 'relay_api');
    assert.equal(out.modelId, 'tierflow_pro');
    assert.equal(out._relayBridge.serviceType, 'anthropic');
  });

  test('slot target protocol overrides the card wire (incl. openai)', () => {
    const routed = 'api:cc_switch_c_x:m';
    fs.writeFileSync(
      path.join(SLOT_HOME, 'cc_slot_protocols.json'),
      JSON.stringify({ [routed]: 'openai' })
    );
    require('../../src/services/gateway/slotProtocols').__test__._reset();
    const deps = makeDeps(
      [{ id: 'c_x', name: 'X', protocol: 'anthropic' }],
      { cc_switch_c_x: { key: 'k', endpoint: 'https://x' } }
    );
    const route = {
      adapterKey: 'api',
      modelId: 'cc_switch_c_x:m',
      preferredModel: 'cc_switch_c_x:m',
      strictPreferred: true,
      metadata: { source: 'explicit', requestedModel: routed },
    };
    const out = applyCardProtocolBridge(route, deps);
    assert.equal(out.adapterKey, 'relay_api');
    assert.equal(out._relayBridge.serviceType, 'openai');
    assert.equal(out._relayBridge.model, 'm');
    assert.equal(out.metadata.slotProtocol, 'openai');
  });

  test('responses target maps to relay serviceType responses', () => {
    const routed = 'api:cc_switch_c_x:m2';
    fs.writeFileSync(
      path.join(SLOT_HOME, 'cc_slot_protocols.json'),
      JSON.stringify({ [routed]: 'responses' })
    );
    require('../../src/services/gateway/slotProtocols').__test__._reset();
    const deps = makeDeps(
      [{ id: 'c_x', name: 'X', protocol: 'openai' }],
      { cc_switch_c_x: { key: 'k', endpoint: 'https://x/v1' } }
    );
    const out = applyCardProtocolBridge(
      {
        adapterKey: 'api',
        modelId: 'cc_switch_c_x:m2',
        preferredModel: 'cc_switch_c_x:m2',
        metadata: { source: 'explicit', requestedModel: routed },
      },
      deps
    );
    assert.equal(out._relayBridge.serviceType, 'responses');
  });
});
