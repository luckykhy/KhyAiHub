'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const mod = require('./familyCooldownScope');
test('family cooldown scope loads', () => assert.ok(mod && (typeof mod === 'object' || typeof mod === 'function')));
