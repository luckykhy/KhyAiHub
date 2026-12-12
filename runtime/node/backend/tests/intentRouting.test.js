const test = require('node:test');
const assert = require('node:assert/strict');
const ir = require('../src/services/gateway/intentRouting');

test('classify via rules', () => {
  const r = ir.createIntentRouter({
    rules: [{ test: /write tests/i, label: 'test' }],
    mapping: { test: 'strong-model' },
    defaultTarget: 'default-model',
  });
  assert.equal(r.classify('please write tests for foo'), 'test');
  assert.deepEqual(r.route('please write tests for foo'), { label: 'test', target: 'strong-model' });
});

test('falls back to default target', () => {
  const r = ir.createIntentRouter({ mapping: {}, defaultTarget: 'default-model' });
  assert.equal(r.route('hello').target, 'default-model');
});

test('custom classifier', () => {
  const r = ir.createIntentRouter({
    classifier: (t) => (t.includes('math') ? 'complex' : 'chat'),
    mapping: { complex: 'gpt-4', chat: 'gpt-3.5' },
    defaultTarget: 'gpt-3.5',
  });
  assert.equal(r.route('solve math problem').label, 'complex');
  assert.equal(r.route('solve math problem').target, 'gpt-4');
});

test('heuristic code detection', () => {
  const r = ir.createIntentRouter({ mapping: {}, defaultTarget: 'm' });
  assert.equal(r.classify('implement a function to parse json'), 'code');
});
