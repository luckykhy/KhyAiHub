const test = require('node:test');
const assert = require('node:assert/strict');
const at = require('../release/attestation');

test('verifyCommand shape', () => {
  assert.equal(at.verifyCommand('khy.tar.gz', 'luckykhy/KhyAiHub'), 'gh attestation verify khy.tar.gz -R luckykhy/KhyAiHub');
});

test('parseAttestations', () => {
  const out = at.parseAttestations('khy.tar.gz verified\nbad unverified\n');
  assert.deepEqual(out, ['khy.tar.gz']);
});

test('hasAttestation', () => {
  assert.equal(at.hasAttestation('a', ['a', 'b']), true);
  assert.equal(at.hasAttestation('c', ['a', 'b']), false);
});
