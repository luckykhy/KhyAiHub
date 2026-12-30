'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  extractStartupEvents,
  isStartupLogLine,
  isPermissionNoticeContent,
  buildPermissionCardText,
  buildDecisionCardText,
  buildSystemCardLines,
  quickDecision,
} = require('./systemEvents');

test('extracts [YOLO MODE] cmdc started line into a yolo startup event', () => {
  const r = extractStartupEvents('hello\n[YOLO MODE] cmdc started…\nworld');
  assert.equal(r.text, 'hello\nworld');
  assert.equal(r.events.length, 1);
  assert.equal(r.events[0].label, '启动 · yolo 模式已开启');
  assert.equal(r.events[0].yolo, true);
  assert.equal(isStartupLogLine('  [YOLO MODE] cmdc started…'), true);
  assert.equal(isStartupLogLine('normal answer'), false);
  assert.equal(extractStartupEvents('normal').events.length, 0);
});

test('permission notice content is recognized and turned into a system card', () => {
  assert.equal(isPermissionNoticeContent('· ⚠ 需要授权 · bash · 执行 · process'), true);
  assert.equal(isPermissionNoticeContent('· 已切换模型'), false);
  const card = buildPermissionCardText({
    request: {
      tool_name: 'external_delegation',
      input: { adapter: 'commandcode', adapterName: 'CommandCode' },
    },
  });
  assert.equal(card.text, '⚠ 需要授权 · external_delegation → CommandCode');
  assert.ok(card.hint.includes('y 允许'));
  const lines = buildSystemCardLines({ text: card.text, hint: card.hint, cols: 80 });
  assert.ok(lines[0].startsWith('│ ⚠ 需要授权'));
});

test('decision record renders verdict + tool + args', () => {
  const txt = buildDecisionCardText({ decision: 'allow', tool: 'bash', argSummary: 'ls' });
  assert.ok(txt.includes('已批准'));
  assert.ok(txt.includes('bash'));
});

test('quickDecision maps y/n/a for L1 and L2 requests', () => {
  const l1 = { request: { tool_name: 'bash', input: {} } };
  assert.equal(quickDecision(l1, 'y'), true);
  assert.equal(quickDecision(l1, 'n'), false);
  assert.equal(quickDecision(l1, 'a'), 'always');
  const l2 = { request: { tool_name: 'bash', input: { level: 'L2', requireTyped: 'YES' } } };
  assert.deepStrictEqual(quickDecision(l2, 'y'), { behavior: 'allow', typed: 'YES' });
  assert.deepStrictEqual(quickDecision(l2, 'a'), {
    behavior: 'allow-always',
    typed: 'YES',
    scope: 'session',
  });
  assert.equal(quickDecision(l1, 'x'), undefined);
});
