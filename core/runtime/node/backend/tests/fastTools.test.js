const test = require('node:test');
const assert = require('node:assert/strict');
const ft = require('../src/services/gateway/fastTools');

test('batchSearch caps queries at 20', () => {
  const r = ft.batchSearch(Array.from({ length: 25 }, (_, i) => 'q' + i), () => ['hit']);
  assert.equal(r.items.length, 20);
});

test('batchSearch error per item', () => {
  const r = ft.batchSearch(['boom'], () => { throw new Error('x'); });
  assert.equal(r.items[0].error, 'x');
});

test('readSlices big file returns outline', () => {
  const content = 'function a() {}\n' + 'line\n'.repeat(300);
  const r = ft.readSlices([{ file: 'big.js' }], () => content);
  assert.ok(r.items[0].outline);
  assert.equal(r.items[0].totalLines > 250, true);
});

test('readSlices small file returns text', () => {
  const r = ft.readSlices([{ file: 's.js' }], () => 'hello');
  assert.equal(r.items[0].text, 'hello');
});

test('applyEdits all-or-nothing', () => {
  const files = { 'a.js': 'const x = 1;' };
  const okR = ft.applyEdits(files, [{ file: 'a.js', find: '1', replace: '2' }]);
  assert.equal(okR.ok, true);
  assert.match(okR.files['a.js'], /2/);
  const badR = ft.applyEdits(files, [{ file: 'a.js', find: 'nope', replace: '2' }]);
  assert.equal(badR.ok, false);
  assert.equal(badR.files['a.js'], 'const x = 1;');
});

test('runChecks only failures show output', async () => {
  const r = await ft.runChecks(['ok', 'bad'], async (cmd) => cmd === 'ok' ? { ok: true, output: 'fine' } : { ok: false, output: 'err!' });
  assert.equal(r.ok, false);
  assert.equal(r.results.find(x => x.cmd === 'ok').output, '');
  assert.equal(r.results.find(x => x.cmd === 'bad').output, 'err!');
});

test('cap at 8000', () => {
  const s = ft.cap('x'.repeat(9000));
  assert.ok(s.length <= 8012);
  assert.match(s, /capped/);
});
