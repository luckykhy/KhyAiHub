'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { _pickPoolForGroup } = require('./apiAdapter');

function member(poolKey, extra = {}) {
  return {
    pp: {
      poolKey,
      name: extra.name || poolKey,
      isCustom: Boolean(extra.isCustom),
      staticModels: extra.staticModels || [],
      defaults: null,
    },
    picked: extra.picked || null,
  };
}

test('_pickPoolForGroup：同端点时 free 池优先于付费池', () => {
  const paid = member('commandcode', { name: 'Command Code', isCustom: true, staticModels: ['a', 'b', 'c'] });
  const free = member('commandcode-free', { name: 'Command Code (Free)', isCustom: true });
  const pick = _pickPoolForGroup([paid, free]);
  assert.strictEqual(pick.pp.poolKey, 'commandcode-free');
});

test('_pickPoolForGroup：无 free 同端点时保持原排序（custom 优先）', () => {
  const builtin = member('opencode-zen', {});
  const custom = member('opencode-zen-chat', { isCustom: true });
  const pick = _pickPoolForGroup([builtin, custom]);
  assert.strictEqual(pick.pp.poolKey, 'opencode-zen-chat');
});
