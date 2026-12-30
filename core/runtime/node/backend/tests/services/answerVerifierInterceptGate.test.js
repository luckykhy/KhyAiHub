'use strict';

/**
 * answerVerifierInterceptGate.test.js — T-021 门控 KHY_VERIFY_INTERCEPT 双方言镜像
 * (jest 侧)。
 *
 * node:test 主套件 tests/answerVerifier.intercept.test.js 锁全部行为;本镜像按仓库
 * 门控类双方言惯例,专注**门控两态**的最小闭环:
 *   ① 默认开 → 硬失败产出 ⚠ 警告块(数学散文/groundTruth 算式/deterministicFacts
 *      单位换算/factualClaimChecker DEFINITE 四档各至少一形);
 *   ② 仅显式 0/false/off/no 关;1/true/on/yes/空串 → 开;
 *   ③ 门关 → 警告块为 null,但末尾注记仍产出(审计痕迹不消失,两缝据此逐字节回退
 *      今日 APPEND 行为);
 *   ④ 软信号(confidenceSpotCheck 类、非 definite 的 factual finding)任何门态都不拦截。
 */

const av = require('../../src/services/answerVerifier');

const HARD_ARITH = { arithmetic: [{ expr: '6*7', stated: '41', exact: '42' }] };
const HARD_UNIT = { answer: '5 千米 = 500 米。' };
const HARD_FACT = {
  factualDefinite: [
    {
      kind: 'citation',
      status: 'unverified',
      claim: '根据 docs/x.md 的说明',
      target: 'docs/x.md',
      detail: 'd',
      definite: true,
    },
  ],
};
const SOFT = {
  factualDefinite: [
    {
      kind: 'confidence-claim',
      status: 'unbacked',
      claim: '已验证',
      target: '已验证',
      detail: 'd',
    },
    { kind: 'citation', status: 'unverified', claim: '软档', target: 'y', detail: 'd' },
  ],
  math: { falsified: [] },
  arithmetic: [],
};

describe('answerVerifier KHY_VERIFY_INTERCEPT 门控(T-021)', () => {
  test('默认开:四档硬失败各产 ⚠ 警告块', () => {
    // 数学散文档的 math 结果来自 verifyAnswer(接缝同源),再交 buildInterceptWarning 组装。
    const mathV = av.verifyAnswer({ answer: '由 2x-3=7 得 x=2。', actions: false, env: {} });
    expect(
      av.buildInterceptWarning({ answer: '由 2x-3=7 得 x=2。', math: mathV.math, env: {} })
    ).toMatch(/^⚠/);
    expect(av.buildInterceptWarning({ ...HARD_ARITH, env: {} })).toMatch(/^⚠/);
    expect(av.buildInterceptWarning({ ...HARD_UNIT, env: {} })).toMatch(/^⚠/);
    expect(av.buildInterceptWarning({ ...HARD_FACT, env: {} })).toMatch(/^⚠/);
  });

  test('仅显式 0/false/off/no 关;其余值(含空串)按开处理', () => {
    for (const v of ['0', 'false', 'off', 'no', 'OFF', 'False']) {
      expect(
        av.buildInterceptWarning({ ...HARD_ARITH, env: { KHY_VERIFY_INTERCEPT: v } })
      ).toBeNull();
    }
    for (const v of ['1', 'true', 'on', 'yes', '']) {
      expect(av.buildInterceptWarning({ ...HARD_ARITH, env: { KHY_VERIFY_INTERCEPT: v } })).toMatch(
        /^⚠/
      );
    }
  });

  test('门关 → verifyAnswer.intercept 为 null,但末尾注记仍产出(审计痕迹保留)', () => {
    const v = av.verifyAnswer({
      answer: '由 2x-3=7 得 x=2。',
      actions: false,
      env: { KHY_VERIFY_INTERCEPT: 'off' },
    });
    expect(v.intercept).toBeNull();
    expect(v.note).toMatch(av.VERIFY_MARKER);
    expect(v.note).toMatch(/不满足该方程/);
  });

  test('门开 → 硬失败时 intercept 字段带 block 与 tiers', () => {
    const v = av.verifyAnswer({ answer: '由 2x-3=7 得 x=2。', actions: false, env: {} });
    expect(v.intercept).not.toBeNull();
    expect(v.intercept.block.startsWith('⚠')).toBe(true);
    expect(v.intercept.tiers).toEqual(['math-prose']);
    expect(v.intercept.block).toMatch(/唯一解是 x=5/);
  });

  test('软信号任何门态都不拦截(防误报扰民)', () => {
    expect(av.buildInterceptWarning({ ...SOFT, env: {} })).toBeNull();
    expect(av.buildInterceptWarning({ ...SOFT, env: { KHY_VERIFY_INTERCEPT: '0' } })).toBeNull();
  });

  test('门关 → 单位换算档(仅存于拦截的新检查)不跑', () => {
    expect(
      av.verifyUnitConversionClaims('5 千米 = 500 米。', { KHY_VERIFY_INTERCEPT: '0' })
    ).toEqual([]);
    expect(
      av.buildInterceptWarning({ ...HARD_UNIT, env: { KHY_VERIFY_INTERCEPT: '0' } })
    ).toBeNull();
  });

  test('单位换算档护栏:正确/非终止小数/代码块/data 量纲均不报', () => {
    expect(av.buildInterceptWarning({ answer: '5 千米 = 5000 米。', env: {} })).toBeNull();
    expect(av.buildInterceptWarning({ answer: '100 华氏度 = 37.7 摄氏度。', env: {} })).toBeNull();
    expect(
      av.buildInterceptWarning({ answer: '示例:\n```text\n5 千米 = 500 米\n```', env: {} })
    ).toBeNull();
    expect(av.buildInterceptWarning({ answer: '1 KB = 1024 字节。', env: {} })).toBeNull();
  });

  test('factual DEFINITE 点名声称;块通道(khy-check)证伪不升级为拦截', () => {
    const b = av.buildInterceptWarning({ ...HARD_FACT, env: {} });
    expect(b).toMatch(/引用不存在:「根据 docs\/x\.md 的说明」/);
    expect(b).toMatch(/docs\/x\.md 在仓库核对基准内未找到/);
    const block = av.verifyAnswer({
      answer: ['```khy-check', 'vars: x=2', 'eq: 2*x-3=7', '```'].join('\n'),
      actions: false,
      env: {},
    });
    expect(block.math.falsified.length).toBeGreaterThanOrEqual(1);
    expect(block.intercept).toBeNull();
    expect(block.note).toMatch(av.VERIFY_MARKER);
  });
});
