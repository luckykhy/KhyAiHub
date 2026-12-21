'use strict';

/**
 * poolModelCatalog.test.js — 池 ↔ 模型归属预校验（P0）的纯决策回归。
 *
 * 现场：`cc_switch_c_222383dba8:tierflow`（Vectide 池）被发给上游，返回
 * 400 Model is unavailable，然后继续级联掩盖配置错误。
 *
 * 规则：只有「在别的池被明确登记过、却不在目标池登记」的模型才判跨池错配；
 * 全局未知模型放行（custom_providers 是精选子集，不能当不存在判据）。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { decidePoolModel } = require('../../src/services/gateway/poolModelCatalog');

const CATALOG = {
  models: ['glm-5.3', 'mimo-v2.6-flash', 'deepseek-v4.1-flash-1017'],
  protocol: 'openai',
  enforced: true,
  sources: ['cc_switch_card'],
};

function globalIndex(entries) {
  return new Map(Object.entries(entries).map(([k, v]) => [k, new Set(v)]));
}

const GLOBAL = globalIndex({
  tierflow: ['tierflow'],
  tierflow_pro: ['tierflow'],
  'deepseek/deepseek-v4.1-flash': ['commandcode'],
  'claude-sonnet-4-6': ['anthropic'],
});

test('池内已登记模型 → 放行', () => {
  const v = decidePoolModel(CATALOG, GLOBAL, 'glm-5.3');
  assert.equal(v.ok, true);
  assert.equal(v.enforced, true);
});

test('别的池明确登记、目标池没有 → 拒绝为 model_not_found', () => {
  const v = decidePoolModel(CATALOG, GLOBAL, 'tierflow');
  assert.equal(v.ok, false);
  assert.equal(v.enforced, true);
  assert.equal(v.issue, 'not_in_catalog');
  assert.equal(v.errorType, 'model_not_found');
  assert.match(v.message || '', /不在池/);
});

test('全局未知模型 → 放行（不误杀新模型/精选子集外的模型）', () => {
  const v = decidePoolModel(CATALOG, GLOBAL, 'brand-new-model-2027');
  assert.equal(v.ok, true);
  assert.equal(v.enforced, false);
});

test('动态免费池（enforced=false）→ 放行', () => {
  const dynamic = { ...CATALOG, enforced: false };
  const v = decidePoolModel(dynamic, GLOBAL, 'tierflow');
  assert.equal(v.ok, true);
  assert.equal(v.enforced, false);
});

test('协议冲突 + 跨池已知 → protocol_mismatch', () => {
  const anthropicGlobal = globalIndex({ 'claude-sonnet-4-6': ['anthropic'] });
  const v = decidePoolModel(CATALOG, anthropicGlobal, 'claude-sonnet-4-6');
  assert.equal(v.ok, false);
  assert.equal(v.issue, 'protocol_mismatch');
  assert.match(v.message || '', /协议/);
});

test('空目录/空模型 → 不检查、放行', () => {
  assert.equal(decidePoolModel(null, GLOBAL, 'tierflow').checked, false);
  assert.equal(decidePoolModel(CATALOG, GLOBAL, '').checked, false);
});

test('大小写/空白不敏感', () => {
  const v = decidePoolModel(CATALOG, GLOBAL, '  GLM-5.3  ');
  assert.equal(v.ok, true);
});
