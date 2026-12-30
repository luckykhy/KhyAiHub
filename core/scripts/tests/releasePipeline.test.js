const test = require('node:test');
const assert = require('node:assert/strict');
const rp = require('../release/releasePipeline');

test('asset completeness', () => {
  assert.equal(rp.checkAssetCompleteness(['a', 'b'], 2).complete, true);
  const miss = rp.checkAssetCompleteness(['a'], 17);
  assert.equal(miss.complete, false);
  assert.equal(miss.missing, 16);
});

test('pickLatestTag picks highest', () => {
  assert.equal(rp.pickLatestTag(['v0.1.0', 'v0.2.0', 'v0.1.9']), 'v0.2.0');
});

test('rerun of older tag does not steal latest', () => {
  assert.equal(rp.shouldMarkLatest('v0.1.0', ['v0.1.0', 'v0.2.0']), false);
  assert.equal(rp.shouldMarkLatest('v0.3.0', ['v0.1.0', 'v0.2.0']), true);
});

test('compareTags numeric not lexical', () => {
  assert.equal(rp.compareTags('v0.1.10', 'v0.1.9'), 1);
});

test('needsNotesIssue', () => {
  assert.equal(rp.needsNotesIssue('notes <!-- lang:zh -->'), false);
  assert.equal(rp.needsNotesIssue('english only'), true);
});

test('buildNotesIssueBody mentions tag', () => {
  assert.match(rp.buildNotesIssueBody('v1.2.3'), /v1\.2\.3/);
});
