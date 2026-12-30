'use strict';

const test = require('node:test');
const assert = require('node:assert');

const mq = require('./modelQuality');

const policy = require('../../../config/models/model-quality.json');

test('classOf：前沿/强/经济/未知', () => {
  assert.strictEqual(mq.classOf('claude-opus-5-5::auto', policy), 'frontier');
  assert.strictEqual(mq.classOf('claude-opus-4-8::auto', policy), 'frontier');
  assert.strictEqual(mq.classOf('step-5-preview', policy), 'strong');
  assert.strictEqual(mq.classOf('api:stepfun-step-plan:step-5-preview', policy), 'strong');
  assert.strictEqual(mq.classOf('api:opencode-zen:glm-5.3-flash-free', policy), 'economy');
  assert.strictEqual(mq.classOf('gpt-4o-mini', policy), 'economy');
  assert.strictEqual(mq.classOf('some-unmapped-model', policy), 'unknown');
});

test('allowedClassesForMode：档位/需求决定允许域', () => {
  assert.deepStrictEqual(mq.allowedClassesForMode({ used: 'extreme' }, 'T3'), [
    'frontier',
    'unknown',
  ]);
  assert.deepStrictEqual(mq.allowedClassesForMode({ used: 'economy' }, 'T0'), [
    'strong',
    'economy',
    'unknown',
  ]);
  assert.deepStrictEqual(mq.allowedClassesForMode({ used: 'auto' }, 'T0'), [
    'frontier',
    'strong',
    'unknown',
  ]);
  assert.deepStrictEqual(mq.allowedClassesForMode({ used: 'auto' }, 'T3'), [
    'economy',
    'strong',
    'unknown',
  ]);
});

test('choose：质量域优先于软分速度', () => {
  const ranked = [
    { adapter: 'api', model: 'step-5-preview', qualityClass: 'strong', soft: 1 },
    { adapter: 'claude', model: 'claude-opus-5-5::auto', qualityClass: 'frontier', soft: 0.5 },
  ];
  const autoT0 = mq.choose(ranked, { mode: { used: 'auto' }, demandTier: 'T0' });
  assert.strictEqual(autoT0.adapter, 'claude');
  const autoT3 = mq.choose(ranked, { mode: { used: 'auto' }, demandTier: 'T3' });
  assert.strictEqual(autoT3.adapter, 'api');
});

test('choose：全不允许时退回原头名，不制造无候选', () => {
  const ranked = [{ adapter: 'api', model: 'x', qualityClass: 'unknown', soft: 0.1 }];
  const pick = mq.choose(ranked, { mode: { used: 'extreme' } });
  assert.strictEqual(pick.adapter, 'api');
});
