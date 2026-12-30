'use strict';

const test = require('node:test');
const assert = require('node:assert');

const rf = require('./routeFact');

test('result.routeTicket 原样搬运到 fact', () => {
  const ticket = {
    ticketId: 'rt_x',
    decision: { adapter: 'claude', model: 'opus' },
    pool: { state: 'ready', source: 'snapshot' },
  };
  const fact = rf.buildRouteFact({ success: true, adapter: 'claude', model: 'opus', routeTicket: ticket });
  assert.deepStrictEqual(fact.routeTicket, ticket);
});

test('无 routeChanges 时 fact 字段面不变', () => {
  const fact = rf.buildRouteFact({ success: true, adapter: 'claude', model: 'm' });
  assert.strictEqual(Object.prototype.hasOwnProperty.call(fact, 'routeChanges'), false);
});

test('result.routeChanges 挂到 fact，只保留 from/to/reason', () => {
  const fact = rf.buildRouteFact({
    success: true,
    adapter: 'claude',
    model: 'm',
    routeChanges: [
      {
        from: ['claude|opus-5-5'],
        to: { adapter: 'api', model: 'step-5-preview' },
        reason: 'ranked_order',
        extra: 'must-not-copy',
      },
    ],
  });
  assert.strictEqual(fact.routeChanges.length, 1);
  assert.deepStrictEqual(fact.routeChanges[0].from, ['claude|opus-5-5']);
  assert.deepStrictEqual(fact.routeChanges[0].to, {
    adapter: 'api',
    model: 'step-5-preview',
  });
  assert.strictEqual(fact.routeChanges[0].reason, 'ranked_order');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(fact.routeChanges[0], 'extra'), false);
});

test('formatRouteChangeNotice 说明从谁换到谁', () => {
  const fact = {
    routeChanges: [
      {
        from: ['claude|opus-5-5'],
        to: { adapter: 'api', model: 'step-5-preview' },
        reason: 'ranked_order',
      },
    ],
  };
  const line = rf.formatRouteChangeNotice(fact);
  assert.ok(line.includes('claude|opus-5-5'));
  assert.ok(line.includes('api/step-5-preview'));
  assert.ok(line.includes('重排'));
});

test('无 routeChanges 时不发空行', () => {
  assert.strictEqual(rf.formatRouteChangeNotice({}), '');
  assert.strictEqual(rf.formatRouteChangeNotice(null), '');
});
