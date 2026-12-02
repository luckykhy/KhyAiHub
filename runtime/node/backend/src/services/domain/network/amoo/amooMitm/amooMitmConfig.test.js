'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const mod = require('./amooMitmConfig');
test('amoo mitm config loads', () => assert.ok(mod && (typeof mod === 'object' || typeof mod === 'function')));
