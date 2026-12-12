const test = require('node:test');
const assert = require('node:assert/strict');
const cr = require('../release/componentRelease');

test('component tag detection', () => {
  assert.equal(cr.isComponentTag('pf-v1.0.0'), true);
  assert.equal(cr.isComponentTag('v1.0.0'), false);
});

test('sha256 verify', () => {
  const buf = Buffer.from('hello');
  const sum = cr.sha256Of(buf);
  const sums = sum + '  file.bin\n';
  assert.equal(cr.verifySha256('file.bin', buf, sums).ok, true);
  assert.equal(cr.verifySha256('file.bin', Buffer.from('evil'), sums).ok, false);
});

test('release policy: component is prerelease never latest', () => {
  assert.deepEqual(cr.releasePolicy('pf-v1'), { component: true, prerelease: true, latest: false });
  assert.deepEqual(cr.releasePolicy('v1'), { component: false, prerelease: false, latest: true });
});
