'use strict';

/**
 * autoPreferredModel.test.js — auto 档不得丢弃显式钉选的模型。
 *
 * 2026-12-15 现场：.env 写 GATEWAY_PREFERRED_ADAPTER=auto +
 * GATEWAY_PREFERRED_MODEL=opencode-zen:longcat-2.5-preview-free，实际请求
 * 却是 api 适配器的静态默认模型（mimo-v2.6-flash-free）。旧 autoSelectModel
 * 在 preferred === 'auto' 时直接跳过步骤 1，钉选模型被静默丢弃。这里锁定：
 *   - provider:model / api:pool:model → api 适配器，模型串原样保留（由 apiAdapter 解析池）；
 *   - 已知适配器前缀（claude:…）→ 该适配器 + 裸模型 id；
 *   - 裸模型名不劫持既有 auto 选路。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const gateway = require('../../src/services/gateway/aiGateway');

test('auto + 池模型钉选 → api 适配器，且模型串不被剥掉', () => {
  const r = gateway.autoSelectModel('conversation', {
    preferredModel: 'commandcode:deepseek/deepseek-v4.1-flash',
  });
  assert.equal(r.adapter, 'api');
  assert.equal(r.model, 'commandcode:deepseek/deepseek-v4.1-flash');
  assert.equal(r.reason, 'preferred_model_pool');
});

test('auto + 三段式 api:pool:model → api 适配器（api: 前缀由适配器层剥离）', () => {
  const r = gateway.autoSelectModel('conversation', {
    preferredModel: 'api:commandcode:deepseek/deepseek-v4.1-flash',
  });
  assert.equal(r.adapter, 'api');
  assert.equal(r.model, 'commandcode:deepseek/deepseek-v4.1-flash');
  assert.equal(r.reason, 'preferred_model_adapter');
});

test('auto + 已知适配器前缀 → 该适配器 + 裸模型 id', () => {
  const r = gateway.autoSelectModel('conversation', {
    preferredModel: 'claude:claude-sonnet-4-6',
  });
  assert.equal(r.adapter, 'claude');
  assert.equal(r.model, 'claude-sonnet-4-6');
  assert.equal(r.reason, 'preferred_model_adapter');
});

test('裸模型名不得被静默丢弃（交给 api 原样携带，不再落健康排序默认模型）', () => {
  // 2026-12-15 现场：用户选 muse-ember-1.1-free，auto 返回 priority_order
  // （model=null），实际请求 commandcode:deepseek/deepseek-v4.1-flash。
  // 裸名没有通道前缀不是「没有选择」——必须原样交给 api，由多池按模型匹配选池。
  const r = gateway.autoSelectModel('conversation', { preferredModel: 'glm-5.3' });
  assert.equal(r.adapter, 'api');
  assert.equal(r.model, 'glm-5.3');
  assert.equal(r.reason, 'preferred_model_bare');
});

test('裸模型名命中路由表 → 用路由表的目标 adapter/model', () => {
  const prev = process.env.GATEWAY_MODEL_ROUTE_MAP;
  process.env.GATEWAY_MODEL_ROUTE_MAP = JSON.stringify({
    'muse-ember-1.1-free': {
      target: 'api:opencode-zen:muse-ember-1.1-free',
      strict: true,
    },
  });
  try {
    const r = gateway.autoSelectModel('conversation', {
      preferredModel: 'muse-ember-1.1-free',
    });
    assert.equal(r.adapter, 'api');
    assert.equal(r.model, 'opencode-zen:muse-ember-1.1-free');
    assert.equal(r.reason, 'preferred_model_route');
  } finally {
    if (prev === undefined) delete process.env.GATEWAY_MODEL_ROUTE_MAP;
    else process.env.GATEWAY_MODEL_ROUTE_MAP = prev;
  }
});
