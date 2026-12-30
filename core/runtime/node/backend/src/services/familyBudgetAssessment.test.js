'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const mod = require('./familyBudgetAssessment');
test('family budget assessment loads', () => assert.ok(mod && (typeof mod === 'object' || typeof mod === 'function')));
