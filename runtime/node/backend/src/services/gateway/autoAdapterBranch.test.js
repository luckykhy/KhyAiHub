'use strict';

/**
 * autoAdapterBranch.test.js — god-file 抽取后的行为特征锁。
 *
 * 该函数是从 aiGatewayGenerateMethod 里逐字节搬出的 auto 选型分支(R2b 合规):
 * 只把 `this` 换成注入的 gateway。下面钉住三件在边界上最容易搬坏的事:
 *   ① auto 头名不是 relay → 模型写入 options、渠道提到最前、协议提示锁定该渠道;
 *   ② 头名是 relay → 三者都不动(旧语义:relay 只兜底,不接管路由);
 *   ③ 选型自身抛错 → 原样抛给调用方(不被内部任何 catch 吞掉)。
 *
 * 路由观测块在本测试里关掉(KHY_AUTO_MODEL_HEALTH_AWARE=0),避免写真实遥测文件;
 * 它的行为由 autoModelRouting.* 的专测覆盖。
 */

const test = require('node:test');
const assert = require('node:assert');
const { runAutoAdapterBranch } = require('./autoAdapterBranch');

function withHealthAwareOff(fn) {
  const prev = process.env.KHY_AUTO_MODEL_HEALTH_AWARE;
  process.env.KHY_AUTO_MODEL_HEALTH_AWARE = '0';
  try {
    return fn();
  } finally {
    if (prev === undefined) {
      delete process.env.KHY_AUTO_MODEL_HEALTH_AWARE;
    } else {
      process.env.KHY_AUTO_MODEL_HEALTH_AWARE = prev;
    }
  }
}

test('auto 头名接管:写模型、提到最前、锁协议渠道', () => {
  withHealthAwareOff(() => {
    const a = { key: 'a', enabled: true, available: true };
    const b = { key: 'b', enabled: true, available: true };
    const gateway = { autoSelectModel: () => ({ adapter: 'b', model: 'm-b' }) };
    const r = runAutoAdapterBranch({
      gateway,
      options: { taskType: 'conversation' },
      prompt: 'hi',
      hasImageInput: false,
      emitStatus: () => {},
      orderedAdapters: [a, b],
      taskType: 'conversation',
    });
    assert.strictEqual(r.options.model, 'm-b');
    assert.deepStrictEqual(
      r.orderedAdapters.map((x) => x.key),
      ['b', 'a']
    );
    assert.strictEqual(r.protocolHintLockedAdapter, 'b');
    assert.strictEqual(r.rerankMode, null);
    assert.strictEqual(r.rerankCapability, null);
    assert.strictEqual(r.rerankRequiredContextTokens, undefined);
  });
});

test('relay 头名不接管:模型/顺序/协议锁均不变', () => {
  withHealthAwareOff(() => {
    const a = { key: 'a', enabled: true, available: true };
    const b = { key: 'b', enabled: true, available: true };
    const gateway = { autoSelectModel: () => ({ adapter: 'relay', model: 'relay-m' }) };
    const r = runAutoAdapterBranch({
      gateway,
      options: { taskType: 'conversation', model: 'keep-me' },
      prompt: 'hi',
      hasImageInput: false,
      emitStatus: () => {},
      orderedAdapters: [a, b],
      taskType: 'conversation',
    });
    assert.strictEqual(r.options.model, 'keep-me');
    assert.deepStrictEqual(
      r.orderedAdapters.map((x) => x.key),
      ['a', 'b']
    );
    assert.strictEqual(r.protocolHintLockedAdapter, '');
  });
});

test('选型抛错原样抛出,不被吞', () => {
  withHealthAwareOff(() => {
    const gateway = {
      autoSelectModel: () => {
        throw new Error('selector-boom');
      },
    };
    assert.throws(
      () =>
        runAutoAdapterBranch({
          gateway,
          options: { taskType: 'conversation' },
          prompt: 'hi',
          hasImageInput: false,
          emitStatus: () => {},
          orderedAdapters: [],
          taskType: 'conversation',
        }),
      /selector-boom/
    );
  });
});
