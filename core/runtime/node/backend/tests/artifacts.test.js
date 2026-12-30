const test = require('node:test');
const assert = require('node:assert/strict');
const art = require('../src/services/gateway/artifacts');

test('create and get', () => {
  const s = art.createArtifactStore();
  const a = s.create({ title: 'Report', html: '<p>hi</p>' });
  assert.equal(s.get(a.id).title, 'Report');
  assert.equal(s.list().length, 1);
});

test('addComment', () => {
  const s = art.createArtifactStore();
  const a = s.create({ title: 'T' });
  const c = s.addComment(a.id, 'looks good');
  assert.equal(c.text, 'looks good');
  assert.equal(s.get(a.id).comments.length, 1);
});

test('remove', () => {
  const s = art.createArtifactStore();
  const a = s.create({ title: 'T' });
  assert.equal(s.remove(a.id), true);
  assert.equal(s.get(a.id), null);
});
