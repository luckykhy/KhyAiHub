'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const mod = require('./pinnedRequestTriesFirst');
test('pinned request policy loads', () => assert.ok(mod && (typeof mod === 'object' || typeof mod === 'function')));
