'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const mod = require('./familyVaultCrypto');
test('family vault crypto loads', () => assert.ok(mod && (typeof mod === 'object' || typeof mod === 'function')));
