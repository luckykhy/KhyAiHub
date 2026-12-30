import { describe, expect, it, vi, beforeEach } from 'vitest';
import {
  resolveCapabilities,
  splitAccount,
  getAuthCapabilities,
  resetAuthCapabilities,
  mapLoginError,
} from './auth.js';

const mockGet = vi.fn();
vi.mock('./request', () => ({ default: { get: (...args) => mockGet(...args) } }));

// The whole point of this module is that the login page never guesses. The
// assertions below pin both halves of that contract: a partial server reply
// keeps the unsafe defaults, and a total outage degrades to the same shape.
describe('resolveCapabilities', () => {
  it('unwraps the apiResponse envelope', () => {
    const caps = resolveCapabilities({ data: { passwordLogin: true }, success: true });
    expect(caps.passwordLogin).toBe(true);
  });

  it('defaults to the least permissive shape when the server is unreachable', () => {
    const caps = resolveCapabilities(null);
    expect(caps.passwordLogin).toBe(true);
    expect(caps.defaultAdminAvailable).toBe(false);
    expect(caps.passwordReset).toEqual({ mode: 'none' });
    expect(caps.qrLogin.enabled).toBe(false);
  });

  it('fills only the missing keys from the fallback', () => {
    const caps = resolveCapabilities({ defaultAdminAvailable: true });
    expect(caps.defaultAdminAvailable).toBe(true);
    expect(caps.passwordReset).toEqual({ mode: 'none' });
    expect(caps.registration).toBe(false);
  });

  it('lets a real mode override the fallback, so the link actually appears', () => {
    const caps = resolveCapabilities({ passwordReset: { mode: 'security-question' } });
    expect(caps.passwordReset.mode).toBe('security-question');
  });
});

describe('splitAccount', () => {
  it('sends an address as email, since a username lookup would miss it', () => {
    expect(splitAccount('a@b.com')).toEqual({ email: 'a@b.com' });
  });

  it('sends anything without @ as username', () => {
    expect(splitAccount(' alice ')).toEqual({ username: 'alice' });
  });

  it('returns nothing for blank input', () => {
    expect(splitAccount('')).toEqual({});
    expect(splitAccount(null)).toEqual({});
  });
});

describe('getAuthCapabilities', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetAuthCapabilities();
  });

  it('hits /api/auth/capabilities once and silently', async () => {
    mockGet.mockResolvedValueOnce({ data: { data: { passwordLogin: true } } });
    const caps = await getAuthCapabilities();
    expect(mockGet).toHaveBeenCalledWith('/api/auth/capabilities', { silent: true });
    expect(caps.passwordLogin).toBe(true);
  });

  it('reuses the cached promise across callers', async () => {
    mockGet.mockResolvedValueOnce({ data: { data: {} } });
    const [a, b] = await Promise.all([getAuthCapabilities(), getAuthCapabilities()]);
    expect(a).toBe(b);
    expect(mockGet).toHaveBeenCalledTimes(1);
  });

  it('falls back instead of throwing when the endpoint is missing', async () => {
    mockGet.mockRejectedValueOnce(new Error('404'));
    const caps = await getAuthCapabilities();
    expect(caps.passwordReset).toEqual({ mode: 'none' });
    expect(caps.defaultAdminAvailable).toBe(false);
  });

  it('recovers after a reset', async () => {
    mockGet.mockRejectedValueOnce(new Error('down'));
    await getAuthCapabilities();
    resetAuthCapabilities();
    mockGet.mockResolvedValueOnce({ data: { data: { registration: true } } });
    expect((await getAuthCapabilities()).registration).toBe(true);
    expect(mockGet).toHaveBeenCalledTimes(2);
  });
});

// The whole point of this mapper is that the login page never guesses. The
// assertions below pin the two halves of that contract: a missing account and a
// wrong password are two different truths, and BOTH envelope shapes the backend
// can emit are read — the Khy `error:{code,message}` nest and the flat
// `message` fallback. Reading only the flat field is the bug that made
// "账号不存在" render as "用户名或密码错误".
describe('mapLoginError', () => {
  const nested = (code, message) => ({
    response: { status: 401, data: { success: false, error: { code, message, category: 'auth' } } },
  });

  it('says the account does not exist when the backend says so', () => {
    const msg = mapLoginError(nested('AUTH_USER_NOT_FOUND', '用户名不存在：请检查拼写或改用邮箱登录；没有账号请先注册'));
    expect(msg).toContain('账号不存在');
    expect(msg).toContain('AUTH_USER_NOT_FOUND');
  });

  it('does not collapse a missing account into the wrong-password answer', () => {
    const missing = mapLoginError(nested('AUTH_USER_NOT_FOUND', '用户名不存在'));
    const wrong = mapLoginError(nested('AUTH_INVALID', '用户名或密码错误'));
    expect(missing).not.toBe(wrong);
    expect(missing).not.toContain('用户名或密码错误');
  });

  it('keeps the wrong-password answer byte-identical', () => {
    const msg = mapLoginError(nested('AUTH_INVALID', '用户名或密码错误'));
    expect(msg).toBe('认证失败 (401)：用户名或密码错误，请核对后重试；默认管理员初始密码见本机凭据文件');
  });

  it('still reads the flat fallback envelope (errorHandler / ai-backend shape)', () => {
    const msg = mapLoginError({ response: { status: 401, data: { message: 'Invalid credentials' } } });
    expect(msg).toBe('认证失败 (401)：用户名或密码错误，请核对后重试；默认管理员初始密码见本机凭据文件');
  });

  it('orders AUTH_USER_NOT_FOUND ahead of the generic 401 branch', () => {
    // Both arrive as 401; only the code separates them.
    const msg = mapLoginError(nested('AUTH_USER_NOT_FOUND', '用户名不存在'));
    expect(msg).toContain('账号不存在');
    expect(msg).not.toContain('认证失败 (401)');
  });

  it('preserves the 403 / 429 / network branches', () => {
    expect(mapLoginError({ response: { status: 403, data: {} } })).toContain('账户不可用 (403)');
    expect(mapLoginError({ response: { status: 429, data: {} } })).toContain('限流 (429)');
    expect(mapLoginError(new Error('Network Error'))).toContain('网络连接失败');
  });
});
