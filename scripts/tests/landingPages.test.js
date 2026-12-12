const test = require('node:test');
const assert = require('node:assert/strict');
const lp = require('../docs/landingPages');

test('slugify', () => {
  assert.equal(lp.slugify('Claude Code'), 'claude-code');
  assert.equal(lp.slugify('GLM-5.3'), 'glm-5-3');
});

test('pageFor', () => {
  const p = lp.pageFor({ name: 'Claude Code' });
  assert.equal(p.slug, 'claude-code');
  assert.match(p.title, /Claude Code on Khyaihub/);
});

test('listPages', () => {
  assert.equal(lp.listPages([{ name: 'Codex' }, { name: 'Kimi' }]).length, 2);
});
