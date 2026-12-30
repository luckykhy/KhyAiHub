'use strict';

/**
 * toolOutput.test.js — 锁住 _getActiveModelContextWindow 的修复。
 *
 * 修复前它读 `getActiveAdapterInfo()` / `getModelInfo()` —— 网关里没有这两个方法，
 * 函数恒返回 0，Auto 模式的压缩预算因此落到 128k 兜底（选了 1M 窗口的模型也按 128k 压缩）。
 * 现在活动模型从 `getActiveAdapter().activeModel` 取、窗口从 `getModelContextWindow` 取。
 */

const test = require('node:test');
const assert = require('node:assert');

const { register } = require('../../serviceRegistry');
const { _getActiveModelContextWindow } = require('./toolOutput');

test('活动模型 → 适配器实测窗口', () => {
  register('aiGateway', () => ({
    getActiveAdapter: () => ({ activeModel: 'claude-opus-5-5', key: 'claude' }),
    getModelContextWindow: (m) => (m === 'claude-opus-5-5' ? 1000000 : 0),
  }));
  assert.strictEqual(_getActiveModelContextWindow(), 1000000);
});

test('没有活动模型时退回状态对象自带字段', () => {
  register('aiGateway', () => ({
    getActiveAdapter: () => ({ contextWindow: 200000 }),
  }));
  assert.strictEqual(_getActiveModelContextWindow(), 200000);
});

test('调用方已给窗口 → 原样返回,不依赖网关', () => {
  register('aiGateway', () => {
    throw new Error('should not be consulted');
  });
  assert.strictEqual(_getActiveModelContextWindow(200000), 200000);
});

test('网关缺失 / 抛错 / 全未知 → 0（绝不抛）', () => {
  register('aiGateway', () => {
    throw new Error('boom');
  });
  assert.strictEqual(_getActiveModelContextWindow(), 0);

  register('aiGateway', () => ({
    getActiveAdapter: () => {
      throw new Error('no adapter');
    },
  }));
  assert.strictEqual(_getActiveModelContextWindow(), 0);

  register('aiGateway', () => ({ getActiveAdapter: () => ({}) }));
  assert.strictEqual(_getActiveModelContextWindow(), 0);
});
