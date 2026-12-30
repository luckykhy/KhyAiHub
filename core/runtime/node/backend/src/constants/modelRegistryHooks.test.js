'use strict';

/**
 * modelRegistryHooks.test.js — D3 钩子（依赖倒置的 D3 一半）。
 *
 * 钉三件事：
 *   ① 未装配 → 取值抛**具体**错误（说清该去哪儿 bind），不静默返 null——
 *      静默返值会把「忘了装配」表现成「库里没这条」，排障方向整个跑偏；
 *   ② bind 后取值直达 resolver；
 *   ③ 本文件零 IO 零 require（domain-direction 一个字节都不涨的前提）。
 */

const test = require('node:test');
const assert = require('node:assert');

const hooks = require('./modelRegistryHooks');

test('未装配 → 抛具体错误，不静默返 null', () => {
  hooks._resetForTest();
  assert.strictEqual(hooks.isBound(), false);
  for (const fn of ['defaultBindingMap', 'contextWindowExact', 'contextWindowPrefixes', 'capabilityAnalysis']) {
    assert.throws(() => hooks[fn]('x'), /modelRegistryHooks 未装配.*services\/modelRegistry\/index\.js.*d3-purity/s, fn + ' 应抛装配错误');
  }
});

test('bind 后取值直达 resolver', () => {
  hooks._resetForTest();
  const seen = [];
  hooks.bind({
    resolveDefaultBindingMap: (s) => { seen.push(['dbm', s]); return { a: 'b' }; },
    resolveContextWindowExact: () => { seen.push(['cwe']); return { x: 1 }; },
    resolveContextWindowPrefixes: () => { seen.push(['cwp']); return [{ matchKey: 'p', priority: 0 }]; },
    resolveCapabilityAnalysis: () => { seen.push(['ca']); return { m: {} }; },
  });
  assert.strictEqual(hooks.isBound(), true);
  assert.deepStrictEqual(hooks.defaultBindingMap('pool_default'), { a: 'b' });
  assert.deepStrictEqual(hooks.contextWindowExact(), { x: 1 });
  assert.deepStrictEqual(hooks.contextWindowPrefixes(), [{ matchKey: 'p', priority: 0 }]);
  assert.deepStrictEqual(hooks.capabilityAnalysis(), { m: {} });
  assert.deepStrictEqual(seen.map((x) => x[0]), ['dbm', 'cwe', 'cwp', 'ca']);
});

test('bind(null) → 回到未装配（不留下半绑定状态）', () => {
  hooks._resetForTest();
  hooks.bind({ resolveDefaultBindingMap: () => ({}) });
  assert.strictEqual(hooks.isBound(), true);
  hooks.bind(null);
  assert.strictEqual(hooks.isBound(), false);
  assert.throws(() => hooks.defaultBindingMap('x'), /未装配/);
});

test('零 IO 零 require：D3 纯净（domain-direction 不涨的前提）', () => {
  const src = require('fs').readFileSync(require.resolve('./modelRegistryHooks'), 'utf8');
  assert.ok(!/require\s*\(/.test(src), '钩子不该有任何 require');
  assert.ok(!/process\.env/.test(src), '钩子不该读 env');
  assert.ok(!/fs\.|path\./.test(src), '钩子不该碰 IO');
});
