'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  _f2NextSelection,
  _pickerDisplayLabel,
  _selectionNoticeText,
  _splitRecentKey,
  _storedRecentLabel,
} = require('./appSelectionHelpers');

test('recent model keys split only the first slash', () => {
  assert.deepEqual(_splitRecentKey('api/provider/model'), ['api', 'provider/model']);
  assert.deepEqual(_splitRecentKey('plain'), ['plain', '']);
});

test('picker labels prefer the displayed choice and stored recent label', () => {
  const value = { adapter: 'api', model: 'm' };
  const choices = [{ value, primary: 'm (pool)' }];
  assert.equal(_pickerDisplayLabel(value, choices), 'm (pool)');
  assert.equal(_storedRecentLabel([{ ...value, label: 'stored' }], value), 'stored');
});

test('selection notice adds the active model only on a real mismatch', () => {
  const base = { value: { adapter: 'api', model: 'm' }, tokenInfo: { source: 's', detail: 'd' }, pickerLabel: 'm (pool)' };
  assert.equal(_selectionNoticeText({ ...base, dual: true, footerModel: 'm' }), '已选择: m (pool) · Token: s → d');
  assert.match(_selectionNoticeText({ ...base, dual: true, footerModel: 'other' }), /当前活跃: other/);
});

test('F2 rotation rejects stale entries and wraps through the list', () => {
  const recentModels = [
    { adapter: 'a', model: 'one' },
    { adapter: 'b', model: 'two' },
  ];
  assert.deepEqual(_f2NextSelection({ recentModels, footer: { adapter: 'a', model: 'one' } }), {
    ok: true, adapter: 'b', model: 'two',
  });
  assert.equal(_f2NextSelection({ recentModels, footer: { adapter: 'a', model: 'one' }, isSelectableNow: () => false }).reason, 'stale');
});
