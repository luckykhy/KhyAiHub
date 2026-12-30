'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const mod = require('./envPinLease');
test('env pin lease loads', () => assert.ok(mod && (typeof mod === 'object' || typeof mod === 'function')));
