'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  _decisionHoverHandler,
  _inlineTranscriptEnabled,
  _lineFpAt,
  _menuHoverEnabled,
  _selectEnabled,
  _wheelScrollEnabled,
} = require('./appInteractionGates');

test('interaction gates default on and honor explicit off words', () => {
  const cases = [
    [_inlineTranscriptEnabled, 'KHY_INLINE_TRANSCRIPT'],
    [_menuHoverEnabled, 'KHY_MENU_HOVER'],
    [_selectEnabled, 'KHY_SELECT'],
    [_wheelScrollEnabled, 'KHY_MOUSE_WHEEL'],
  ];
  for (const [gate, key] of cases) {
    assert.equal(gate({}), true);
    assert.equal(gate({ [key]: '0' }), false);
  }
});

test('line fingerprints return only valid in-range rows', () => {
  assert.equal(_lineFpAt(['a', 'b'], 1), 'b');
  assert.equal(_lineFpAt(['a'], 2), undefined);
  assert.equal(_lineFpAt(null, 0), undefined);
});

test('decision hover handler is attached only to decision rows', () => {
  assert.equal(_decisionHoverHandler(0, [], () => {}), null);
  const handler = _decisionHoverHandler(0, [{ kind: 'decision' }], () => {});
  assert.equal(typeof handler.onMouseOver, 'function');
  assert.equal(typeof handler.onMouseOut, 'function');
});
