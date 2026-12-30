'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const leaf = require('./usageReport');

const PRICES = {
  'claude-3-5-sonnet': { state: 'priced', price: { input: 3, output: 15 }, via: 'family' },
  'gpt-4o-mini': { state: 'priced', price: { input: 0.15, output: 0.6 }, via: 'family' },
  kiro: { state: 'flat', price: null, via: 'family' },
  ollama: { state: 'free', price: { input: 0, output: 0 }, via: 'provider-exact' },
};
const resolvePrice = (id) => PRICES[id] || { state: 'unknown', price: null, via: 'none' };

test('parseReportArgs: 缺 --month 时用当前月', () => {
  const p = leaf.parseReportArgs([], {}, '2026-09');
  assert.deepEqual(p, { valid: true, month: '2026-09', error: null });
});

test('parseReportArgs: 支持 --month 两形态、options.month 与前置 report 词', () => {
  assert.equal(leaf.parseReportArgs(['report', '--month', '2026-08'], {}, '2026-09').month, '2026-08');
  assert.equal(leaf.parseReportArgs([], { month: '2026-07' }, '2026-09').month, '2026-07');
  assert.equal(leaf.parseReportArgs(['--month=2026-06'], {}, '2026-09').month, '2026-06');
});

test('parseReportArgs: 非法月份与缺值/重复/多余参数都拒绝', () => {
  assert.equal(leaf.parseReportArgs(['--month', '2026-13'], {}, '2026-09').error, 'bad-month');
  assert.equal(leaf.parseReportArgs(['--month', '2026-9'], {}, '2026-09').error, 'bad-month');
  assert.equal(leaf.parseReportArgs(['--month'], {}, '2026-09').error, 'missing-month-value');
  assert.equal(
    leaf.parseReportArgs(['--month', '2026-08', '--month', '2026-09'], {}, '2026-09').error,
    'duplicate-month'
  );
  assert.equal(leaf.parseReportArgs(['2026-08'], {}, '2026-09').error, 'unexpected-arg');
  assert.equal(leaf.parseReportArgs([], {}, 'bad').error, 'missing-month');
});

test('buildMonthlyReport: 全可比模型给出牌价/实付/省下三数', () => {
  const r = leaf.buildMonthlyReport({
    month: '2026-09',
    totals: { requests: 1, inputTokens: 1e6, outputTokens: 0, totalTokens: 1e6, costUSD: 0.5 },
    modelRows: [
      { provider: 'OpenRouter', model: 'claude-3-5-sonnet', inputTokens: 1e6, outputTokens: 0, totalTokens: 1e6, requests: 1, costUSD: 0.5 },
    ],
    resolvePrice,
    usdToCny: 7.25,
    now: '2026-09-30T00:00:00.000Z',
  });
  assert.equal(r.note, 'ok');
  assert.equal(r.hasModelBreakdown, true);
  assert.ok(Math.abs(r.officialCNY - 21.75) < 1e-9);
  assert.ok(Math.abs(r.actualCNY - 3.625) < 1e-9);
  assert.ok(Math.abs(r.savedCNY - 18.125) < 1e-9);
  const text = leaf.renderMonthlyReport(r);
  assert.match(text, /直连官方牌价应付: ¥21\.75/);
  assert.match(text, /实际花费: ¥3\.63/);
  assert.match(text, /本月省下: ¥18\.13/);
});

test('buildMonthlyReport: 订阅通道调用有牌价模型仍按官方牌价对照，并在行上标注', () => {
  const r = leaf.buildMonthlyReport({
    month: '2026-09',
    totals: { requests: 2, inputTokens: 2000, outputTokens: 100, totalTokens: 2100, costUSD: 0 },
    modelRows: [
      { provider: 'kiro', model: 'claude-3-5-sonnet', inputTokens: 1000, outputTokens: 50, totalTokens: 1050, requests: 1, costUSD: 0 },
      { provider: 'kiro', model: 'gpt-4o-mini', inputTokens: 1000, outputTokens: 50, totalTokens: 1050, requests: 1, costUSD: 0 },
    ],
    resolvePrice,
    usdToCny: 7.25,
  });
  assert.equal(r.note, 'ok');
  assert.equal(r.rows[0].subscription, true);
  assert.equal(r.rows[0].comparable, true);
  assert.equal(r.unpricedModels.length, 0);
  assert.ok(r.officialCNY > 0);
  const text = leaf.renderMonthlyReport(r);
  assert.match(text, /订阅通道，实付不含包月费/);
  assert.match(text, /本月省下: ¥/);
});

