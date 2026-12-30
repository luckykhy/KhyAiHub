'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { projectCardTranscript } = require('../../../../../../../terminal/src/cli/tui/cardTranscript');
const live = require('../../../../../../../terminal/src/cli/tui/liveCards');

function frameRows(streamThinking) {
  const rec = projectCardTranscript(
    [
      {
        role: 'assistant',
        uuid: 'a1',
        content: '回答正文',
        timeline: [{ type: 'text', text: '回答正文' }],
      },
    ],
    { cols: 80 }
  );
  const card = live
    .thinkingRows({
      text: streamThinking,
      status: 'thinking',
      startedAt: 1000,
      now: 2500,
      cols: 80,
    })
    .map((r) => r.text);
  return { base: rec.lines, card, lines: ['  top', ...rec.lines, '', ...card] };
}

test('streaming thinking append only changes rows inside the ThinkCard', () => {
  const a = frameRows('步骤一 你好');
  const b = frameRows('步骤一 你好 世界');
  assert.equal(a.card.length, b.card.length, 'same card height at 1 step');
  assert.equal(a.lines.length, b.lines.length);
  const changed = [];
  for (let i = 0; i < a.lines.length; i++) {
    if (a.lines[i] !== b.lines[i]) changed.push(i);
  }
  // Base committed lines (top + answer) stay byte-identical.
  for (let i = 0; i < a.base.length + 1; i++) {
    assert.equal(a.lines[i], b.lines[i]);
  }
  const cardStart = a.lines.length - a.card.length;
  for (const idx of changed) assert.ok(idx >= cardStart, `line ${idx} outside card changed`);
  assert.ok(changed.length > 0, 'card content did change');
});
