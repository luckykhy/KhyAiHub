const test = require('node:test');
const assert = require('node:assert/strict');
const sb = require('../src/services/gateway/subscriptionBridge');

test('native header wins over digest', () => {
  const b = sb.createBridge();
  const r = b.route({ 'x-conversation-id': 'conv-1' }, {}, 'hello');
  assert.equal(r.key, 'native:conv-1');
  assert.equal(r.native, true);
});

test('digest fallback', () => {
  const b = sb.createBridge();
  const r = b.route({}, {}, 'hello');
  assert.match(r.key, /^digest:/);
  assert.equal(r.native, false);
});

test('letGo releases slot', () => {
  const b = sb.createBridge();
  assert.equal(b.acquire('k1'), 'k1');
  assert.equal(b.acquire('k1'), null);
  b.letGo('k1');
  assert.equal(b.acquire('k1'), 'k1');
});

test('preserveCacheMarks keeps cache_control', () => {
  const msgs = [{ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }] }];
  const out = sb.preserveCacheMarks(msgs);
  assert.equal(out[0].content[0].cache_control.type, 'ephemeral');
});
