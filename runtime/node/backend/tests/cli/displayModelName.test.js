'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { displayModelName, parseDisplayModel } = require('../../src/cli/displayModelName');

test('三种写法收敛到同一个裸名', () => {
  const expected = 'mimo-v2.6-flash-free';
  assert.equal(displayModelName('opencode/mimo-v2.6-flash-free'), expected);
  assert.equal(displayModelName('opencode-zen:mimo-v2.6-flash-free'), expected);
  assert.equal(displayModelName('api:opencode-zen:mimo-v2.6-flash-free'), expected);
  assert.equal(displayModelName(expected), expected);
});

test('保留大小写：显示名不是能力缓存键', () => {
  assert.equal(displayModelName('opencode-zen:MiMo-V2.6-Flash'), 'MiMo-V2.6-Flash');
  assert.equal(displayModelName('api:agnes:Agnes-2.5-Flash'), 'Agnes-2.5-Flash');
});

test('覆盖截图里的 longcat / minimax 两轮', () => {
  assert.equal(displayModelName('opencode-zen:longcat-2.5-preview-free'), 'longcat-2.5-preview-free');
  assert.equal(displayModelName('opencode-zen:minimax-m3.1-flash-free'), 'minimax-m3.1-flash-free');
  assert.equal(displayModelName('minimax-m3.1-flash-free'), 'minimax-m3.1-flash-free');
});

test('ollama 风格冒号标签整体保留，不塌成尺寸', () => {
  assert.equal(displayModelName('llama3:8b'), 'llama3:8b');
  assert.equal(displayModelName('qwen:7b'), 'qwen:7b');
  assert.equal(displayModelName('ollama:llama3:8b'), 'llama3:8b');
});

test('拆出来源：上下文与选择器共享同一裸名、来源单独成列', () => {
  assert.deepStrictEqual(parseDisplayModel('opencode-zen:mimo-v2.6-flash-free'), {
    name: 'mimo-v2.6-flash-free',
    source: 'opencode-zen',
  });
  assert.deepStrictEqual(parseDisplayModel('opencode/mimo-v2.6-flash-free'), {
    name: 'mimo-v2.6-flash-free',
    source: 'opencode',
  });
  // 三段式取中间的 pool，不是最外层的 api。
  assert.deepStrictEqual(parseDisplayModel('api:opencode-zen:mimo-v2.6-flash-free'), {
    name: 'mimo-v2.6-flash-free',
    source: 'opencode-zen',
  });
  // 选择器给的是裸名：来源为空，不让 modelSource 反过来污染 model。
  assert.deepStrictEqual(parseDisplayModel('hy4-flash-free'), {
    name: 'hy4-flash-free',
    source: '',
  });
});

test('llama3:8b 不产生来源', () => {
  assert.deepStrictEqual(parseDisplayModel('llama3:8b'), { name: 'llama3:8b', source: '' });
  assert.deepStrictEqual(parseDisplayModel(''), { name: '', source: '' });
  assert.deepStrictEqual(parseDisplayModel(null), { name: '', source: '' });
});

test('空与非字符串安全', () => {
  assert.equal(displayModelName(''), '');
  assert.equal(displayModelName('   '), '');
  assert.equal(displayModelName(null), '');
  assert.equal(displayModelName(undefined), '');
  assert.equal(displayModelName(42), '');
});
