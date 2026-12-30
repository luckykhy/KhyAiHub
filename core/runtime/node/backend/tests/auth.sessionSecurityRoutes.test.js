'use strict';

const express = require('express');
const request = require('supertest');

const mockAuthContext = {
  user: null,
  auth: null,
  session: null,
};

const mockModels = {
  User: {
    findOne: jest.fn(),
    create: jest.fn(),
    findByPk: jest.fn(),
  },
};

const mockUserLogService = {
  logUserAction: jest.fn().mockResolvedValue(null),
};

const mockAuthSessionService = {
  issueSessionForUser: jest.fn(),
  createAuthResponseData: jest.fn(),
  notePasswordChanged: jest.fn(),
  revokeUserSessions: jest.fn(),
  invalidateLegacyTokens: jest.fn(),
  serializeSession: jest.fn(() => null),
};

jest.mock('../src/models', () => mockModels);
jest.mock('../src/services/userLogService', () => mockUserLogService);
jest.mock('../src/services/authSessionService', () => mockAuthSessionService);
jest.mock('../src/services/instrumentSyncService', () => ({
  onLogin: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../src/middleware/auth', () => ({
  authMiddleware: (req, res, next) => {
    req.user = mockAuthContext.user;
    req.auth = mockAuthContext.auth;
    req.authSession = mockAuthContext.session;
    next();
  },
}));

const authRoutes = require('../src/routes/auth');
const passwordResetRoutes = require('../src/routes/passwordReset');

function createJsonApp(router) {
  const app = express();
  app.use(express.json());
  app.use('/', router);
  return app;
}

// Error shape note: apiResponse.fail() builds the KhyError envelope
// { success:false, error:{ code, message, … } } — the message is nested under
// `error`, not at the top level. Asserting `body.message` used to pass against
// an older flat envelope and then went stale; the code assertion below keeps the
// contract pinned so a future envelope change fails the test instead of
// silently passing.
describe('auth route session security', () => {
  const authApp = createJsonApp(authRoutes);
  const passwordResetApp = createJsonApp(passwordResetRoutes);

  beforeEach(() => {
    jest.clearAllMocks();
    mockAuthContext.user = null;
    mockAuthContext.auth = null;
    mockAuthContext.session = null;
    mockAuthSessionService.revokeUserSessions.mockResolvedValue({ revokedCount: 0 });
    mockAuthSessionService.invalidateLegacyTokens.mockResolvedValue({});
    mockAuthSessionService.notePasswordChanged.mockResolvedValue({});
  });

  test('POST /login rejects disabled users before issuing a session', async () => {
    const user = {
      id: 7,
      username: 'blocked-user',
      role: 'user',
      status: 'banned',
      comparePassword: jest.fn().mockResolvedValue(true),
      update: jest.fn().mockResolvedValue(undefined),
    };
    mockModels.User.findOne.mockResolvedValue(user);

    const res = await request(authApp)
      .post('/login')
      .send({ username: 'blocked-user', password: 'secret123' });

    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('PERMISSION_DENIED');
    expect(res.body.error.message).toBe('账户已被禁用');
    expect(mockAuthSessionService.issueSessionForUser).not.toHaveBeenCalled();
  });

  // A missing account and a wrong password are two different truths. Both stay
  // 401 so the HTTP contract (and authLimiter behaviour) is unchanged; only the
  // code and the message separate them. See the security trade-off comment above
  // the not-found branch in src/routes/auth.js.
  test('POST /login tells a missing account apart from a wrong password', async () => {
    mockModels.User.findOne.mockResolvedValue(null);

    const missing = await request(authApp)
      .post('/login')
      .send({ username: 'ghost-user', password: 'whatever123' });

    expect(missing.status).toBe(401);
    expect(missing.body.success).toBe(false);
    expect(missing.body.error.code).toBe('AUTH_USER_NOT_FOUND');
    expect(missing.body.error.message).not.toBe('用户名或密码错误');
    expect(missing.body.error.message).toContain('用户名不存在');

    const wrongPasswordUser = {
      id: 11,
      username: 'real-user',
      role: 'user',
      status: 'active',
      comparePassword: jest.fn().mockResolvedValue(false),
      update: jest.fn().mockResolvedValue(undefined),
    };
    mockModels.User.findOne.mockResolvedValue(wrongPasswordUser);

    const wrong = await request(authApp)
      .post('/login')
      .send({ username: 'real-user', password: 'wrong-password' });

    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe('AUTH_INVALID');
    expect(wrong.body.error.message).toBe('用户名或密码错误');
    expect(wrong.body.error.code).not.toBe(missing.body.error.code);
  });

  // Registration is functional, not cosmetic: an unregistered code silently falls
  // back to CODES.UNKNOWN, which shows up as category 'unknown' and
  // recoverable:false on the wire. This also pins the *vendor* copy of the CODES
  // table, because core/runtime/node/backend/node_modules/@khy/shared is a junction to
  // vendor/shared — editing only the substrate twin would leave live HTTP on
  // UNKNOWN while the upstream table looked correct. No guard checks that today.
  test('AUTH_USER_NOT_FOUND is registered in the vendor CODES table', () => {
    const { CODES } = require('../vendor/shared/src/errorEnvelope');
    expect(CODES.AUTH_USER_NOT_FOUND).toBeDefined();
    expect(CODES.AUTH_USER_NOT_FOUND.category).toBe('auth');
    expect(CODES.AUTH_USER_NOT_FOUND.recoverable).toBe(true);

    const substrate = require('../../../substrate/platform/packages/shared/src/errorEnvelope');
    expect(Object.keys(substrate.CODES).sort()).toEqual(Object.keys(CODES).sort());
  });

  test('POST /change-password invalidates legacy tokens even without a current db session', async () => {
    const user = {
      id: 9,
      username: 'legacy-user',
      comparePassword: jest.fn(async (password) => password === 'oldpass123'),
      update: jest.fn().mockResolvedValue(undefined),
    };
    mockAuthContext.user = user;
    mockAuthContext.auth = { legacy: true };
    mockAuthContext.session = null;
    mockAuthSessionService.revokeUserSessions.mockResolvedValue({ revokedCount: 2 });

    const res = await request(authApp)
      .post('/change-password')
      .send({
        currentPassword: 'oldpass123',
        newPassword: 'newpass123',
        confirmPassword: 'newpass123',
      });

    expect(res.status).toBe(200);
    expect(mockAuthSessionService.notePasswordChanged).toHaveBeenCalledWith(9);
    expect(mockAuthSessionService.invalidateLegacyTokens).toHaveBeenCalledWith(9, 'password_change');
  });

  test('POST /reset blocks password reset for inactive accounts', async () => {
    const user = {
      id: 12,
      username: 'inactive-user',
      status: 'inactive',
      securityQuestion: 'question',
      securityAnswer: 'hashed-answer',
      compareSecurityAnswer: jest.fn().mockResolvedValue(true),
    };
    mockModels.User.findOne.mockResolvedValue(user);

    const res = await request(passwordResetApp)
      .post('/reset')
      .send({
        username: 'inactive-user',
        securityAnswer: 'secret-answer',
        newPassword: 'newpass123',
      });

    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('PERMISSION_DENIED');
    expect(res.body.error.message).toBe('账户当前不可重置密码，请联系管理员');
    expect(mockAuthSessionService.revokeUserSessions).not.toHaveBeenCalled();
  });
});
