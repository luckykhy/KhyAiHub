'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const teach = require('./index');

test('teachByDemo facade exports session and skill draft entry points', () => {
  assert.equal(typeof teach.startDemoSession, 'function');
  assert.equal(typeof teach.trialRunDemo, 'function');
  assert.equal(typeof teach.generateSkillDraft, 'function');
  assert.equal(typeof teach.saveSkillDraft, 'function');
});
