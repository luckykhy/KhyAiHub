'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const mod = require('./amooMitmPolicy');
test('amoo mitm policy loads', () => assert.ok(mod && (typeof mod === 'object' || typeof mod === 'function')));
