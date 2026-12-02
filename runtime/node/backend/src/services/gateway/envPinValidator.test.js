'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const mod = require('./envPinValidator');
test('env pin validator loads', () => assert.ok(mod && (typeof mod === 'object' || typeof mod === 'function')));
