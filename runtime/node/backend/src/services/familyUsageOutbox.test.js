'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const mod = require('./familyUsageOutbox');
test('family usage outbox loads', () => assert.ok(mod && (typeof mod === 'object' || typeof mod === 'function')));