test('buildMonthlyReport: 订阅通道且模型无牌价可比时标注包月并拒绝算省钱额', () => {
  const r = leaf.buildMonthlyReport({
    month: '2026-09',
    totals: { requests: 1, inputTokens: 1000, outputTokens: 50, totalTokens: 1050, costUSD: 0 },
    modelRows: [
      { provider: 'kiro', model: 'kiro-custom-model', inputTokens: 1000, outputTokens: 50, totalTokens: 1050, requests: 1, costUSD: 0 },
    ],
    resolvePrice,
    usdToCny: 7.25,
  });
  assert.equal(r.note, 'partial-pricing');
  assert.equal(r.rows[0].state, 'flat');
  assert.equal(r.rows[0].comparable, false);
  assert.equal(r.savedCNY, null);
  assert.equal(r.officialCNY, 0);
  const text = leaf.renderMonthlyReport(r);
  assert.match(text, /无牌价可比\(订阅制包月\)/);
  assert.match(text, /本月省下: 无法比较/);
});

test('buildMonthlyReport: 部分模型无牌价可比时只给可比小计，不编造省钱额', () => {
  const r = leaf.buildMonthlyReport({
    month: '2026-09',
    totals: { requests: 2, inputTokens: 1e6, outputTokens: 0, totalTokens: 1e6, costUSD: 1 },
    modelRows: [
      { provider: 'OpenRouter', model: 'claude-3-5-sonnet', inputTokens: 1e6, outputTokens: 0, totalTokens: 1e6, requests: 1, costUSD: 0.5 },
      { provider: 'Mystery', model: 'mystery-1', inputTokens: 0, outputTokens: 0, totalTokens: 0, requests: 1, costUSD: 0.5 },
    ],
    resolvePrice,
    usdToCny: 7.25,
  });
  assert.equal(r.note, 'partial-pricing');
  assert.ok(Math.abs(r.officialCNY - 21.75) < 1e-9);
  assert.equal(r.savedCNY, null);
  assert.deepEqual(r.unpricedModels.map((m) => m.model), ['mystery-1']);
  assert.match(leaf.renderMonthlyReport(r), /无牌价可比模型: mystery-1/);
});

test('buildMonthlyReport: 旧数据无按模型明细时只报实付，不编造牌价', () => {
  const r = leaf.buildMonthlyReport({
    month: '2026-08',
    totals: { requests: 3, totalTokens: 300, costUSD: 2 },
    modelRows: null,
    resolvePrice,
    usdToCny: 7.25,
  });
  assert.equal(r.note, 'no-model-breakdown');
  assert.equal(r.officialCNY, null);
  assert.equal(r.savedCNY, null);
  const text = leaf.renderMonthlyReport(r);
  assert.match(text, /无按模型明细/);
  assert.match(text, /实际花费: ¥14\.50/);
  assert.match(text, /本月省下: 无法计算/);
});

test('buildMonthlyReport: 零用量月给空报告', () => {
  const r = leaf.buildMonthlyReport({ month: '2026-09', totals: null, modelRows: [], resolvePrice });
  assert.equal(r.note, 'empty');
  assert.equal(r.savedCNY, null);
  assert.match(leaf.renderMonthlyReport(r), /该月无用量记录/);
});

test('buildMonthlyReport: 实际花费高于牌价时渲染多花', () => {
  const r = leaf.buildMonthlyReport({
    month: '2026-09',
    totals: { requests: 1, inputTokens: 1e6, totalTokens: 1e6, costUSD: 5 },
    modelRows: [
      { provider: 'OpenRouter', model: 'claude-3-5-sonnet', inputTokens: 1e6, outputTokens: 0, totalTokens: 1e6, requests: 1, costUSD: 5 },
    ],
    resolvePrice,
    usdToCny: 7.25,
  });
  assert.ok(r.savedCNY < 0);
  assert.match(leaf.renderMonthlyReport(r), /本月多花:/);
});

test('buildMonthlyReport: 解析器抛错与畸形输入一律不抛', () => {
  const r = leaf.buildMonthlyReport({
    month: '2026-09',
    totals: 'bad',
    modelRows: [{ provider: 'x', model: 'y' }],
    resolvePrice: () => { throw new Error('boom'); },
  });
  assert.equal(r.rows[0].state, 'unknown');
  assert.equal(r.note, 'partial-pricing');
  assert.doesNotThrow(() => leaf.buildMonthlyReport());
  assert.doesNotThrow(() => leaf.renderMonthlyReport(null));
  assert.doesNotThrow(() => leaf.renderMonthlyReport('x'));
});

test('buildReportErrorText: 典型错误都给可执行提示', () => {
  assert.match(leaf.buildReportErrorText({ error: 'bad-month' }), /YYYY-MM/);
  assert.match(leaf.buildReportErrorText({ error: 'unexpected-arg', arg: 'x' }), /khy usage report --month YYYY-MM/);
});
