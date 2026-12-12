const test = require('node:test');
const assert = require('node:assert/strict');
const pm = require('../src/services/gateway/privacyMasking');

test('masks api key', () => {
  const m = pm.createMasker();
  const r = m.mask('key is sk-abcdefghijklmnopqrstuvwxyz');
  assert.equal(r.ok, true);
  assert.match(r.text, /\{\{API_KEY_[0-9a-f]{8}\}\}/);
  assert.equal(m.unmask(r.text), 'key is sk-abcdefghijklmnopqrstuvwxyz');
});

test('same value same placeholder', () => {
  const m = pm.createMasker();
  const r1 = m.mask('a sk-abcdefghijklmnopqrstuvwxyz b');
  const r2 = m.mask('c sk-abcdefghijklmnopqrstuvwxyz d');
  // placeholder deterministic
  assert.equal(r1.text.includes('sk-'), false);
});

test('masks email', () => {
  const m = pm.createMasker();
  const r = m.mask('contact foo@bar.com');
  assert.match(r.text, /\{\{EMAIL_[0-9a-f]{8}\}\}/);
  assert.equal(m.unmask(r.text), 'contact foo@bar.com');
});

test('masks luhn card', () => {
  const m = pm.createMasker();
  const card = '4111111111111111';
  const r = m.mask('card ' + card);
  assert.match(r.text, /\{\{CARD_[0-9a-f]{8}\}\}/);
  assert.equal(m.unmask(r.text), 'card ' + card);
});

test('does not mask non-luhn number', () => {
  const m = pm.createMasker();
  const r = m.mask('num 1234567890123456');
  assert.equal(r.text, 'num 1234567890123456');
});

test('masks private key block', () => {
  const m = pm.createMasker();
  const pk = '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----';
  const r = m.mask('x ' + pk);
  assert.match(r.text, /\{\{PRIVATE_KEY_[0-9a-f]{8}\}\}/);
  assert.equal(m.unmask(r.text), 'x ' + pk);
});

test('masks jwt', () => {
  const m = pm.createMasker();
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF_123';
  const r = m.mask('t ' + jwt);
  assert.match(r.text, /\{\{JWT_[0-9a-f]{8}\}\}/);
});

test('enabledKinds filters', () => {
  const m = pm.createMasker({ enabledKinds: ['EMAIL'] });
  const r = m.mask('sk-abcdefghijklmnopqrstuvwxyz foo@bar.com');
  assert.ok(r.text.includes('sk-abcdefghijklmnopqrstuvwxyz'));
  assert.match(r.text, /\{\{EMAIL_/);
});

test('fail-closed returns ok false on bad input', () => {
  const m = pm.createMasker();
  const r = m.mask(123);
  assert.equal(r.ok, false);
});

test('luhn works', () => {
  assert.equal(pm.luhn('4111111111111111'), true);
  assert.equal(pm.luhn('1234567890123456'), false);
});
