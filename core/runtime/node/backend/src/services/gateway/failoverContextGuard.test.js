'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  MAX_FAILOVER,
  normalizeMessagesForAdapter,
  validateToolCalls,
  detectSemanticFailure,
  extractContextSummary,
  compareRestatement,
  FailoverContextGuard,
} = require('./failoverContextGuard');

test('normalizeMessagesForAdapter: 切换后端时把 tool_calls 规范化到目标 schema', () => {
  const messages = [
    { role: 'user', content: 'fix bug in calc.js' },
    { role: 'assistant', content: 'checking', tool_calls: [{ id: '1', type: 'function', function: { name: 'readFile', arguments: '{"path":"calc.js"}' } }] },
    { role: 'tool', tool_call_id: '1', content: 'file content' },
  ];
  const schema = [{ name: 'readFile', parameters: { type: 'object', required: ['path'], properties: { path: { type: 'string' } } } }];

  const anth = normalizeMessagesForAdapter(messages, 'anthropic', schema);
  assert.equal(anth[1].role, 'assistant');
  assert.ok(Array.isArray(anth[1].content));
  assert.equal(anth[1].content.find((p) => p.type === 'tool_use').name, 'readFile');
  assert.equal(anth[2].content[0].type, 'tool_result');

  const gem = normalizeMessagesForAdapter(messages, 'gemini', schema);
  assert.equal(gem[1].role, 'model');
  assert.equal(gem[1].parts.find((p) => p.functionCall).functionCall.name, 'readFile');

  // schema 中没有的工具被过滤
  const filtered = normalizeMessagesForAdapter(messages, 'openai', [{ name: 'other' }]);
  assert.equal(filtered[1].tool_calls.length, 0);
});

test('validateToolCalls: 参数 schema 校验失败被识别', () => {
  const schema = [
    { name: 'readFile', parameters: { type: 'object', required: ['path'], properties: { path: { type: 'string' }, limit: { type: 'integer' } } } },
  ];
  const bad = validateToolCalls([{ name: 'readFile', arguments: '{"limit":"five"}' }], schema);
  assert.equal(bad.valid, false);
  assert.ok(bad.errors.some((e) => /path/.test(e)));
  const good = validateToolCalls([{ name: 'readFile', arguments: '{"path":"a.js","limit":10}' }], schema);
  assert.equal(good.valid, true);
});

test('detectSemanticFailure: HTTP 200 语义失败三类', () => {
  assert.equal(detectSemanticFailure({ statusCode: 200, content: '' }).semanticFailure, true);
  assert.equal(detectSemanticFailure({ statusCode: 200, content: '生成失败：无法连接模型' }).semanticFailure, true);
  const schema = [{ name: 'readFile', parameters: { required: ['path'], properties: { path: { type: 'string' } } } }];
  const badCall = detectSemanticFailure(
    { statusCode: 200, content: '...', toolCalls: [{ name: 'readFile', arguments: '{}' }] },
    { toolSchema: schema }
  );
  assert.equal(badCall.semanticFailure, true);
  assert.match(badCall.reason, /tool_call_schema_invalid/);
  assert.equal(detectSemanticFailure({ statusCode: 200, content: 'done', toolCalls: [] }).semanticFailure, false);
});

test('compareRestatement: 复述任务与已完成步骤不一致会给出原因', () => {
  const summary = extractContextSummary([
    { role: 'user', content: 'fix calc.js add tests' },
    { role: 'assistant', content: '', tool_calls: [{ id: '1', function: { name: 'readFile', arguments: '{}' } }] },
  ]);
  const ok = compareRestatement(summary, '当前任务 fix calc.js add tests，已完成 readFile');
  assert.equal(ok.consistent, true);
  const bad = compareRestatement(summary, '在做别的事情');
  assert.equal(bad.consistent, false);
});

test('FailoverContextGuard: 复述不一致中止并回退原后端', async () => {
  const messages = [
    { role: 'user', content: 'fix calc.js' },
    { role: 'assistant', content: '', tool_calls: [{ id: '1', function: { name: 'readFile', arguments: '{}' } }] },
  ];
  const guard = new FailoverContextGuard({ currentAdapter: 'claude' });
  const res = await guard.attemptSwitch({
    to: 'openai',
    messages,
    toolSchema: [{ name: 'readFile' }],
    restateFn: async () => '完全不相关',
  });
  assert.equal(res.ok, false);
  assert.equal(res.aborted, true);
  assert.equal(res.revertTo, 'claude');
  assert.equal(guard.currentAdapter, 'claude');
  assert.equal(guard.failoverCount, 0);
});

test('FailoverContextGuard: 一致则切换，同一任务最多 MAX_FAILOVER=2 次', async () => {
  const messages = [
    { role: 'user', content: 'fix calc.js' },
    { role: 'assistant', content: '', tool_calls: [{ id: '1', function: { name: 'readFile', arguments: '{}' } }] },
  ];
  const restate = async () => '当前任务 fix calc.js，已完成 readFile';
  const guard = new FailoverContextGuard({ currentAdapter: 'claude' });
  const r1 = await guard.attemptSwitch({ to: 'openai', messages, toolSchema: [{ name: 'readFile' }], restateFn: restate });
  assert.equal(r1.ok, true);
  const r2 = await guard.attemptSwitch({ to: 'gemini', messages, toolSchema: [{ name: 'readFile' }], restateFn: restate });
  assert.equal(r2.ok, true);
  const r3 = await guard.attemptSwitch({ to: 'kiro', messages, toolSchema: [{ name: 'readFile' }], restateFn: restate });
  assert.equal(r3.ok, false);
  assert.equal(r3.aborted, true);
  assert.equal(r3.status, 'partial');
  assert.match(r3.reason, new RegExp(String(MAX_FAILOVER)));
});
