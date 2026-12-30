'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const mod = require('./familyVaultProtocol');
test('family vault protocol compatibility export loads', () => assert.equal(typeof mod.validateVaultWrap, 'function'));
