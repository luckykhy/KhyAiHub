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
  assert.ok(rows[0].text.includes('3 步'));
  // 折叠态只显示摘要行，不再逐条铺开步骤；展开才挂明细
  assert.equal(rows.length, 2);
  assert.ok(!rows.some((r) => r.text.includes('3. 第三步')));
  const expanded = live.thinkingRows({
    text: '第一步\n\n第二步\n\n第三步',
    status: 'thinking',
    startedAt: 1000,
    now: 4200,
    cols: 80,
    expanded: true,
  });
  assert.ok(expanded.some((r) => r.text.includes('3. 第三步')));
  for (const r of [...rows, ...expanded]) assert.ok(cjkWidth(r.text) <= 80);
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

test('liveCards.thinkingRows tags rows with stable keys from the draft stream', () => {
  const opts = {
    text: '第一步\n\n第二步',
    status: 'thinking',
    startedAt: 1000,
    now: 4200,
    cols: 80,
    keyPrefix: 't1:s1',
  };
  const a = live.thinkingRows(opts);
  const b = live.thinkingRows({ ...opts, now: 4600, text: '第一步\n\n第二步\n\n第三步' });
  assert.ok(a.length > 0);
  assert.ok(a[0].key === 't1:s1:0');
  assert.deepEqual(
    a.map((r) => r.key),
    b.slice(0, a.length).map((r) => r.key)
  );
});

test('thinking deltas update one collapsed row (chars/duration) without appending rows', () => {
  const base = { status: 'thinking', startedAt: 1000, cols: 80, keyPrefix: 't1:s1' };
  const a = live.thinkingRows({ ...base, text: 'The user is asking about ', now: 2000 });
  const b = live.thinkingRows({ ...base, text: 'The user is asking about elements that matter', now: 3000 });
  assert.equal(a.length, 2);
  assert.equal(b.length, 2);
  assert.equal(a[0].key, b[0].key);
  assert.equal(b[0].key, 't1:s1:0');
  assert.ok(a[0].text.includes('思考中 ◐'));
  assert.ok(a[0].text.includes('1.0s'));
  assert.ok(b[0].text.includes('思考中 ◐'));
  assert.ok(b[0].text.includes('2.0s'));
  assert.notEqual(a[0].text, b[0].text);
  assert.equal(a[1].text, '╰');
  assert.equal(b[1].text, '╰');
  for (const r of [...a, ...b]) assert.equal(r.card, 'think');
});

test('duplicate activeDraft thinking steps fold into one logical step in the live card', () => {
  const rows = live.thinkingRows({
    steps: [
      { type: 'Thinking', title: 'The user is asking about elements', text: 'The user is asking about elements', startedAt: 1000, completedAt: 2000, durationMs: 1000 },
      { type: 'Thinking', title: 'The user is asking about elements!', text: 'The user is asking about elements!', startedAt: 2000, completedAt: 2600, durationMs: 600 },
    ],
    status: 'done',
    cols: 80,
    expanded: true,
  });
  const flat = rows.map((r) => r.text).join('\n');
  assert.ok(rows[0].text.includes('思考 · 1 步'));
  assert.ok(rows[0].text.includes('1.6s'));
  assert.ok(flat.includes('1. The user is asking about elements'));
  assert.ok(!flat.includes('2. The user is asking'));
  assert.equal((flat.match(/The user is asking/g) || []).length, 1);
});
