'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getMembership, hasBenefit, normalizeTier } = require('./membershipService');

test('guest membership is unauthenticated and cannot publish', () => {
  const guest = getMembership(null);
  assert.equal(guest.authenticated, false);
  assert.equal(guest.membershipTier, 'guest');
  assert.equal(hasBenefit(null, 'communityPublish'), false);
});

test('normal and premium memberships keep tier benefits', () => {
  assert.equal(normalizeTier('unknown'), 'normal');
  assert.equal(getMembership({ role: 'user', membershipTier: 'premium' }).membershipTier, 'premium');
  assert.equal(hasBenefit({ role: 'user', membershipTier: 'normal' }, 'communityPublish'), true);
  assert.equal(hasBenefit({ role: 'user', membershipTier: 'normal' }, 'advancedStats'), false);
});

test('admin membership has every benefit without mutating defaults', () => {
  const admin = getMembership({ role: 'admin', membershipTier: 'normal' });
  assert.equal(admin.accessTier, 'admin');
  assert.equal(admin.benefits.aiDailyRequests, -1);
  assert.equal(hasBenefit({ role: 'admin' }, 'anything'), true);
  assert.equal(getMembership({ role: 'user', membershipTier: 'normal' }).benefits.aiDailyRequests, 50);
});
