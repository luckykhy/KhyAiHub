'use strict';

/**
 * toolWireFit.test.js — 工具表线材适配叶子（名字长度 / 数量 / schema 体积 / 回解映射）。
 *
 * 事故背景：`mcp__<server>__<tool>` 前缀把名字撑到 71 字符，OpenAI 只允许 64，
 * 网关整包 400。这里锁住三件事：改名确定且唯一、schema 能瘦、名字能回解。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  fitToolDefs,
  resolveWireName,
  applyWireNameMap,
  limitsFor,
  _resetWireNameMapForTest,
} = require('../src/services/tool/toolWireFit');

const LONG = 'mcp__plugin_android-emulator_android-emulator__android_discover_project'; // 71 字符
const def = (name, extra = {}) => ({
  name,
  description: 'demo tool',
  parameters: { type: 'object', properties: { a: { type: 'string' } } },
  ...extra,
});

test('只改超限的名字，64 边界不动', () => {
  _resetWireNameMapForTest();
  const exact = 'x'.repeat(64);
  const r = fitToolDefs([def(exact), def(LONG)], { apiFormat: 'openai', env: {} });
  assert.equal(r.defs[0].name, exact, '64 字符必须原样');
  assert.ok(r.defs[1].name.length <= 64, `超限名必须压到 64 内，实际 ${r.defs[1].name.length}`);
  assert.equal(r.renamed.length, 1);
});

test('改名确定性：同一输入永远得到同一名字（prompt 缓存友好）', () => {
  _resetWireNameMapForTest();
  const a = fitToolDefs([def(LONG)], { apiFormat: 'openai', env: {} }).defs[0].name;
  const b = fitToolDefs([def(LONG)], { apiFormat: 'openai', env: {} }).defs[0].name;
  assert.equal(a, b);
});

test('同批撞名会加长哈希，不产出重名', () => {
  _resetWireNameMapForTest();
  const shared = `mcp__${'p'.repeat(70)}`;
  const r = fitToolDefs([def(`${shared}__one`), def(`${shared}__two`)], { apiFormat: 'openai', env: {} });
  const names = r.defs.map((d) => d.name);
  assert.equal(new Set(names).size, 2, `撞名了: ${names.join(' / ')}`);
  assert.ok(names.every((n) => n.length <= 64));
});

test('线材名可回解到注册名', () => {
  _resetWireNameMapForTest();
  const r = fitToolDefs([def(LONG)], { apiFormat: 'openai', env: {} });
  const wire = r.defs[0].name;
  assert.equal(resolveWireName(wire), LONG);
  assert.equal(applyWireNameMap(wire), LONG);
  assert.equal(applyWireNameMap('Bash'), 'Bash', '未改名过的名字原样返回');
});

test('schema 瘦身：去 $schema、内联 $ref、截断描述', () => {
  const schema = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: { a: { $ref: '#/$defs/A' } },
    $defs: { A: { type: 'string', description: 'x'.repeat(6000) } },
  };
  const r = fitToolDefs([def('Short', { parameters: schema })], { apiFormat: 'openai', env: {} });
  const p = r.defs[0].parameters;
  assert.equal(p.$schema, undefined);
  assert.equal(p.properties.a.type, 'string', '$ref 必须被内联');
  assert.ok(p.properties.a.description.length <= 4096, '描述必须截断');
});

test('数量上限：超出按优先级保留，其余进 dropped', () => {
  const many = Array.from({ length: 260 }, (_, i) => def(`t${i}`));
  const r = fitToolDefs(many, { apiFormat: 'openai', env: {} });
  assert.equal(r.defs.length, 256);
  assert.equal(r.dropped.length, 4);
  assert.deepEqual(r.dropped.map((d) => d.name), ['t256', 't257', 't258', 't259'], '同级按原序丢尾部');

  const r2 = fitToolDefs(many, { apiFormat: 'openai', env: {}, isCore: (n) => n === 't259' });
  assert.ok(r2.defs.some((d) => d.name === 't259'), '核心集必须留下');
});

test('hard 档：上限收到 48，并去掉 default/examples', () => {
  const name = 'y'.repeat(50); // 64 内、48 外
  const r = fitToolDefs(
    [def(name, { parameters: { type: 'object', properties: { a: { type: 'string', default: 'z', examples: ['z'] } } } })],
    { apiFormat: 'openai', hard: true, env: {} }
  );
  assert.ok(r.defs[0].name.length <= 48);
  const a = r.defs[0].parameters.properties.a;
  assert.equal(a.default, undefined);
  assert.equal(a.examples, undefined);
  assert.equal(a.type, 'string');
});

test('门关（KHY_TOOL_WIRE_FIT=off）→ 原样返回同一数组', () => {
  const input = [def(LONG)];
  const r = fitToolDefs(input, { apiFormat: 'openai', env: { KHY_TOOL_WIRE_FIT: 'off' } });
  assert.equal(r.defs, input);
  assert.equal(r.renamed.length, 0);
});

test('KHY_TOOL_NAME_MAX_CHARS 覆盖上限', () => {
  const limits = limitsFor('openai', { KHY_TOOL_NAME_MAX_CHARS: '32' });
  assert.equal(limits.nameMax, 32);
  const r = fitToolDefs([def('z'.repeat(40))], { apiFormat: 'openai', env: { KHY_TOOL_NAME_MAX_CHARS: '32' } });
  assert.ok(r.defs[0].name.length <= 32);
});
