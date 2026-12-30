'use strict';

// gatewayFailureBlock — fixed-shape failure block snapshot.
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildFailureBlockLines } = require('./gatewayFailureBlock');
const { CODES } = require('./taskErrorClassifier');

function resultFor(overrides = {}) {
  return {
    errorType: 'cancelled',
    attempts: [
      {
        adapterKey: 'commandcode',
        model: 'deepseek/deepseek-v4.1-flash',
        success: false,
        errorType: 'cancelled',
        elapsedMs: 31000,
      },
    ],
    backendAvailability: {
      usableCount: 1,
      usableNames: ['commandcode'],
      disabledCount: 9,
      circuitOpenCount: 0,
      line: '可用后端：仅 1 个（commandcode）；未启用 9 个；熔断中 0 个',
    },
    ...overrides,
  };
}

test('timeout failure block matches fixed structure (headline / 已尝试 / 建议)', () => {
  const lines = buildFailureBlockLines({
    result: resultFor(),
    classification: { code: CODES.CLIENT_TIMEOUT },
    elapsedMs: 31000,
  });
  assert.equal(lines[0], '本轮未成功 · 超时：请求超时（耗时 31s）');
  assert.equal(lines[1], '已尝试：commandcode  deepseek-v4.1-flash  cancelled  31s');
  assert.match(lines[2], /^建议：khy gateway status 查看通道/);
  assert.ok(lines.includes('可用后端：仅 1 个（commandcode）；未启用 9 个；熔断中 0 个'));
  assert.ok(lines.includes('▸ 另有 9 个通道未启用（Enter 查看）'));
});

test('user cancel is shown as 已取消, never as 未成功/连接失败', () => {
  const lines = buildFailureBlockLines({
    result: resultFor({ errorType: 'cancelled', cancelled: true, abortReason: 'Interrupted by user' }),
    classification: { code: CODES.USER_CANCELLED },
    elapsedMs: 2000,
  });
  assert.equal(lines[0], '本轮已取消 · 已取消：已取消（用户中断）（耗时 2.0s）');
  assert.ok(lines[0].includes('已取消'));
  assert.ok(!/本轮未成功|连接失败/.test(lines[0]));
});

test('http_5xx and network blocks use their own class labels', () => {
  const b500 = buildFailureBlockLines({
    result: resultFor({ attempts: [{ adapterKey: 'api', model: 'm', errorType: 'server_error', statusCode: 500, elapsedMs: 1200, success: false }] }),
    classification: { code: CODES.HTTP_5XX },
    elapsedMs: 1200,
  });
  assert.match(b500[0], /本轮未成功 · 服务端错误/);
  const bNet = buildFailureBlockLines({
    result: resultFor(),
    classification: { code: CODES.NETWORK },
    elapsedMs: 800,
  });
  assert.match(bNet[0], /本轮未成功 · 网络异常/);
});
