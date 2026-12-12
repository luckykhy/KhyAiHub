'use strict';

/**
 * modelHealthLedger.latency.test.js — 软排序两本旁账的锁:
 *   ① 成功延迟 EWMA(只吃成功样本、alpha 生效、陈旧样本按 null 中性);
 *   ② 失败 history + 半衰期衰减(恢复平滑,不是 TTL 硬跳);
 *   ③ 模型 key 归一:池里的 `::auto` 与实际送出的裸名必须指向同一条账;
 *   ④ 以上都不改变硬健康语义(success 仍然清 broken/tripped)。
 */

const test = require('node:test');
const assert = require('node:assert');
const ledger = require('./modelHealthLedger');

const ENV = { KHY_AUTO_MODEL_HEALTH_AWARE: '1' };
const at0 = 1_000_000;

test('成功延迟 EWMA:首样本直置,后续按 alpha 平滑', () => {
  let l = ledger.newLedger();
  l = ledger.recordOutcome(l, { adapter: 'api', model: 'm1', outcome: 'success', latencyMs: 1000, at: at0 }, { latencyAlpha: 0.3 }, ENV);
  assert.strictEqual(ledger.latencyOf(l, 'api', 'm1', at0).emaMs, 1000);
  l = ledger.recordOutcome(l, { adapter: 'api', model: 'm1', outcome: 'success', latencyMs: 2000, at: at0 + 1 }, { latencyAlpha: 0.3 }, ENV);
  assert.strictEqual(ledger.latencyOf(l, 'api', 'm1', at0 + 1).emaMs, 1300);
  assert.strictEqual(ledger.latencyOf(l, 'api', 'm1', at0 + 1).samples, 2);
});

test('失败耗时不计入延迟 EWMA', () => {
  let l = ledger.newLedger();
  l = ledger.recordOutcome(l, { adapter: 'api', model: 'm1', outcome: 'failure', errorType: 'timeout', latencyMs: 30000, at: at0 }, {}, ENV);
  assert.strictEqual(ledger.latencyOf(l, 'api', 'm1', at0).emaMs, null);
});

test('陈旧延迟样本 → null(中性),不拿旧快当新快', () => {
  let l = ledger.newLedger();
  l = ledger.recordOutcome(l, { adapter: 'api', model: 'm1', outcome: 'success', latencyMs: 800, at: at0 }, {}, ENV);
  const cfg = { latencyMaxAgeMs: 1000 };
  assert.strictEqual(ledger.latencyOf(l, 'api', 'm1', at0 + 999, cfg).emaMs, 800);
  assert.strictEqual(ledger.latencyOf(l, 'api', 'm1', at0 + 1001, cfg).emaMs, null);
});

test('失败 history 按半衰期衰减:1 → 0.5 → 趋 0', () => {
  let l = ledger.newLedger();
  l = ledger.recordOutcome(l, { adapter: 'api', model: 'm1', outcome: 'failure', errorType: 'server_error', at: at0 }, {}, ENV);
  const cfg = { healthHalfLifeMs: 60000 };
  assert.strictEqual(ledger.healthPenalty(l, 'api', 'm1', at0, cfg), 1);
  assert.ok(Math.abs(ledger.healthPenalty(l, 'api', 'm1', at0 + 60000, cfg) - 0.5) < 1e-9);
  assert.ok(ledger.healthPenalty(l, 'api', 'm1', at0 + 600000, cfg) < 0.01);
});

test('无失败史 → 惩罚 0(不奖励也不惩罚)', () => {
  const l = ledger.newLedger();
  assert.strictEqual(ledger.healthPenalty(l, 'api', 'm1', at0, {}), 0);
});

test('成功仍清硬健康记录,但保留延迟与失败史(恢复期仍被软惩罚)', () => {
  let l = ledger.newLedger();
  l = ledger.recordOutcome(l, { adapter: 'claude', model: 'm1', outcome: 'failure', errorType: 'model_not_found', at: at0 }, {}, ENV);
  assert.strictEqual(ledger.statusOf(l, 'claude', 'm1', at0), 'broken');
  l = ledger.recordOutcome(l, { adapter: 'claude', model: 'm1', outcome: 'success', latencyMs: 500, at: at0 + 10 }, {}, ENV);
  assert.strictEqual(ledger.statusOf(l, 'claude', 'm1', at0 + 10), 'ok');
  assert.strictEqual(ledger.latencyOf(l, 'claude', 'm1', at0 + 10).emaMs, 500);
  assert.ok(ledger.healthPenalty(l, 'claude', 'm1', at0 + 10, {}) > 0.9, '刚恢复的模型仍带衰减惩罚');
});

test('模型 key 归一:池里的 ::auto 与送出的裸名指向同一条账', () => {
  let l = ledger.newLedger();
  l = ledger.recordOutcome(l, { adapter: 'claude', model: 'claude-opus-5-5::auto', outcome: 'success', latencyMs: 1200, at: at0 }, {}, ENV);
  assert.strictEqual(ledger.normalizeModelKey('claude-opus-5-5::auto'), 'claude-opus-5-5');
  assert.strictEqual(ledger.latencyOf(l, 'claude', 'claude-opus-5-5', at0).emaMs, 1200);
  assert.strictEqual(ledger.keyOf('claude', 'claude-opus-5-5::auto'), ledger.keyOf('claude', 'claude-opus-5-5'));
});

test('探活只动硬健康账:latency/history 不得被清空', () => {
  let l = ledger.newLedger();
  // m1 失败(broken + history),m2 成功(latency)
  l = ledger.recordOutcome(l, { adapter: 'api', model: 'm1', outcome: 'failure', errorType: 'model_not_found', at: at0 }, {}, ENV);
  l = ledger.recordOutcome(l, { adapter: 'api', model: 'm2', outcome: 'success', latencyMs: 900, at: at0 }, {}, ENV);
  const after = ledger.recordProbeResult(l, 'api', 'm1', false, at0 + 1000, {}, ENV);
  assert.strictEqual(ledger.latencyOf(after, 'api', 'm2', at0 + 1000).emaMs, 900, '探活不该清掉其他模型的延迟');
  assert.ok(ledger.healthPenalty(after, 'api', 'm1', at0 + 1000, {}) > 0, '探活不该清掉失败衰减史');
  assert.strictEqual(ledger.statusOf(after, 'api', 'm1', at0 + 1000), 'broken', '失败探活应续期');
});
