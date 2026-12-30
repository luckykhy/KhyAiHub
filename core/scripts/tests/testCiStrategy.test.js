const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const st = require('../ci/testCiStrategy');

test('main never cancelled', () => {
  assert.equal(st.cancelInProgress('refs/heads/main'), false);
  assert.equal(st.cancelInProgress('refs/heads/master'), false);
});

test('PR cancels previous', () => {
  assert.equal(st.cancelInProgress('refs/pull/1/merge', 1), true);
});

test('cache key sharded', () => {
  assert.notEqual(st.cacheKeyFor('a', 'h'), st.cacheKeyFor('b', 'h'));
});

test('shardJobs round-robin', () => {
  const s = st.shardJobs(['a', 'b', 'c', 'd'], 2);
  assert.deepEqual(s, [['a', 'c'], ['b', 'd']]);
});

test('pr-gate.yml has main/master no-cancel concurrency', () => {
  const yml = fs.readFileSync(path.join(__dirname, '../../../.github/workflows/pr-gate.yml'), 'utf8');
  assert.match(yml, /cancel-in-progress: \$\{\{ github\.ref != 'refs\/heads\/main' && github\.ref != 'refs\/heads\/master' \}\}/);
  assert.match(yml, /push:/);
});
