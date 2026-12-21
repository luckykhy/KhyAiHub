'use strict';

const test = require('node:test');
const assert = require('node:assert');

const live = require('./liveCards');
const { cjkWidth } = require('./wrapCjk');

test('liveCards.thinkingRows renders an active ThinkCard with spinner', () => {
  const rows = live.thinkingRows({
    text: '第一步\n\n第二步\n\n第三步',
    status: 'thinking',
    startedAt: 1000,
    now: 4200,
    cols: 80,
  });
  assert.equal(rows[0].card, 'think');
  assert.ok(rows[0].text.includes('思考中 ◐'));
  assert.ok(rows[0].text.includes('3. 第三步'));
  assert.ok(rows.length >= 4);
  for (const r of rows) assert.ok(cjkWidth(r.text) <= 80);
});

test('liveCards.toolRows produces yellow tool card rows', () => {
  const rows = live.toolRows(
    [
      {
        name: 'Read',
        input: { file_path: 'package.json' },
        result: { success: true, text: 'ok' },
        durationMs: 2,
      },
    ],
    { cols: 80 }
  );
  assert.equal(rows[0].card, 'tool');
  assert.ok(rows[0].text.startsWith('│ ▸ '));
  assert.ok(rows[0].text.includes('[Enter 展开]'));
});

test('liveCards.permissionRows renders the gray system card with y/n/a hint', () => {
  const rows = live.permissionRows(
    { request: { tool_name: 'external_delegation', input: { adapterName: 'CommandCode' } } },
    { cols: 80 }
  );
  assert.equal(rows[0].card, 'system');
  assert.ok(rows[0].text.includes('external_delegation → CommandCode'));
  const flat = rows.map((r) => r.text).join('\n');
  assert.ok(flat.includes('y 允许'));
  assert.ok(flat.includes('n 拒绝'));
  assert.ok(flat.includes('a 本轮全部'));
});
