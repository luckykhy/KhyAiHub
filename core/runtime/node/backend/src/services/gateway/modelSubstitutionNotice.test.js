'use strict';

const test = require('node:test');
const assert = require('node:assert');

const notice = require('./modelSubstitutionNotice');

test('modelIdOf 剥掉 claude 的 ::auto 连接模式后缀', () => {
  assert.strictEqual(notice.modelIdOf('claude-opus-4-8::auto'), 'claude-opus-4-8');
  assert.strictEqual(notice.modelIdOf('claude-opus-4-8::bridge'), 'claude-opus-4-8');
  assert.strictEqual(notice.modelIdOf('api:stepfun:step-5-preview'), 'step-5-preview');
});

test('同一模型带/不带连接模式后缀不误报替换', () => {
  assert.strictEqual(
    notice.buildSubstitutionNotice({
      requestedModel: 'claude-opus-4-8',
      servingModel: 'claude-opus-4-8::auto',
    }),
    null
  );
});

test('真替换：提示里是裸模型名，不是 "auto"', () => {
  const line = notice.buildSubstitutionNotice({
    requestedModel: 'glm-5.3',
    servingModel: 'claude-opus-4-8::auto',
    servingProvider: 'claude',
  });
  assert.ok(line.includes('claude-opus-4-8'));
  assert.ok(line.includes('glm-5.3'));
  assert.ok(!line.includes('由 auto 响应'));
});

test('门控关闭不提示', () => {
  assert.strictEqual(
    notice.buildSubstitutionNotice({
      requestedModel: 'a',
      servingModel: 'b',
      env: { KHY_MODEL_SUBSTITUTION_NOTICE: '0' },
    }),
    null
  );
});
