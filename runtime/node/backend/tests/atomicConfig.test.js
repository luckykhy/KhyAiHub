const test = require('node:test');
const assert = require('node:assert/strict');
const ac = require('../src/services/gateway/atomicConfig');

test('replaces value preserving comments', () => {
  const input = '# comment\nmodel = "old"\nother = "keep"\n';
  const out = ac.applyEdit(input, 'model', 'new');
  assert.match(out, /model = "new"/);
  assert.match(out, /other = "keep"/);
  assert.match(out, /# comment/);
});

test('appends when key missing', () => {
  const out = ac.applyEdit('a = "1"\n', 'model', 'm1');
  assert.match(out, /model = "m1"/);
  assert.match(out, /a = "1"/);
});

test('applyEdits multiple', () => {
  const out = ac.applyEdits('model = "a"\ntemp = "0"\n', [
    { key: 'model', value: 'b' },
    { key: 'temp', value: '1' },
  ]);
  assert.match(out, /model = "b"/);
  assert.match(out, /temp = "1"/);
});
