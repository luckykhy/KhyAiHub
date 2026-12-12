const test = require('node:test');
const assert = require('node:assert/strict');
const lf = require('../src/services/gateway/libraryFormats');

test('claude format', () => {
  const r = lf.renderFor('claude', { name: 'greet', content: 'hi', kind: 'commands' });
  assert.equal(r.path, '.claude/commands/greet.md');
  assert.match(r.content, /description: greet/);
  assert.match(r.content, /hi/);
});

test('codex format', () => {
  const r = lf.renderFor('codex', { name: 'greet', content: 'hi' });
  assert.match(r.content, /^# greet/);
});

test('opencode format', () => {
  const r = lf.renderFor('opencode', { name: 'greet', content: 'hi' });
  assert.match(r.content, /agent: build/);
});

test('renderAll covers three agents', () => {
  const all = lf.renderAll({ name: 'x', content: 'y' });
  assert.equal(all.length, 3);
});

test('unknown agent throws', () => {
  assert.throws(() => lf.renderFor('nope', { name: 'x' }), /unknown agent/);
});
