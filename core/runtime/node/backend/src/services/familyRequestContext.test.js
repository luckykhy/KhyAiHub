'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const mod = require('./familyRequestContext');
test('family request context loads', () => assert.ok(mod && (typeof mod === 'object' || typeof mod === 'function')));
