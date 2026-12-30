'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const mod = require('./collaborationControlModel');
test('collaboration control model loads', () => assert.ok(mod && (typeof mod === 'object' || typeof mod === 'function')));
