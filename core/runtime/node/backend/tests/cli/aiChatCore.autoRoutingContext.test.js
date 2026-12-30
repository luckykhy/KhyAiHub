'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-auto-routing-context-'));
process.env.KHY_DATA_HOME = TMP;
process.env.KHY_PROJECT_DATA_HOME = path.join(TMP, 'project');

const core = require('../../../../../../terminal/src/cli/aiChatCore');
const methods = require('../../src/services/gateway/aiGatewayModelMethods');
const store = require('../../src/services/gateway/routeLatencyStore');

after(() => {
  store._reset();
  fs.rmSync(TMP, { recursive: true, force: true });
});

function makeGateway() {
  const adapters = [
    { key: 'api', priority: 1, enabled: true, available: true, adapter: { detect: () => true } },
    { key: 'claude', priority: 2, enabled: true, available: true, adapter: { detect: () => true } },
    { key: 'codex', priority: 3, enabled: true, available: true, adapter: { detect: () => true } },
  ];
  return {
    ...methods.AIGatewayModelMethods,
    _adapters: adapters,
    _initialized: true,
    _capabilityRegistry: null,
    // A stale singleton value must not leak into an explicit non-urgent request context.
    _urgencyHint: true,
    _orderAdaptersByDefaultRoutePreference: (entries) =>
      [...entries].sort((a, b) => a.priority - b.priority || String(a.key).localeCompare(b.key)),
    _getDefaultRouteBasePriority: (key) => adapters.find((entry) => entry.key === key)?.priority || 99,
  };
}

test('concurrent /fast and normal turns keep urgency and selection listeners request-local', async () => {
  store._reset();
  for (let i = 0; i < 3; i += 1) {
    store.record('adapter:api', 5000);
    store.record('adapter:claude', 800);
    store.record('adapter:codex', 3000);
  }

  const gateway = makeGateway();
  const fastSeen = [];
  const normalSeen = [];
  let urgencyWrites = 0;
  let listenerWrites = 0;
  gateway.setUrgencyHint = () => {
    urgencyWrites += 1;
  };
  gateway.setSelectionListener = () => {
    listenerWrites += 1;
  };

  const fastBracket = core._beginAutoRoutingTurnBracket({
    urgency: true,
    onSelection: (selection) => fastSeen.push(selection),
  });
  const normalBracket = core._beginAutoRoutingTurnBracket({
    urgency: false,
    onSelection: (selection) => normalSeen.push(selection),
  });

  const [normal, fast] = await Promise.all([
    normalBracket.run(async () => {
      await Promise.resolve();
      return gateway.autoSelectModel('conversation', {});
    }),
    fastBracket.run(async () => {
      await new Promise((resolve) => setImmediate(resolve));
      return gateway.autoSelectModel('conversation', {});
    }),
  ]);

  assert.equal(normal.adapter, 'api', 'normal turn must ignore the stale singleton urgency hint');
  assert.equal(normal.reason, 'priority_order');
  assert.equal(fast.adapter, 'claude', 'fast turn must retain urgency latency-first routing');
  assert.equal(fast.reason, 'urgency_latency_first');
  assert.equal(normalSeen.length, 1);
  assert.equal(normalSeen[0].adapter, 'api');
  assert.equal(fastSeen.length, 1);
  assert.equal(fastSeen[0].adapter, 'claude');
  assert.equal(urgencyWrites, 0, 'aiChatCore must not mutate gateway urgency singleton');
  assert.equal(listenerWrites, 0, 'aiChatCore must not mutate gateway selection-listener singleton');

  fastBracket.dispose();
  normalBracket.dispose();
});

test('a request context without onSelection never falls back to another session listener', async () => {
  const gateway = makeGateway();
  const globalSeen = [];
  gateway._autoSelectionListener = (selection) => globalSeen.push(selection);

  const silentBracket = core._beginAutoRoutingTurnBracket({ urgency: false });
  await silentBracket.run(async () => {
    await Promise.resolve();
    gateway.autoSelectModel('conversation', {});
  });
  assert.equal(globalSeen.length, 0, 'request-local null listener must suppress global fallback');

  // Legacy/direct callers without a request context keep the old global-listener behavior.
  gateway.autoSelectModel('conversation', {});
  assert.equal(globalSeen.length, 1);
  silentBracket.dispose();
});
