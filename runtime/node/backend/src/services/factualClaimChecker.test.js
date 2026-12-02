'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const mod = require('./factualClaimChecker');
test('factual claim checker loads', () => assert.ok(mod && (typeof mod === 'object' || typeof mod === 'function')));
