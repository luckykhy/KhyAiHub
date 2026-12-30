'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { matchProcedure } = require('../../src/services/procedureCatalog');

describe('procedureCatalog source routing', () => {
  test('local evidence requests do not receive the web-research SOP', () => {
    for (const text of [
      '读取 README.md，总结安装参数',
      '查一下这个报错',
      '搜索本地代码里的入口',
      '查看项目里的配置',
    ]) {
      assert.equal(matchProcedure(text), null, text);
    }
  });

  test('explicit web research still receives the web-research SOP', () => {
    const proc = matchProcedure('查一下 OpenAI Responses API 的重试参数文档');
    assert.equal(proc?.id, 'web-research');
    assert.equal(
      matchProcedure('联网查一下这个报错')?.id,
      'web-research',
      'explicit web intent wins over local error wording',
    );
  });

  test('an explicit web tool signal wins over local text', () => {
    const proc = matchProcedure({ text: '查一下这个报错', toolName: 'WebSearch' });
    assert.equal(proc?.id, 'web-research');
  });
});
