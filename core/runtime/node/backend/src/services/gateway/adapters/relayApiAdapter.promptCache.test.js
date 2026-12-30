'use strict';
// relayApiAdapter.promptCache.test.js — relay 通道的 prompt 缓存断点（P1）。
// Run: node --require ./tests/nodeTestEnvPin.cjs --test src/services/gateway/adapters/relayApiAdapter.promptCache.test.js
//
// 为什么补在 relay：claudeAdapter 早就在 stable-prefix 模式打 cache_control，
// 而 relay / DeepSeek anthropic 端点这条路径此前完全没有断点。默认只对官方
// Anthropic 端点生效，避免中转商 400 unknown field。

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { _applyPromptCacheBreakpoints } = require('./relayApiAdapter');

function withEnv(value, fn) {
  const prev = process.env.KHY_PROMPT_CACHE;
  if (value === undefined) {
    delete process.env.KHY_PROMPT_CACHE;
  } else {
    process.env.KHY_PROMPT_CACHE = value;
  }
  try {
    return fn();
  } finally {
    if (prev === undefined) {
      delete process.env.KHY_PROMPT_CACHE;
    } else {
      process.env.KHY_PROMPT_CACHE = prev;
    }
  }
}

function body() {
  return {
    system: 'You are a test assistant.',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [
      { name: 'read', input_schema: { type: 'object' } },
      { name: 'write', input_schema: { type: 'object' } },
    ],
  };
}

test('官方 Anthropic 端点默认打点：system 末块 + tools 末项', () => {
  withEnv(undefined, () => {
    const b = body();
    const applied = _applyPromptCacheBreakpoints(b, 'https://api.anthropic.com/v1');
    assert.equal(applied, true);
    assert.ok(Array.isArray(b.system), 'system 字符串应转为 blocks');
    assert.deepEqual(b.system[0].cache_control, { type: 'ephemeral' });
    assert.ok(!b.tools[0].cache_control, '只打最后一个工具（前缀断点）');
    assert.deepEqual(b.tools[1].cache_control, { type: 'ephemeral' });
  });
});

test('非官方端点默认不打（中转商可能 400 unknown field）', () => {
  withEnv(undefined, () => {
    const b = body();
    const applied = _applyPromptCacheBreakpoints(b, 'https://relay.example.com/v1');
    assert.equal(applied, false);
    assert.equal(typeof b.system, 'string');
    assert.ok(!b.tools[1].cache_control);
  });
});

test('KHY_PROMPT_CACHE=1 对任意 anthropic 端点强制开', () => {
  withEnv('1', () => {
    const b = body();
    assert.equal(_applyPromptCacheBreakpoints(b, 'https://relay.example.com/v1'), true);
    assert.deepEqual(b.tools[1].cache_control, { type: 'ephemeral' });
  });
});

test('KHY_PROMPT_CACHE=0 关闭（官方端点也不打）', () => {
  withEnv('0', () => {
    const b = body();
    assert.equal(_applyPromptCacheBreakpoints(b, 'https://api.anthropic.com/v1'), false);
    assert.equal(typeof b.system, 'string');
  });
});

test('已存在的 cache_control 不重复打', () => {
  withEnv('1', () => {
    const b = body();
    b.system = [{ type: 'text', text: 'x', cache_control: { type: 'ephemeral' } }];
    b.tools[1] = { ...b.tools[1], cache_control: { type: 'ephemeral' } };
    assert.equal(_applyPromptCacheBreakpoints(b, 'https://api.anthropic.com/v1'), false);
  });
});

test('无 system / 无 tools 时 fail-soft', () => {
  withEnv('1', () => {
    assert.equal(_applyPromptCacheBreakpoints(null, 'https://api.anthropic.com/v1'), false);
    assert.equal(_applyPromptCacheBreakpoints({}, 'https://api.anthropic.com/v1'), false);
  });
});
