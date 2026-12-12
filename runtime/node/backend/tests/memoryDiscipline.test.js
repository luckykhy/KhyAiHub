const test = require('node:test');
const assert = require('node:assert/strict');
const md = require('../src/services/gateway/memoryDiscipline');

test('isUserOwned when hash differs from last written', () => {
  const last = { 'm1': md.hashContent('original') };
  assert.equal(md.isUserOwned('m1', 'original', last), false);
  assert.equal(md.isUserOwned('m1', 'user edited', last), true);
});

test('not owned when never written by us', () => {
  assert.equal(md.isUserOwned('m9', 'anything', {}), false);
});

test('readOrUnknown fails closed', () => {
  assert.equal(md.readOrUnknown(() => { throw new Error('corrupt'); }).ok, false);
  assert.equal(md.readOrUnknown(() => null).ok, false);
  const r = md.readOrUnknown(() => ({ a: 1 }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.value, { a: 1 });
});

test('journal finishPending applies cut-off changes', () => {
  const j = md.createJournal();
  const id = j.begin(['a.md', 'b.md']);
  assert.equal(j.pending().length, 1);
  const done = j.finishPending();
  assert.deepEqual(done, [id]);
  assert.equal(j.pending().length, 0);
});

test('journal markApplied', () => {
  const j = md.createJournal();
  const id = j.begin(['a.md']);
  j.markApplied(id);
  assert.equal(j.pending().length, 0);
});
