'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { detectTestPhrase, normalizePhrase } = require('./testPhrases');

test('整句测试用语命中 strong，真实工作句只 weak/none', () => {
  assert.equal(detectTestPhrase('你好').level, 'strong');
  assert.equal(detectTestPhrase('  只回复两个字：收到 ').level, 'strong');
  assert.equal(detectTestPhrase('API 是否正常？').level, 'strong');
  assert.equal(detectTestPhrase('你好，帮我改一下登录页').level, 'weak');
  assert.equal(detectTestPhrase('把端口改成 8080').level, 'none');
});

test('归一化去空白与标点，不做包含匹配', () => {
  assert.equal(normalizePhrase(' 　Hello，世界！ '), 'hello世界');
});

test('CLI 参数（--model …）不参与整句匹配', () => {
  assert.equal(
    detectTestPhrase('只回复两个字：收到 --model api/api:deepseek/deepseek-v4').level,
    'strong',
  );
});
