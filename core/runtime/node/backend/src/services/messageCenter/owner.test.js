'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const moduleUnderTest = require('./owner');

test('owner resolver isolates local bypass from account users', () => {
  assert.match(moduleUnderTest.resolveOwnerPrincipal({ ok: true, user: { id: 7 } }), /^user:7$/);
  assert.match(moduleUnderTest.resolveOwnerPrincipal({ ok: true, user: { id: 0 } }), /^local:/);
});
