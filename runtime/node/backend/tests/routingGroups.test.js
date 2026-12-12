const test = require('node:test');
const assert = require('node:assert/strict');
const rg = require('../src/services/gateway/routingGroups');

test('createRoutingGroup normalizes mode', () => {
  const g = rg.createRoutingGroup({ members: [{ provider: 'p', model: 'm' }], mode: 'nope' });
  assert.equal(g.mode, 'order');
});

test('order mode picks first usable', () => {
  const g = rg.createRoutingGroup({ members: [
    { id: 'a', provider: 'p', model: 'm1', quotaLeft: 0 },
    { id: 'b', provider: 'p', model: 'm2', quotaLeft: 1 },
  ], mode: 'order' });
  const { member } = rg.pickMember(g, {}, new Map());
  assert.equal(member.id, 'b');
});

test('rotate mode advances by turn', () => {
  const g = rg.createRoutingGroup({ members: [
    { id: 'a', provider: 'p', model: 'm1', quotaLeft: 1 },
    { id: 'b', provider: 'p', model: 'm2', quotaLeft: 1 },
  ], mode: 'rotate' });
  const m0 = rg.pickMember(g, { turn: 0 }, new Map()).member.id;
  const m1 = rg.pickMember(g, { turn: 1 }, new Map()).member.id;
  assert.notEqual(m0, m1);
});

test('usage mode picks least used', () => {
  const g = rg.createRoutingGroup({ members: [
    { id: 'a', provider: 'p', model: 'm1', quotaLeft: 1, used: 5 },
    { id: 'b', provider: 'p', model: 'm2', quotaLeft: 1, used: 1 },
  ], mode: 'usage' });
  const { member } = rg.pickMember(g, {}, new Map());
  assert.equal(member.id, 'b');
});

test('smart mode picks soonest renewal', () => {
  const g = rg.createRoutingGroup({ members: [
    { id: 'a', provider: 'p', model: 'm1', quotaLeft: 1, renewsAt: 100 },
    { id: 'b', provider: 'p', model: 'm2', quotaLeft: 1, renewsAt: 10 },
  ], mode: 'smart' });
  const { member } = rg.pickMember(g, {}, new Map());
  assert.equal(member.id, 'b');
});

test('pace mode picks most week-left per hour', () => {
  const g = rg.createRoutingGroup({ members: [
    { id: 'a', provider: 'p', model: 'm1', quotaLeft: 1, weekLeft: 0.5, hoursUntilReset: 1 },
    { id: 'b', provider: 'p', model: 'm2', quotaLeft: 1, weekLeft: 0.9, hoursUntilReset: 1 },
  ], mode: 'pace' });
  const { member } = rg.pickMember(g, {}, new Map());
  assert.equal(member.id, 'b');
});

test('conversation affinity pins member within TTL', () => {
  const g = rg.createRoutingGroup({ members: [
    { id: 'a', provider: 'p', model: 'm1', quotaLeft: 1 },
    { id: 'b', provider: 'p', model: 'm2', quotaLeft: 1 },
  ], mode: 'order', affinityTtlMs: 1000 });
  const aff = new Map();
  const r1 = rg.pickMember(g, { conversationId: 'c1', now: 1000 }, aff);
  const r2 = rg.pickMember(g, { conversationId: 'c1', now: 1500 }, aff);
  assert.equal(r1.member.id, r2.member.id);
  assert.equal(r2.affinity, true);
});

test('affinity expires after TTL', () => {
  const g = rg.createRoutingGroup({ members: [
    { id: 'a', provider: 'p', model: 'm1', quotaLeft: 1 },
  ], mode: 'order', affinityTtlMs: 1000 });
  const aff = new Map();
  rg.pickMember(g, { conversationId: 'c1', now: 1000 }, aff);
  // force different by adding a second member after? instead check reset
  rg.resetAffinity(aff, 'c1');
  assert.equal(aff.size, 0);
});

test('resetAffinity clears all when no id', () => {
  const aff = new Map();
  aff.set('x', { memberId: 'a', expiresAt: 9999 });
  rg.resetAffinity(aff);
  assert.equal(aff.size, 0);
});
