'use strict';

/**
 * intentGate.teachingStrict.test.js — strict teaching intent (node:test).
 *
 * Bug (T-046, user-reported): "我格式化了你电脑刚还原了数据怎么保证以后更好的使用"
 * — a question asking for advice — was captured by the teaching-intent gate
 * because 以后 matched TEACH_PREFERENCE_RE mid-sentence, while the interrogative
 * guard only vetoes sentence-final question forms (？/吗/呢/吧 or a trailing
 * 怎么办/如何). The user got "识别到这是一条教学(记忆账本)，但当前没有激活的同伴
 * 可记入" instead of an answer.
 *
 * Fix: KHY_TEACHING_INTENT_STRICT (default on) —
 *   - advice-seeking questions (interrogative word + action verb, no teaching
 *     marker, no strong constraint) are NOT teaching input;
 *   - an explicit companion-directed marker ("教它：…" / "给它记账") IS teaching
 *     even without a preference keyword;
 *   - off → the keyword table judges exactly as it did before this gate.
 *
 * Hard constraints pinned alongside: genuine declarative teaches ("以后回答都用中文",
 * "绝不要问我为什么", persona statements, task-verb requests) keep their judgment.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const {
  detectTeaching,
  isAdviceSeekingQuestion,
} = require('../../src/services/intentGate');

const GATE = 'KHY_TEACHING_INTENT_STRICT';
const saved = process.env[GATE];

/** detectTeaching with the gate unset (default on). */
const strict = (t) => {
  delete process.env[GATE];
  return detectTeaching(t);
};

/** detectTeaching with the gate forced off (pre-gate keyword table). */
const legacy = (t) => {
  process.env[GATE] = 'off';
  const d = detectTeaching(t);
  if (saved === undefined) {
    delete process.env[GATE];
  } else {
    process.env[GATE] = saved;
  }
  return d;
};

const USER_MESSAGE = '我格式化了你电脑刚还原了数据怎么保证以后更好的使用';

describe('detectTeaching — strict intent (T-046 advice-question misfire)', () => {
  test('the reported advice question is not teaching', () => {
    for (const t of [
      USER_MESSAGE,
      '怎么保证以后更好的使用',
      '电脑还原了，以后如何避免再次丢数据',
      '怎样才能更好地使用这台电脑',
    ]) {
      assert.equal(
        strict(t).isTeaching,
        false,
        `should route to chat (not teaching): ${t}`
      );
    }
  });

  test('explicit teaching markers are still teaching', () => {
    for (const t of [
      '教它：我喜欢简洁的回答',
      '记住这个偏好',
      '给它记账：今天学了 git rebase',
      '训练它：回答前先自查',
    ]) {
      const d = strict(t);
      assert.equal(d.isTeaching, true, `should be teaching: ${t}`);
      assert.equal(d.target, 'memory', `${t} → target ${d.target} != memory`);
    }
  });

  test('a teaching marker outranks question form in the same message', () => {
    assert.equal(strict('教它：以后怎么提高回复速度').isTeaching, true);
    assert.equal(strict('记住：以后怎么回答都行').isTeaching, true);
  });

  test('genuine declarative teaches are not over-excluded', () => {
    assert.equal(strict('以后回答都用中文').target, 'memory');
    assert.equal(strict('请记住：我喜欢简洁').isTeaching, true);
    assert.equal(strict('from now on use TypeScript').target, 'memory');
    assert.equal(strict('绝不要问我为什么').target, 'principles');
    assert.equal(strict('你叫小爱同学').target, 'persona');
    assert.equal(strict('帮我写一个脚本，以后每天跑一次').isTeaching, false);
    assert.equal(strict('你是小米开发的模型吗').isTeaching, false);
    assert.equal(strict('').isTeaching, false);
  });

  test('gate off reproduces the pre-gate judgment table', () => {
    // today's behavior: 以后 → memory (the misfire being fixed)
    const d = legacy(USER_MESSAGE);
    assert.equal(d.isTeaching, true);
    assert.equal(d.target, 'memory');
    // today's behavior: no keyword match → not teaching
    assert.equal(legacy('教它：我喜欢简洁的回答').isTeaching, false);
    // unchanged pins
    assert.equal(legacy('以后回答都用中文').target, 'memory');
    assert.equal(legacy('记住这个偏好').isTeaching, true);
    assert.equal(legacy('绝不要问我为什么').isTeaching, true);
    assert.equal(legacy('你叫小爱同学').target, 'persona');
    assert.equal(legacy('帮我写一个登录页面').isTeaching, false);
  });
});

describe('isAdviceSeekingQuestion — direct unit behavior', () => {
  test('true for interrogative word + action verb', () => {
    assert.equal(isAdviceSeekingQuestion('怎么保证以后更好的使用'), true);
    assert.equal(isAdviceSeekingQuestion('如何才能避免数据丢失'), true);
    assert.equal(isAdviceSeekingQuestion(USER_MESSAGE), true);
  });

  test('false when a marker or strong constraint anchors the message', () => {
    assert.equal(isAdviceSeekingQuestion('教它：以后怎么提高回复速度'), false);
    assert.equal(isAdviceSeekingQuestion('记住：以后怎么回答都行'), false);
    assert.equal(isAdviceSeekingQuestion('绝不要问我为什么'), false);
    assert.equal(isAdviceSeekingQuestion('以后不允许泄露密钥'), false);
  });

  test('false for plain directives and empty input', () => {
    assert.equal(isAdviceSeekingQuestion('以后回答都用中文'), false);
    assert.equal(isAdviceSeekingQuestion(''), false);
  });
});
