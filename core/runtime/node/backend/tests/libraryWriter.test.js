const test = require('node:test');
const assert = require('node:assert/strict');
const lw = require('../src/services/gateway/libraryWriter');

test('write produces per-format output', () => {
  const w = lw.createLibraryWriter({ formats: ['claude', 'codex'] });
  const r = w.write({ id: 'x', name: 'Greet', content: 'hi' });
  assert.equal(r.written.length, 2);
  assert.ok(r.written.find(x => x.agent === 'claude'));
  assert.ok(r.written.find(x => x.agent === 'codex'));
});

test('remove returns written paths', () => {
  const w = lw.createLibraryWriter({ formats: ['claude'] });
  w.write({ id: 'y', name: 'Y', content: 'yy' });
  const r = w.remove('y');
  assert.equal(r.removed.length, 1);
  assert.equal(r.removed[0].agent, 'claude');
  assert.deepEqual(w.listWritten(), []);
});

test('remove unknown returns empty', () => {
  const w = lw.createLibraryWriter({ formats: ['claude'] });
  const r = w.remove('nope');
  assert.deepEqual(r.removed, []);
});

test('custom adapter', () => {
  const w = lw.createLibraryWriter({ formats: ['custom'], adapters: { custom: (i) => `CUSTOM:${i.name}` } });
  const r = w.write({ id: 'z', name: 'Z', content: 'zz' });
  assert.equal(r.written[0].content, 'CUSTOM:Z');
});

test('custom pathFor', () => {
  const w = lw.createLibraryWriter({ formats: ['claude'], pathFor: (fmt, item) => `/${fmt}/${item.id}.json` });
  const r = w.write({ id: 'p', name: 'P', content: 'pp' });
  assert.equal(r.written[0].path, '/claude/p.json');
});
