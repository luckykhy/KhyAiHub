'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { displayModelName, parseDisplayModel, resolveModelSource } = require('../../../../../../terminal/src/cli/displayModelName');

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

// 2026-12-14：钉选 commandcode 智能体时上下文写成「API 云端服务」，实际回复体是
// [delegation_denied] 通道: commandcode —— activeAdapter 是上一轮成功通道，不能当
// 本轮来源。下面第一条就是那次现场。
test('resolveModelSource：钉选优先于 activeAdapter（API 云端服务 误标现场）', () => {
  assert.equal(
    resolveModelSource('stealth/crux-alpha:free', {
      preferredAdapter: 'commandcode',
      activeAdapter: 'API 云端服务',
      provider: 'OpenCode',
    }),
    'commandcode'
  );
});

test('resolveModelSource：模型 id 自带前缀时以它为准', () => {
  assert.equal(
    resolveModelSource('api:commandcode-free:stealth/crux-alpha:free', {
      preferredAdapter: 'commandcode',
      activeAdapter: 'API 云端服务',
    }),
    'commandcode-free'
  );
  assert.equal(resolveModelSource('opencode-zen:longcat-2.5-preview-free', {}), 'opencode-zen');
});

test("resolveModelSource：'auto' 是策略不是通道，不能当来源", () => {
  assert.equal(
    resolveModelSource('hy4-flash-free', { preferredAdapter: 'auto', activeAdapter: 'API 云端服务' }),
    'API 云端服务'
  );
  assert.equal(resolveModelSource('hy4-flash-free', { preferredAdapter: ' AUTO ' }), '');
});

test('resolveModelSource：无钉选时退回 active，再退 provider，都没有则空串', () => {
  assert.equal(resolveModelSource('hy4-flash-free', { activeAdapter: 'opencode' }), 'opencode');
  assert.equal(resolveModelSource('hy4-flash-free', { provider: 'OpenCode' }), 'OpenCode');
  assert.equal(resolveModelSource('hy4-flash-free', {}), '');
  assert.equal(resolveModelSource('', { preferredAdapter: 'commandcode' }), 'commandcode');
  // 空串 / 非串不抛，按缺省处理。
  assert.equal(resolveModelSource(null, { preferredAdapter: '', activeAdapter: null }), '');
});
