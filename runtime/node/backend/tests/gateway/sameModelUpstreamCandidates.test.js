'use strict';

/**
 * sameModelUpstreamCandidates — 同模型多上游择优排序(纯叶子)。
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const {
  rankCandidates,
  isEnabled,
  ENV_NAME,
} = require('../../src/services/gateway/sameModelUpstreamCandidates');

const cand = (poolId, extra = {}) => ({ poolId, cardId: `card-${poolId}`, ...extra });

describe('sameModelUpstreamCandidates · 排序', () => {
  test('硬健康坏的候选垫底但保留', () => {
    const out = rankCandidates([cand('a'), cand('b'), cand('c')], {
      statusOf: (c) => (c.poolId === 'a' ? 'broken' : 'ok'),
    });
    assert.deepEqual(out.map((c) => c.poolId), ['b', 'c', 'a']);
    assert.equal(out.length, 3, '坏候选不得被删除（全坏时仍要能试）');
  });

  test('无失败史优先：刚恢复的候选排干净候选之后', () => {
    const out = rankCandidates([cand('recovered'), cand('clean')], {
      healthPenaltyOf: (c) => (c.poolId === 'recovered' ? 0.9 : 0),
    });
    assert.deepEqual(out.map((c) => c.poolId), ['clean', 'recovered']);
  });

  test('延迟低者优先，无样本按中性垫底', () => {
    const out = rankCandidates([cand('nosample'), cand('slow'), cand('fast')], {
      latencyOf: (c) =>
        c.poolId === 'fast' ? { emaMs: 800 } : c.poolId === 'slow' ? { emaMs: 6000 } : { emaMs: null },
    });
    assert.deepEqual(out.map((c) => c.poolId), ['fast', 'slow', 'nosample']);
  });

  test('全并列时用户当前池排第一', () => {
    const out = rankCandidates([cand('a'), cand('mine'), cand('c')], { preferPool: 'mine' });
    assert.equal(out[0].poolId, 'mine');
  });

  test('确定性：同输入两次结果一致', () => {
    const input = [cand('a'), cand('b')];
    const o1 = rankCandidates(input, {});
    const o2 = rankCandidates(input, {});
    assert.deepEqual(
      o1.map((c) => c.poolId),
      o2.map((c) => c.poolId)
    );
  });

  test('不改入参', () => {
    const input = [cand('b'), cand('a')];
    const before = input.map((c) => c.poolId);
    rankCandidates(input, { preferPool: 'a' });
    assert.deepEqual(input.map((c) => c.poolId), before);
  });

  test('门关时原序返回', () => {
    assert.equal(isEnabled({ [ENV_NAME]: '0' }), false);
    const input = [cand('z'), cand('a')];
    const out = rankCandidates(input, {
      preferPool: 'a',
      env: { [ENV_NAME]: 'off' },
    });
    assert.deepEqual(out.map((c) => c.poolId), ['z', 'a']);
  });

  test('空输入与异常输入不抛', () => {
    assert.deepEqual(rankCandidates([]), []);
    assert.deepEqual(rankCandidates(null), []);
    assert.doesNotThrow(() =>
      rankCandidates([cand('a'), cand('b')], {
        statusOf: () => {
          throw new Error('boom');
        },
      })
    );
  });
});
