// serverErrorText — the single reader for "what did the server actually say".
//
// These cases exist because the repo emits THREE incompatible error envelopes and
// the views used to each grow their own `data?.message || data?.error` read. For
// the most common shape (Khy envelope) both of those fields are wrong — one is
// absent, the other is an object — so the server's Chinese sentence never reached
// the user and "[object Object]" did. Pin all three shapes here.
import { describe, expect, it } from 'vitest';
import { serverMessageOf, serverCodeOf, errorText } from './serverErrorText.js';

const KHY = (code, message, extra = {}) => ({
  success: false,
  error: { code, message, category: 'auth', severity: 'error', ...extra },
});

const axiosLike = (status, data) => ({ response: { status, data } });

describe('serverMessageOf', () => {
  it('reads the Khy envelope, where the truth is nested under `error`', () => {
    expect(serverMessageOf(KHY('AUTH_INVALID', '用户名或密码错误'))).toBe('用户名或密码错误');
  });

  it('reads the string-error shape (routes/wx.js and friends)', () => {
    expect(serverMessageOf({ success: false, error: '扫码绑定失败，请重试' })).toBe('扫码绑定失败，请重试');
  });

  it('reads the flat fallback envelope (errorHandler / ai-backend)', () => {
    expect(serverMessageOf({ success: false, message: 'Invalid credentials' })).toBe('Invalid credentials');
  });

  it('returns empty for the shapes that carry no sentence', () => {
    expect(serverMessageOf(undefined)).toBe('');
    expect(serverMessageOf(null)).toBe('');
    expect(serverMessageOf({})).toBe('');
    // An object `error` with no message is NOT "[object Object]".
    expect(serverMessageOf({ error: { code: 'X' } })).toBe('');
    expect(serverMessageOf({ error: {} })).toBe('');
    expect(serverMessageOf({ message: '   ' })).toBe('');
  });

  it('never stringifies an object into the message', () => {
    const msg = serverMessageOf(KHY('AUTH_INVALID', '用户名不存在'));
    expect(msg).not.toContain('[object Object]');
  });
});

describe('serverCodeOf', () => {
  it('pulls the server-side classification out of the Khy envelope', () => {
    expect(serverCodeOf(KHY('AUTH_USER_NOT_FOUND', '用户名不存在'))).toBe('AUTH_USER_NOT_FOUND');
  });

  it('is empty when the server sent no code', () => {
    expect(serverCodeOf({ success: false, message: 'x' })).toBe('');
    expect(serverCodeOf({ error: 'a string' })).toBe('');
    expect(serverCodeOf(undefined)).toBe('');
  });
});

describe('errorText', () => {
  it('prefers the server sentence over the axios boilerplate', () => {
    const err = { ...axiosLike(400, KHY('INVALID_ARGUMENT', '用户名不能为空')), message: 'Request failed with status code 400' };
    expect(errorText(err)).toBe('用户名不能为空');
  });

  it('falls back to the local message, then the caller fallback', () => {
    expect(errorText({ message: 'Network Error' })).toBe('Network Error');
    expect(errorText({}, '保存失败')).toBe('保存失败');
    expect(errorText(null, '保存失败')).toBe('保存失败');
  });

  it('does not leak an Error object into the string', () => {
    const err = { response: { status: 500, data: { error: { code: 'INTERNAL' } } } };
    expect(errorText(err, '操作失败')).toBe('操作失败');
  });
});
