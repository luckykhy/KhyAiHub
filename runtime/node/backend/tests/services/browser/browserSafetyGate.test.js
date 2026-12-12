'use strict';

/**
 * browserSafetyGate.test.js — 浏览器闸五档 + 双预算（T-V7）。
 *
 * 锁：
 *   1. 默认 observe：放行并写台账（S1 有闸=观察）；
 *   2. off：拒绝操控、放行 read；evaluate 默认禁用（Q11 安全默认）；
 *   3. on + KHY_BROWSER_MAX_OPS_PER_10S：滑动窗口超限拒绝（闭合 G-6 速率缺口）；
 *   4. ask/strict：无批准拒绝，批准放行。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { BrowserSafetyGate, classify, currentMode } = require('../../../src/services/domain/desktop/browser/browserSafetyGate');

function tempLedger() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-bgate-'));
  return { file: path.join(dir, 'browser-control.jsonl'), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('classify：read / actuate / unknown 三态', () => {
  assert.strictEqual(classify('goto'), 'read');
  assert.strictEqual(classify('screenshot'), 'read');
  assert.strictEqual(classify('click'), 'actuate');
  assert.strictEqual(classify('evaluate'), 'actuate');
  assert.strictEqual(classify('whatIsThis'), 'unknown');
});

test('默认 observe：放行操控并写台账；read 不计数', () => {
  const fx = tempLedger();
  try {
    const gate = new BrowserSafetyGate({ env: {}, ledgerFile: fx.file });
    assert.strictEqual(gate.mode, 'observe');
    const read = gate.authorize('goto');
    assert.strictEqual(read.allow, true);
    assert.strictEqual(gate.inspect().actions, 0, 'read 不进预算');
    const click = gate.authorize('click');
    assert.strictEqual(click.allow, true);
    assert.strictEqual(gate.inspect().actions, 1);
    const lines = fs.readFileSync(fx.file, 'utf8').trim().split(/\r?\n/);
    assert.strictEqual(lines.length, 1, '只记操控动作');
    assert.strictEqual(JSON.parse(lines[0]).op, 'click');
  } finally {
    fx.cleanup();
  }
});

test('off：拒绝操控、放行 read；evaluate 默认禁用', () => {
  const fx = tempLedger();
  try {
    const gate = new BrowserSafetyGate({ env: { KHY_BROWSER_CONTROL: 'off' }, ledgerFile: fx.file });
    assert.strictEqual(gate.authorize('click').allow, false);
    assert.strictEqual(gate.authorize('goto').allow, true);

    const observe = new BrowserSafetyGate({ env: {}, ledgerFile: fx.file });
    const evaluated = observe.authorize('evaluate');
    assert.strictEqual(evaluated.allow, false);
    assert.ok(evaluated.reason.includes('KHY_BROWSER_EVALUATE'));

    const allowed = new BrowserSafetyGate({ env: { KHY_BROWSER_EVALUATE: '1' }, ledgerFile: fx.file });
    assert.strictEqual(allowed.authorize('evaluate').allow, true);
  } finally {
    fx.cleanup();
  }
});

test('on：滑动窗口速率超限拒绝（G-6 闭合）', () => {
  const fx = tempLedger();
  try {
    let now = 1_000_000;
    const gate = new BrowserSafetyGate({
      env: { KHY_BROWSER_CONTROL: 'on', KHY_BROWSER_MAX_OPS_PER_10S: '2' },
      ledgerFile: fx.file,
      now: () => now,
    });
    assert.strictEqual(gate.authorize('click').allow, true);
    assert.strictEqual(gate.authorize('click').allow, true);
    const third = gate.authorize('click');
    assert.strictEqual(third.allow, false);
    assert.ok(third.reason.includes('MAX_OPS_PER_10S'));
    // 窗口滑过后恢复
    now += 10_500;
    assert.strictEqual(gate.authorize('click').allow, true);
  } finally {
    fx.cleanup();
  }
});

test('ask / strict：无批准拒绝，批准放行', () => {
  const fx = tempLedger();
  try {
    const ask = new BrowserSafetyGate({ env: { KHY_BROWSER_CONTROL: 'ask' }, ledgerFile: fx.file });
    assert.strictEqual(ask.authorize('click').allow, false);
    assert.strictEqual(ask.authorize('click', { io: { approve: () => true } }).allow, true);

    const strict = new BrowserSafetyGate({ env: { KHY_BROWSER_CONTROL: 'strict' }, ledgerFile: fx.file });
    assert.strictEqual(strict.authorize('click').allow, false);
    assert.strictEqual(strict.authorize('click', { io: { approve: () => true } }).allow, true);

    const envApproved = new BrowserSafetyGate({ env: { KHY_BROWSER_CONTROL: 'ask', KHY_BROWSER_APPROVED: '1' }, ledgerFile: fx.file });
    assert.strictEqual(envApproved.authorize('click').allow, true);
  } finally {
    fx.cleanup();
  }
});

test('currentMode：默认 observe，未知值回落 observe', () => {
  assert.strictEqual(currentMode({}), 'observe');
  assert.strictEqual(currentMode({ KHY_BROWSER_CONTROL: 'garbage' }), 'observe');
  assert.strictEqual(currentMode({ KHY_BROWSER_CONTROL: 'off' }), 'off');
});
