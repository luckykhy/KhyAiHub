'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const cfg = require('./config');

describe('permissionPolicy config._merge prototype-pollution guard', () => {
  test('drops a top-level __proto__ without polluting Object.prototype', () => {
    const override = JSON.parse('{"__proto__":{"polluted":true},"b":2}');
    const out = cfg._merge({ a: 1 }, override);
    assert.deepEqual(out, { a: 1, b: 2 });
    assert.equal({}.polluted, undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(out, '__proto__'), false);
    delete Object.prototype.polluted;
  });

  test('drops forbidden keys in a subtree present only in the override', () => {
    const override = JSON.parse('{"nested":{"constructor":{"x":1},"prototype":{"y":2},"ok":3}}');
    const out = cfg._merge({}, override);
    assert.deepEqual(out.nested, { ok: 3 });
    assert.equal(Object.prototype.hasOwnProperty.call(out.nested, 'constructor'), false);
  });

  test('legit nested merge and array replacement still behave', () => {
    assert.deepEqual(cfg._merge({ a: { x: 1, y: 2 } }, { a: { y: 3 } }), { a: { x: 1, y: 3 } });
    assert.deepEqual(cfg._merge([1, 2], [3]), [3]);
    assert.equal(cfg._merge(5, undefined), 5);
    assert.equal(cfg._merge(5, null), null);
  });
});
