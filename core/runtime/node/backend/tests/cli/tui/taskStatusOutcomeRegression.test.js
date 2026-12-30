'use strict';

const test = require('node:test');
const assert = require('node:assert');
const ts = require('../../../../../../../terminal/src/cli/tui/taskStatus');

test('loop failure propagated as errorType / failure reply never reports succeeded', () => {
  assert.equal(
    ts.deriveOutcomeStatus({
      result: {
        errorType: 'http_4xx',
        reply: '我暂时无法直接读取图片(.png) —— 当前模型/通道读不了这种格式。',
      },
    }),
    'failed'
  );
  assert.equal(
    ts.deriveOutcomeStatus({ result: { reply: '附件没有解析成功，请重新上传' } }),
    'failed'
  );
  assert.equal(
    ts.deriveOutcomeStatus({ result: { reply: '本轮未成功 · 超时\n建议：khy gateway status' } }),
    'failed'
  );
  assert.equal(ts.deriveOutcomeStatus({ result: { success: true, reply: '4' } }), 'succeeded');
});

test('partial outcome is preserved from explicit taskStatus or loop limit flags', () => {
  assert.equal(ts.deriveOutcomeStatus({ result: { success: false, taskStatus: 'partial' } }), 'partial');
  assert.equal(ts.deriveOutcomeStatus({ result: { taskStatus: 'partial' } }), 'partial');
  assert.equal(
    ts.deriveOutcomeStatus({ result: { success: false, loopStoppedByLimit: true } }),
    'partial'
  );
  assert.equal(ts.taskStatusLabel('partial'), '◐ 本轮部分完成');
  assert.equal(ts.previousTurnLabel('partial'), '上一轮 ◐ 部分完成');
});
