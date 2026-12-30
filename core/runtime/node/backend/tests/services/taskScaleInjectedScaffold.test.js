'use strict';
/**
 * taskScaleInjectedScaffold.test.js — 行首的系统注入旁注不改变任务规模。
 *
 * 探针复现(2026-12-05):`resolveTaskScale('最近26级有什么校招吗')` → small;前面加上
 * 176 字的「[SYSTEM] 重复请求识别:…」旁注后 → large(按长度判),于是简单问答会被当成
 * 复杂任务去注入拆解指令。旁注是给模型看的,规模只该看用户原话。
 */
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { resolveTaskScale } = require('../../src/services/taskScale');
const rounds = require('../../src/services/repeatedPromptRounds');

const ASK = '最近26级有什么校招吗';

describe('resolveTaskScale — a leading injected note does not change the scale', () => {
  test('a one-line question stays small with a round hint in front of it', () => {
    const hinted = `${rounds.buildRoundHint(2, {})}\n\n${ASK}`;
    assert.ok(hinted.length > 150, 'the hint is long enough to trip the length rule on its own');
    assert.equal(resolveTaskScale(ASK), 'small');
    assert.equal(resolveTaskScale(hinted), 'small');
  });

  test('other leading [SYSTEM] notes are ignored the same way, stacked included', () => {
    assert.equal(resolveTaskScale('[SYSTEM] note for the model only\n\n讲个笑话'), 'small');
    assert.equal(resolveTaskScale('[SYSTEM] a\n\n[SYSTEM] b\n\n你好'), 'small');
  });

  test('the user\'s own words still decide once the note is gone', () => {
    assert.equal(resolveTaskScale('[SYSTEM] note\n\n全量重构整个项目并迁移所有模块'), 'large');
    assert.equal(resolveTaskScale('[SYSTEM] note\n\n修复登录接口的空指针并补测试'), 'normal');
  });

  test('the explicit override still wins', () => {
    assert.equal(resolveTaskScale('[SYSTEM] note\n\n讲个笑话', { taskScale: 'large' }), 'large');
  });

  test('text that merely mentions [SYSTEM] further in is not touched', () => {
    assert.equal(resolveTaskScale('请解释 [SYSTEM] 这个标记的作用并更新文档'), 'normal');
  });
});
