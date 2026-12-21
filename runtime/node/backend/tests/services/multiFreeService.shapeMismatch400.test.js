'use strict';

/**
 * multiFreeService.shapeMismatch400.test.js — 形状不匹配的 400 不走剥 tools 重试。
 *
 * 实测(2026-12-15):commandcode.ai 免费池混装两种形状,池轮换到 claude-opus-4-8 时
 * 用 OpenAI /chat/completions 发请求,上游确定性 400:
 *   `Model "claude-opus-4-8" must be called via /provider/v1/messages (Anthropic
 *    Messages shape).` code=unsupported_model
 * 旧路径:剥 tools 重试 → 同形状再 400 → 白付一次往返 → 池内无候选 → 回落通道,
 * 真实原因被掩盖成「Claude API Key 失效」。修复:_retryWithoutTools 对这类 400
 * 直接早退,attempt 立刻失败交给池轮换。
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const svc = require('../../src/services/multiFreeService');

// 真实上游报文(逐字,来自 cc_req_dump 期间的直连探测)
const REAL_BODY = {
  error: {
    message:
      'Model "claude-opus-4-8" must be called via /provider/v1/messages (Anthropic Messages shape).',
    type: 'invalid_request_error',
    param: 'model',
    code: 'unsupported_model',
  },
};

function errWith(status, data) {
  return { response: { status, data }, message: `Request failed with status code ${status}` };
}

describe('_errMeansModelShapeUnsupported — 400 归因判据', () => {
  test('真实 commandcode.ai 报文(code=unsupported_model)命中', () => {
    assert.equal(svc._errMeansModelShapeUnsupported(errWith(400, REAL_BODY)), true);
  });

  test('"must be called via … messages" 报文命中(即使 code 字段缺失)', () => {
    assert.equal(
      svc._errMeansModelShapeUnsupported(
        errWith(400, { error: { message: 'this model must be called via /v1/messages' } })
      ),
      true
    );
  });

  test('普通 payload 拒收(工具/参数问题)绝不命中', () => {
    assert.equal(
      svc._errMeansModelShapeUnsupported(
        errWith(400, { error: { message: 'tools is not supported for this model' } })
      ),
      false
    );
    assert.equal(
      svc._errMeansModelShapeUnsupported(
        errWith(400, { error: { message: 'Unrecognized request argument: stream_options' } })
      ),
      false
    );
  });

  test('空报文/读不到体 → false(保守回退,照旧走剥 tools 重试)', () => {
    assert.equal(svc._errMeansModelShapeUnsupported(errWith(400, '')), false);
    assert.equal(svc._errMeansModelShapeUnsupported({ response: { status: 400 } }), false);
    assert.equal(svc._errMeansModelShapeUnsupported(undefined), false);
  });

  test('字符串形态的错误体也能识别', () => {
    assert.equal(
      svc._errMeansModelShapeUnsupported(errWith(400, JSON.stringify(REAL_BODY))),
      true
    );
  });
});
