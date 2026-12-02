'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { routeModeOf, modelPickOf } = require('./routeModeOf');

test('routeModeOf 归一矩阵：大小写/空白归一，空白入参回 undefined', () => {
  assert.equal(routeModeOf('EXTREME'), 'extreme');
  assert.equal(routeModeOf('  Auto  '), 'auto');
  assert.equal(routeModeOf('Perf'), 'perf');
  assert.equal(routeModeOf(''), undefined);
  assert.equal(routeModeOf('   '), undefined);
  assert.equal(routeModeOf(null), undefined);
  assert.equal(routeModeOf(undefined), undefined);
});

test('routeModeOf 未知值原样保留（白名单校验交给 resolveMode 对卡，绝不静默剥值）', () => {
  assert.equal(routeModeOf('standard'), 'standard');
  assert.equal(routeModeOf(' Standard '), 'standard');
  assert.equal(routeModeOf('not-a-mode'), 'not-a-mode');
});

test('modelPickOf 三站字段收敛（WS msg 形状）', () => {
  // HEAD 的 handleWsChat 只有两行（preferredAdapter/preferredModel||model）；
  // contextWindowLimit 是本收敛补上的透传（daemon 边界此前静默丢弃，对齐前端契约）。
  const out = modelPickOf({
    preferredAdapter: 'kiro',
    model: 'kiro/m1',
    contextWindowLimit: 131072,
  });
  assert.deepStrictEqual(out, {
    preferredAdapter: 'kiro',
    preferredModel: 'kiro/m1',
    contextWindowLimit: 131072,
  });
});

test('modelPickOf preferredModel 回退链 preferredModel || model（SSE body 形状）', () => {
  const explicit = modelPickOf({ preferredModel: 'explicit', model: 'legacy' });
  assert.equal(explicit.preferredModel, 'explicit');
  const fallback = modelPickOf({ model: 'legacy' });
  assert.equal(fallback.preferredModel, 'legacy');
  assert.equal(fallback.preferredAdapter, undefined);
});

test('modelPickOf contextWindowLimit 照 normalizeClientContextWindowLimit 原样（非正/非有限 → undefined）', () => {
  assert.equal(modelPickOf({ contextWindowLimit: '32768' }).contextWindowLimit, 32768);
  assert.equal(modelPickOf({ contextWindowLimit: 99999.9 }).contextWindowLimit, 99999);
  assert.equal(modelPickOf({ contextWindowLimit: 0 }).contextWindowLimit, undefined);
  assert.equal(modelPickOf({ contextWindowLimit: -5 }).contextWindowLimit, undefined);
  assert.equal(modelPickOf({ contextWindowLimit: 'abc' }).contextWindowLimit, undefined);
  assert.equal(modelPickOf({}).contextWindowLimit, undefined);
});

test('modelPickOf routeMode 归一并在缺席时不产键', () => {
  assert.equal(modelPickOf({ routeMode: ' EXTREME ' }).routeMode, 'extreme');
  const absent = modelPickOf({ preferredAdapter: 'a' });
  assert.ok(!('routeMode' in absent), 'routeMode 缺席时不得带 undefined 键下行');
  assert.equal(modelPickOf({ routeMode: '   ' }).routeMode, undefined);
});

test('modelPickOf 对 null / 非对象入参不抛、字段全 undefined', () => {
  assert.deepStrictEqual(modelPickOf(null), {
    preferredAdapter: undefined,
    preferredModel: undefined,
    contextWindowLimit: undefined,
  });
  assert.deepStrictEqual(modelPickOf('not-an-object'), {
    preferredAdapter: undefined,
    preferredModel: undefined,
    contextWindowLimit: undefined,
  });
});
