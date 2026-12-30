'use strict';

// apiEnvelope coverage ([DESIGN-ARCH-249] §12): unified success/failure contract.

const { ok, fail, invalidArg, gateDenied, ERROR_CODES } = require('../../src/services/apiEnvelope');

describe('apiEnvelope', () => {
  it('ok() returns the success skeleton with business data under data', () => {
    const body = ok({ regions: [] }, '页面分布已生成');
    expect(body).toEqual({
      success: true,
      code: 'OK',
      message: '页面分布已生成',
      data: { regions: [] },
    });
  });

  it('ok() defaults data to {} and message to 成功', () => {
    const body = ok();
    expect(body.success).toBe(true);
    expect(body.code).toBe('OK');
    expect(body.data).toEqual({});
    expect(body.message).toBe('成功');
  });

  it('fail() returns the failure skeleton with code/message/hint/status', () => {
    const body = fail('NOT_FOUND', { ctx: 'D:/no/such.md' });
    expect(body).toEqual({
      success: false,
      code: 'NOT_FOUND',
      message: '目标不存在：D:/no/such.md',
      hint: '先确认目标真实存在（GET 查询），再执行写操作',
      status: 404,
    });
  });

  it('fail() falls back to INTERNAL_ERROR for unknown codes (never crashes)', () => {
    const body = fail('SOME_UNKNOWN_CODE');
    expect(body.code).toBe('INTERNAL_ERROR');
    expect(body.status).toBe(500);
    expect(body.message).toContain('（无上下文）');
  });

  it('fail() injects context into the message template', () => {
    const body = fail('TOO_LARGE', { ctx: 'batch 步数 51 > 50' });
    expect(body.message).toBe('载荷超限：batch 步数 51 > 50');
    expect(body.status).toBe(413);
  });

  it('fail() allows hint and message overrides', () => {
    const body = fail('GATE_DENIED', { ctx: 'off', hint: '自定义指引', message: '自定义消息' });
    expect(body.message).toBe('自定义消息');
    expect(body.hint).toBe('自定义指引');
  });

  it('invalidArg() maps to INVALID_ARG(400)', () => {
    const body = invalidArg('act 需要 body.op');
    expect(body.code).toBe('INVALID_ARG');
    expect(body.status).toBe(400);
    expect(body.message).toBe('请求参数不合法：act 需要 body.op');
  });

  it('gateDenied() maps to GATE_DENIED(403) with the desktop-control hint', () => {
    const body = gateDenied('KHY_DESKTOP_CONTROL=off');
    expect(body.code).toBe('GATE_DENIED');
    expect(body.status).toBe(403);
    expect(body.hint).toContain('KHY_DESKTOP_CONTROL');
  });

  it('ERROR_CODES covers the documented codes with status/message/hint', () => {
    for (const code of ['INVALID_ARG', 'NOT_FOUND', 'GATE_DENIED', 'TOO_LARGE', 'UPSTREAM_ERROR', 'INTERNAL_ERROR']) {
      const spec = ERROR_CODES[code];
      expect(typeof spec.status).toBe('number');
      expect(typeof spec.message).toBe('string');
      expect(typeof spec.hint).toBe('string');
    }
  });
});
