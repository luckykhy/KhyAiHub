'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const mod = require('./familyVaultMerge');
test('family vault merge loads', () => assert.ok(mod && (typeof mod === 'object' || typeof mod === 'function')));
