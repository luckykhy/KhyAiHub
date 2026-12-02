'use strict';

/**
 * auxiliaryModelOptions.test.js — 辅助调用推理降档 + 输出帽的 node:test 回归锁(T-042,
 * 第十四批补:叶子已接线但既有套件是 jest 方言,本环境以 node --test 跑,故按仓库
 * node:test 惯例另立一份;jest 方言孪生在 tests/auxiliaryModelOptions.test.js)。
 *
 * 覆盖:门控默认开/显式关返 {}、已知家族取最低推理档(glm/codex/deepseek)、表外模型
 * 不降档(零编造,仍受输出帽)、输出帽 min(5000, 模型上限, 调用方值)、env 旋钮。
 *
 * KHY_DATA_HOME 打临时目录(仓库 node:test 惯例):叶子本身纯函数零 IO,打临时目录
 * 只是兜底防 require 链上任何模块误写真实运行时数据。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');

process.env.KHY_DATA_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aux-model-opts-'));

const leaf = require('../../src/services/auxiliaryModelOptions');

const OFF = { KHY_AUXILIARY_LOW_REASONING: 'off' };
const ON = {};

test('门控:默认开;显式 0/false/off/no → auxiliaryModelOptions 恒 {}', () => {
  assert.equal(leaf.auxiliaryLowReasoningEnabled(ON), true);
  for (const v of ['0', 'false', 'off', 'no']) {
    assert.equal(leaf.auxiliaryLowReasoningEnabled({ KHY_AUXILIARY_LOW_REASONING: v }), false, `v=${v}`);
  }
  // 门关 → 逐字节回退:不带任何键(连 maxOutputTokens 都不出)
  assert.deepEqual(leaf.auxiliaryModelOptions({ model: 'glm-5', callerMaxOutputTokens: 1000, env: OFF }), {});
  assert.deepEqual(leaf.auxiliaryModelOptions({ env: OFF }), {});
});

test('已知家族取最低推理档:glm→minimal、codex→minimal、deepseek→low(含 provider 前缀)', () => {
  assert.equal(leaf.lowestEffortForModel('glm-5'), 'minimal');
  assert.equal(leaf.lowestEffortForModel('gpt-5-codex'), 'minimal');
  assert.equal(leaf.lowestEffortForModel('deepseek-chat'), 'low');
  assert.equal(leaf.lowestEffortForModel('api:glm:glm-4.6'), 'minimal');
  assert.equal(leaf.auxiliaryModelOptions({ model: 'glm-5', env: ON }).reasoningEffort, 'minimal');
  assert.equal(leaf.auxiliaryModelOptions({ model: 'openai/gpt-5-codex', env: ON }).reasoningEffort, 'minimal');
});

test('表外模型不降档(不发 reasoningEffort,零编造),输出帽仍生效', () => {
  for (const model of ['claude-opus-4-8', 'gemini-2.5-flash', 'qwen2.5:7b', 'gpt-4o', 'o4-mini', '']) {
    const out = leaf.auxiliaryModelOptions({ model, env: ON });
    assert.equal('reasoningEffort' in out, false, model);
    assert.equal(out.maxOutputTokens, 5000, model);
  }
  assert.equal(leaf.lowestEffortForModel('claude-opus-4-8'), null);
});

test('输出帽 = min(默认帽 5000, 模型声明上限, 调用方值)', () => {
  // 调用方值 > 帽 → 压到 5000;调用方值 < 帽 → 保留调用方值
  assert.equal(leaf.auxiliaryModelOptions({ model: 'glm-5', callerMaxOutputTokens: 32768, env: ON }).maxOutputTokens, 5000);
  assert.equal(leaf.auxiliaryModelOptions({ model: 'glm-5', callerMaxOutputTokens: 1000, env: ON }).maxOutputTokens, 1000);
  // 模型声明上限(GLM 视觉 1024)更低 → 取 1024;同家族文本模型无上限 → 5000
  assert.equal(leaf.auxiliaryModelOptions({ model: 'glm-4.6v-flash', callerMaxOutputTokens: 4096, env: ON }).maxOutputTokens, 1024);
  assert.equal(leaf.auxiliaryModelOptions({ model: 'glm-4.6', env: ON }).maxOutputTokens, 5000);
  // 非有限/非正调用方值视为缺省 → 走帽
  for (const v of [undefined, null, 0, -5, 'x']) {
    assert.equal(leaf.auxiliaryModelOptions({ callerMaxOutputTokens: v, env: ON }).maxOutputTokens, 5000, `v=${v}`);
  }
});

test('env 旋钮 KHY_AUXILIARY_MAX_OUTPUT_TOKENS 调整输出帽;非法值回退默认', () => {
  assert.equal(leaf.auxiliaryModelOptions({ model: 'glm-5', env: { KHY_AUXILIARY_MAX_OUTPUT_TOKENS: '800' } }).maxOutputTokens, 800);
  assert.equal(
    leaf.auxiliaryModelOptions({ model: 'glm-5', callerMaxOutputTokens: 3000, env: { KHY_AUXILIARY_MAX_OUTPUT_TOKENS: '800' } })
      .maxOutputTokens,
    800
  );
  assert.equal(leaf.auxiliaryModelOptions({ env: { KHY_AUXILIARY_MAX_OUTPUT_TOKENS: 'abc' } }).maxOutputTokens, 5000);
});

test('withAuxiliaryOptions 合并语义:补缺/调用方显式值优先/只降不升/门关回退', () => {
  const merged = leaf.withAuxiliaryOptions({ model: 'gpt-5-codex', maxTokens: 16, temperature: 0 }, {});
  assert.deepEqual(merged, { model: 'gpt-5-codex', maxTokens: 16, temperature: 0, reasoningEffort: 'minimal' });
  assert.equal(leaf.withAuxiliaryOptions({ model: 'glm-5', reasoningEffort: 'high' }, {}).reasoningEffort, 'high');
  // 只降不升:调用方 2000 < 帽 → 原样;8000 > 帽 → 压到 5000
  assert.equal(leaf.withAuxiliaryOptions({ maxTokens: 2000 }, {}).maxTokens, 2000);
  assert.equal(leaf.withAuxiliaryOptions({ maxTokens: 8000 }, {}).maxTokens, 5000);
  // 门关 → 逐字节回退
  const opts = { maxTokens: 1200, temperature: 0.3 };
  assert.deepEqual(leaf.withAuxiliaryOptions(opts, { env: OFF }), opts);
});

test('畸形输入绝不抛;门开+空 options 补帽值,门关恒 {}', () => {
  assert.doesNotThrow(() => leaf.auxiliaryModelOptions(null));
  assert.doesNotThrow(() => leaf.auxiliaryModelOptions({ model: {} }));
  assert.doesNotThrow(() => leaf.withAuxiliaryOptions(null, undefined));
  assert.deepEqual(leaf.withAuxiliaryOptions(null, { env: ON }), { maxTokens: 5000 });
  assert.deepEqual(leaf.withAuxiliaryOptions(null, { env: OFF }), {});
});
