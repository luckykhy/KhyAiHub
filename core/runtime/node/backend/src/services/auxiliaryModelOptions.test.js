'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const mod = require('./auxiliaryModelOptions');
test('auxiliary model options load', () => assert.ok(mod && (typeof mod === 'object' || typeof mod === 'function')));
