'use strict';

/**
 * 门关回退确认：两套新门关掉后，relayApiAdapter / bridge 行为与今天一致。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-gate-off-'));
process.env.KHY_DATA_HOME = TMP;

const adapter = require('../../src/services/gateway/adapters/relayApiAdapter');
const wireStore = require('../../src/services/gateway/endpointWireStore');
const ORIGINAL_ONCE = adapter._impl.generateOnce;

test('KHY_WIRE_SWAP=0：内容形状 400 不重试、不写学到值', async () => {
  process.env.KHY_WIRE_SWAP = '0';
  wireStore._reset();
  try {
    const calls = [];
    adapter._impl.generateOnce = async () => {
      calls.push(1);
      return {
        success: false,
        error: '{"error":{"message":"Invalid input","param":"messages.1.content"}}',
        errorType: 'bad_request',
        statusCode: 400,
      };
    };
    const out = await adapter.generate('hi', {
      apiEndpoint: 'https://gate.example.com/v1',
      apiKey: 'k',
      serviceType: 'openai',
      model: 'm',
    });
    assert.equal(out.success, false);
    assert.equal(calls.length, 1);
    assert.equal(wireStore.getWire('https://gate.example.com/v1'), null);
  } finally {
    adapter._impl.generateOnce = ORIGINAL_ONCE;
    delete process.env.KHY_WIRE_SWAP;
  }
});

test('KHY_WIRE_SWAP=0：已有学到值也不改变开局线（与门同生共死）', async () => {
  process.env.KHY_WIRE_SWAP = '0';
  wireStore._reset();
  try {
    wireStore.recordWire('https://gate.example.com/v1', 'anthropic');
    const calls = [];
    adapter._impl.generateOnce = async (_p, options) => {
      calls.push(options.serviceType);
      return { success: true, content: 'ok', adapter: 'relay_api' };
    };
    await adapter.generate('hi', {
      apiEndpoint: 'https://gate.example.com/v1',
      apiKey: 'k',
      serviceType: 'openai',
      model: 'm',
    });
    assert.deepEqual(calls, ['openai'], '门关 → 学到值不生效，用卡片声明');
  } finally {
    adapter._impl.generateOnce = ORIGINAL_ONCE;
    delete process.env.KHY_WIRE_SWAP;
  }
});
