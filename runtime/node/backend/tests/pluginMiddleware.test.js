const test = require('node:test');
const assert = require('node:assert/strict');
const pm = require('../src/services/gateway/pluginMiddleware');

test('onRequest rewrites', async () => {
  const c = pm.createMiddlewareChain();
  c.use({ onRequest: (b) => ({ ...b, model: 'x' }) });
  const out = await c.runOnRequest({ model: 'y' }, {});
  assert.equal(out.model, 'x');
});

test('throwing hook leaves value unchanged', async () => {
  const c = pm.createMiddlewareChain();
  c.use({ onRequest: () => { throw new Error('boom'); } });
  const out = await c.runOnRequest({ model: 'y' }, {});
  assert.equal(out.model, 'y');
});

test('undefined return leaves value unchanged', async () => {
  const c = pm.createMiddlewareChain();
  c.use({ onRequest: () => undefined });
  const out = await c.runOnRequest({ model: 'y' }, {});
  assert.equal(out.model, 'y');
});

test('chain order', async () => {
  const c = pm.createMiddlewareChain();
  c.use({ onRequest: (b) => ({ ...b, n: (b.n||0)+1 }) });
  c.use({ onRequest: (b) => ({ ...b, n: (b.n||0)+10 }) });
  const out = await c.runOnRequest({ n: 0 }, {});
  assert.equal(out.n, 11);
});

test('onResponse', async () => {
  const c = pm.createMiddlewareChain();
  c.use({ onResponse: (b) => ({ ...b, done: true }) });
  const out = await c.runOnResponse({ a: 1 }, {});
  assert.equal(out.done, true);
});
