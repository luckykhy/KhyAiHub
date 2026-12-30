'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const mod = require('./anthropicModelProbe');
test('anthropic model probe loads', () => assert.ok(mod && (typeof mod === 'object' || typeof mod === 'function')));
