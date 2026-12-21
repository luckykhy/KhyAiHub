'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { hasYoloStartupInQuery, useCardUiState } = require('./useCardUiState');
const sysEvents = require('../systemEvents');

test('hasYoloStartupInQuery detects startup text in streaming and committed messages', () => {
  assert.equal(hasYoloStartupInQuery(null, sysEvents), false);
  assert.equal(
    hasYoloStartupInQuery({ streaming: { text: '[YOLO MODE] cmdc started…' } }, sysEvents),
    true
  );
  assert.equal(
    hasYoloStartupInQuery(
      { messages: [{ role: 'assistant', content: 'x', timeline: [{ type: 'text', text: 'x' }] }] },
      sysEvents
    ),
    false
  );
  assert.equal(typeof useCardUiState, 'function');
});
