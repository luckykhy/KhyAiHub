const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const ts = require('typescript');

const source = readFileSync(join(__dirname, '..', 'src', 'renderer', 'shared', 'usageChartMath.ts'), 'utf8');
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const loaded = { exports: {} };
new Function('exports', 'module', 'require', js)(loaded.exports, loaded, require);
const { diagnoseCoverage } = loaded.exports;

function day(requests, costUSD = 0) {
  return { date: '2026-12-07', inputTokens: 1, outputTokens: 0, totalTokens: 1, requests, costUSD, cacheReadTokens: 0, cacheWriteTokens: 0 };
}

test('no request days reports insufficient evidence', () => {
  const result = diagnoseCoverage([], { byDay: { daysWithRequests: 0, pricedDays: 0 } }, 7);
  assert.equal(result.state, 'insufficient');
  assert.match(result.message, /暂不能判断/);
});

test('missing or inconsistent coverage reports unavailable', () => {
  assert.equal(diagnoseCoverage([day(1)], null, 7).state, 'unavailable');
  assert.equal(diagnoseCoverage([day(1)], { byDay: { daysWithRequests: 3, pricedDays: 0 } }, 7).state, 'unavailable');
});

test('coverage with request days but zero history is unavailable, not insufficient', () => {
  const result = diagnoseCoverage([], { byDay: { daysWithRequests: 2, pricedDays: 1 } }, 7);
  assert.equal(result.state, 'unavailable');
  assert.equal(result.requestsDays, 0);
  assert.equal(result.pricedDays, null);
  assert.match(result.message, /不一致/);
  assert.match(result.nextStep, /刷新用量历史/);
});

test('zero history with matching zero coverage stays insufficient', () => {
  const result = diagnoseCoverage([day(0)], { byDay: { daysWithRequests: 0, pricedDays: 0 } }, 7);
  assert.equal(result.state, 'insufficient');
  assert.match(result.message, /暂不能判断/);
});

test('zero cost reports only bucket evidence; does not claim scan or request pricing failure', () => {
  const result = diagnoseCoverage([day(2, 0)], { byDay: { daysWithRequests: 1, pricedDays: 0 } }, 7);
  assert.equal(result.state, 'evidence');
  assert.match(result.message, /0\/1 桶记录了正 costUSD/);
  assert.match(result.nextStep, /0 不能区分未扫描与估价为 0/);
  assert.doesNotMatch(result.message, /所有请求未计价|扫描故障|计价源故障/);
  assert.doesNotMatch(result.nextStep, /节省金额|质量提升/);
});

test('positive cost reports bucket evidence and explicitly disclaims per-request coverage', () => {
  const result = diagnoseCoverage([day(1, 0.02)], { byDay: { daysWithRequests: 1, pricedDays: 1 } }, 30);
  assert.match(result.message, /1\/1 桶记录了正 costUSD/);
  assert.match(result.nextStep, /不代表逐请求完整计价/);
  assert.match(result.nextStep, /不据此推断节省金额或模型质量/);
});
