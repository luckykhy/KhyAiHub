'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { BrowserSafetyGate, classify, currentMode } = require('./browserSafetyGate');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-browser-gate-'));
  return { file: path.join(root, 'ledger.jsonl'), cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('browser gate classifies operations and defaults to observe', () => {
  assert.equal(classify('goto'), 'read');
  assert.equal(classify('click'), 'actuate');
  assert.equal(classify('unknown'), 'unknown');
  assert.equal(currentMode({}), 'observe');
});

test('off denies actuation but permits reads; evaluate stays opt-in', () => {
  const fx = fixture();
  try {
    const gate = new BrowserSafetyGate({ env: { KHY_BROWSER_CONTROL: 'off' }, ledgerFile: fx.file });
    assert.equal(gate.authorize('click').allow, false);
    assert.equal(gate.authorize('goto').allow, true);
    const observe = new BrowserSafetyGate({ env: {}, ledgerFile: fx.file });
    assert.equal(observe.authorize('evaluate').allow, false);
    assert.equal(new BrowserSafetyGate({ env: { KHY_BROWSER_EVALUATE: '1' }, ledgerFile: fx.file }).authorize('evaluate').allow, true);
  } finally {
    fx.cleanup();
  }
});

test('action budget and sliding window deny only outside observe', () => {
  const fx = fixture();
  try {
    let now = 1_000_000;
    const gate = new BrowserSafetyGate({
      env: { KHY_BROWSER_CONTROL: 'on', KHY_BROWSER_MAX_ACTIONS: '2', KHY_BROWSER_MAX_OPS_PER_10S: '1' },
      ledgerFile: fx.file,
      now: () => now,
    });
    assert.equal(gate.authorize('click').allow, true);
    assert.equal(gate.authorize('click').allow, false);
    now += 10_001;
    assert.equal(gate.authorize('click').allow, true);
    assert.equal(gate.authorize('click').allow, false);
  } finally {
    fx.cleanup();
  }
});

test('ask and strict require explicit approval', () => {
  const fx = fixture();
  try {
    for (const mode of ['ask', 'strict']) {
      const gate = new BrowserSafetyGate({ env: { KHY_BROWSER_CONTROL: mode }, ledgerFile: fx.file });
      assert.equal(gate.authorize('click').allow, false);
      assert.equal(gate.authorize('click', { io: { approve: () => true } }).allow, true);
    }
  } finally {
    fx.cleanup();
  }
});
