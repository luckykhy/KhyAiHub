import { describe, it, expect } from 'vitest';
import { describeFailure } from './describeFailure';

function httpError(status, body = {}) {
  return { response: { status, data: body } };
}

describe('describeFailure', () => {
  it('maps 429 to the rate-limit sentence with a fix', () => {
    expect(describeFailure(httpError(429))).toContain('限流 (429)');
    expect(describeFailure(httpError(429))).toContain('15 分钟');
  });

  it('maps 403 and keeps the backend code in parentheses', () => {
    const out = describeFailure(httpError(403, { code: 'PERMISSION_DENIED' }));
    expect(out).toContain('403');
    expect(out).toContain('PERMISSION_DENIED');
    expect(out).toContain('管理员');
  });

  it('maps 401 to re-login guidance', () => {
    expect(describeFailure(httpError(401))).toContain('401');
    expect(describeFailure(httpError(401))).toContain('重新登录');
  });

  it('maps 400 to the server message plus the caller fallback', () => {
    const out = describeFailure(httpError(400, { message: '请填写所有必填字段' }), '补齐字段后再提交');
    expect(out).toContain('请填写所有必填字段');
    expect(out).toContain('400');
    expect(out).toContain('补齐字段后再提交');
  });

  it('falls back to the generic 400 message when the server sent nothing', () => {
    const out = describeFailure(httpError(400), '检查输入');
    expect(out).toContain('输入不合法');
    expect(out).toContain('检查输入');
  });

  it('maps 5xx to an upstream sentence carrying the code', () => {
    const out = describeFailure(httpError(503));
    expect(out).toContain('上游异常 (503)');
    expect(out).toContain('khy doctor');
  });

  it('treats a network-like error message as a connection failure', () => {
    expect(describeFailure({ message: '网络连接异常：无法访问 /api/x' })).toContain('网络连接失败');
    expect(describeFailure({ message: 'ECONNREFUSED 127.0.0.1:3000' })).toContain('网络连接失败');
  });

  it('surfaces the server message for an unclassified status', () => {
    const out = describeFailure(httpError(409, { message: '订单已取消，不可再操作' }));
    expect(out).toContain('订单已取消');
  });

  it('never returns an empty string', () => {
    expect(describeFailure(undefined)).not.toBe('');
    expect(describeFailure(null)).not.toBe('');
    expect(describeFailure({})).not.toBe('');
    expect(describeFailure(httpError(204))).not.toBe('');
  });

  it('every message carries an actionable clause', () => {
    // The contract is {问题}：{识别码}，{修复}. At minimum each answer must be
    // longer than a bare status, i.e. it tells the user what to do.
    for (const status of [400, 401, 403, 404, 409, 429, 500, 502, 503]) {
      const out = describeFailure(httpError(status, { code: 'X_CODE' }), '做点什么');
      expect(out.length, `status ${status}`).toBeGreaterThan(12);
      expect(out).toContain('：');
    }
  });
});

// The Khy envelope nests the truth under `error` and has NO top-level `message`.
// `String(body?.error)` on that shape yields "[object Object]", which is what the
// user used to see. No test in this file ever fed an object-shaped `error`, which
// is exactly why the defect survived — these cases close that hole.
describe('describeFailure against the Khy envelope', () => {
  it('surfaces the server sentence instead of [object Object]', () => {
    const out = describeFailure(httpError(400, { error: { code: 'INVALID_ARGUMENT', message: '用户名不能为空' } }), '补齐字段');
    expect(out).toContain('用户名不能为空');
    expect(out).not.toContain('[object Object]');
  });

  it('reads the string-error shape too', () => {
    const out = describeFailure(httpError(400, { error: '该密钥已存在' }), '换一个');
    expect(out).toContain('该密钥已存在');
    expect(out).not.toContain('[object Object]');
  });

  it('keeps the server code in parentheses for the 403 branch', () => {
    const out = describeFailure(httpError(403, { error: { code: 'PERMISSION_DENIED', message: '需要管理员权限' } }));
    expect(out).toContain('PERMISSION_DENIED');
    expect(out).toContain('403');
    expect(out).not.toContain('[object Object]');
  });

  it('tells a missing account apart from a wrong password', () => {
    const missing = describeFailure(httpError(401, { error: { code: 'AUTH_USER_NOT_FOUND', message: '用户名不存在' } }));
    const wrong = describeFailure(httpError(401, { error: { code: 'AUTH_INVALID', message: '用户名或密码错误' } }));
    expect(missing).toContain('账号不存在');
    expect(missing).toContain('AUTH_USER_NOT_FOUND');
    expect(missing).not.toBe(wrong);
  });

  it('orders AUTH_USER_NOT_FOUND ahead of the generic 401 branch', () => {
    const out = describeFailure(httpError(401, { error: { code: 'AUTH_USER_NOT_FOUND', message: '用户名不存在' } }));
    expect(out).toContain('账号不存在');
    expect(out).not.toContain('重新登录');
  });

  it('still reads the flat fallback envelope', () => {
    const out = describeFailure(httpError(400, { message: 'Invalid credentials' }), '检查输入');
    expect(out).toContain('Invalid credentials');
  });
});
