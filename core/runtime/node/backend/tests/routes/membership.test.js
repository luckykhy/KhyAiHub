'use strict';

const crypto = require('crypto');
const express = require('express');
const request = require('supertest');

jest.mock('../../src/models', () => ({
  User: {
    findOne: jest.fn(),
    create: jest.fn(),
    findByPk: jest.fn(),
    findAll: jest.fn(),
  },
  UserAuthState: {
    findOne: jest.fn(),
    findByPk: jest.fn(),
    findOrCreate: jest.fn(),
    create: jest.fn(),
  },
}));

jest.mock('../../src/services/authSessionService', () => ({
  authenticateAccessToken: jest.fn(),
  issueSessionForUser: jest.fn(),
  createAuthResponseData: jest.fn(),
}));

jest.mock('../../src/services/userLogService', () => ({
  logUserAction: jest.fn().mockResolvedValue(true),
}));

const { User, UserAuthState } = require('../../src/models');
const authSessionService = require('../../src/services/authSessionService');
const UserLogService = require('../../src/services/userLogService');
const membershipRouter = require('../../src/routes/membership');

function makeUser(overrides = {}) {
  const user = {
    id: 1,
    username: 'member',
    email: 'member@example.com',
    role: 'user',
    membershipTier: 'normal',
    status: 'active',
    ...overrides,
    update: jest.fn(async function update(patch) {
      Object.assign(this, patch);
      return this;
    }),
    toJSON() {
      const { update, ...safe } = this;
      return safe;
    },
  };
  return user;
}

function signAssertion(phone, secret, overrides = {}) {
  const timestamp = overrides.timestamp ?? Date.now();
  const nonce = overrides.nonce || crypto.randomUUID();
  const signature = crypto.createHmac('sha256', secret).update(`${phone}.${timestamp}.${nonce}`).digest('hex');
  return `${timestamp}.${nonce}.${signature}`;
}

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/membership', membershipRouter);
  return app;
}

describe('membership routes', () => {
  let app;
  let originalSecret;
  let originalAdminPhones;
  let originalTiers;
  let mockStateUpdate;

  beforeEach(() => {
    jest.clearAllMocks();
    mockStateUpdate = jest.fn().mockResolvedValue(true);
    User.findOne.mockResolvedValue(null);
    UserAuthState.findOrCreate.mockResolvedValue([{ update: mockStateUpdate }, true]);
    originalSecret = process.env.KHY_STEPX_BIND_SECRET;
    originalAdminPhones = process.env.KHY_STEPX_ADMIN_PHONES;
    originalTiers = process.env.KHY_MEMBERSHIP_TIERS_JSON;
    process.env.KHY_STEPX_BIND_SECRET = 'test-stepx-secret';
    process.env.KHY_STEPX_ADMIN_PHONES = '13900000000';
    delete process.env.KHY_MEMBERSHIP_TIERS_JSON;
    app = createApp();
  });

  afterAll(() => {
    if (originalSecret === undefined) delete process.env.KHY_STEPX_BIND_SECRET;
    else process.env.KHY_STEPX_BIND_SECRET = originalSecret;
    if (originalAdminPhones === undefined) delete process.env.KHY_STEPX_ADMIN_PHONES;
    else process.env.KHY_STEPX_ADMIN_PHONES = originalAdminPhones;
    if (originalTiers === undefined) delete process.env.KHY_MEMBERSHIP_TIERS_JSON;
    else process.env.KHY_MEMBERSHIP_TIERS_JSON = originalTiers;
  });

  function authenticateAs(user) {
    authSessionService.authenticateAccessToken.mockResolvedValue({
      ok: true,
      user,
      session: { id: 'sess_test' },
    });
  }

  describe('GET /tiers and GET /me', () => {
    test('returns the public normal/premium tier catalog', async () => {
      const response = await request(app).get('/api/membership/tiers');

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.data.map((tier) => tier.id)).toEqual(['normal', 'premium']);
    });

    test('rejects anonymous membership lookup', async () => {
      const response = await request(app).get('/api/membership/me');

      expect(response.status).toBe(401);
      expect(response.body.success).toBe(false);
    });

    test.each([
      ['user', 'normal', 'normal'],
      ['user', 'premium', 'premium'],
      ['admin', 'normal', 'admin'],
    ])('maps role=%s tier=%s to accessTier=%s', async (role, membershipTier, accessTier) => {
      authenticateAs(makeUser({ role, membershipTier }));

      const response = await request(app).get('/api/membership/me').set('Authorization', 'Bearer test-token');

      expect(response.status).toBe(200);
      expect(response.body.data).toMatchObject({
        authenticated: true,
        role,
        membershipTier,
        accessTier,
      });
    });

    test('gives administrators unlimited AI/import benefits without changing their stored tier', async () => {
      authenticateAs(makeUser({ role: 'admin', membershipTier: 'normal' }));

      const response = await request(app).get('/api/membership/me').set('Authorization', 'Bearer test-token');

      expect(response.status).toBe(200);
      expect(response.body.data.membershipTier).toBe('normal');
      expect(response.body.data.accessTier).toBe('admin');
      expect(response.body.data.benefits.aiDailyRequests).toBe(-1);
      expect(response.body.data.benefits.maxImportItems).toBe(-1);
    });
  });

  describe('POST /stepx/session', () => {
    test('rejects malformed phone numbers before touching user storage', async () => {
      const response = await request(app)
        .post('/api/membership/stepx/session')
        .send({ phone: 'abc', assertion: 'invalid' });

      expect(response.status).toBe(400);
      expect(response.body.error.code).toBe('VALIDATION_ERROR');
      expect(UserAuthState.findOne).not.toHaveBeenCalled();
      expect(User.create).not.toHaveBeenCalled();
    });

    test('fails closed when the StepX bind secret is not configured', async () => {
      delete process.env.KHY_STEPX_BIND_SECRET;

      const response = await request(app)
        .post('/api/membership/stepx/session')
        .send({ phone: '13800138000', assertion: 'invalid' });

      expect(response.status).toBe(503);
      expect(response.body.error.code).toBe('NOT_CONFIGURED');
    });

    test('rejects invalid assertions', async () => {
      const response = await request(app)
        .post('/api/membership/stepx/session')
        .send({ phone: '13800138000', assertion: 'invalid' });

      expect(response.status).toBe(401);
      expect(response.body.error.code).toBe('INVALID_ASSERTION');
      expect(User.create).not.toHaveBeenCalled();
    });

    test('rejects expired assertions', async () => {
      const assertion = signAssertion('13800138000', 'test-stepx-secret', { timestamp: Date.now() - 6 * 60 * 1000 });

      const response = await request(app)
        .post('/api/membership/stepx/session')
        .send({ phone: '13800138000', assertion });

      expect(response.status).toBe(401);
      expect(response.body.error.code).toBe('INVALID_ASSERTION');
    });

    test('creates a normal member and Khyaihub auth state for a verified StepX phone', async () => {
      const user = makeUser({ id: 42, username: 'stepx_13800138000' });
      UserAuthState.findOne.mockResolvedValue(null);
      User.create.mockResolvedValue(user);
      UserAuthState.create.mockResolvedValue({ userId: 42 });
      authSessionService.issueSessionForUser.mockResolvedValue({
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        expiresAt: new Date(Date.now() + 60_000),
        refreshExpiresAt: new Date(Date.now() + 120_000),
        session: { id: 'sess_stepx' },
      });
      authSessionService.createAuthResponseData.mockReturnValue({
        user: user.toJSON(),
        token: 'access-token',
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        session: { id: 'sess_stepx', authMethod: 'stepx-sms' },
      });
      const assertion = signAssertion('13800138000', 'test-stepx-secret');

      const response = await request(app)
        .post('/api/membership/stepx/session')
        .send({ phone: '+86 138-0013-8000', assertion });

      expect(response.status).toBe(200);
      const phoneHash = crypto.createHash('sha256').update('+8613800138000').digest('hex').slice(0, 20);
      expect(User.create).toHaveBeenCalledWith(
        expect.objectContaining({
          username: `stepx_${phoneHash}`,
          role: 'user',
          membershipTier: 'normal',
        })
      );
      expect(mockStateUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          stepxPhone: '+8613800138000',
          stepxSubject: 'stepx:13800138000',
        })
      );
      expect(authSessionService.issueSessionForUser).toHaveBeenCalledWith(
        user,
        expect.anything(),
        { authMethod: 'stepx-sms' }
      );
      expect(response.body.data.membership).toMatchObject({
        role: 'user',
        membershipTier: 'normal',
        accessTier: 'normal',
      });
    });

    test('defaults allowlisted StepX phones to administrator role', async () => {
      const user = makeUser({ id: 43, role: 'admin', username: 'stepx_13900000000' });
      UserAuthState.findOne.mockResolvedValue(null);
      User.create.mockResolvedValue(user);
      UserAuthState.create.mockResolvedValue({ userId: 43 });
      authSessionService.issueSessionForUser.mockResolvedValue({
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        expiresAt: new Date(Date.now() + 60_000),
        refreshExpiresAt: new Date(Date.now() + 120_000),
        session: { id: 'sess_stepx_admin' },
      });
      authSessionService.createAuthResponseData.mockReturnValue({ user: user.toJSON(), accessToken: 'access-token' });
      const assertion = signAssertion('13900000000', 'test-stepx-secret');

      const response = await request(app)
        .post('/api/membership/stepx/session')
        .send({ phone: '13900000000', assertion });

      expect(response.status).toBe(200);
      expect(User.create).toHaveBeenCalledWith(expect.objectContaining({ role: 'admin', membershipTier: 'normal' }));
      expect(response.body.data.membership).toMatchObject({ role: 'admin', accessTier: 'admin' });
      expect(response.body.data.membership.benefits.aiDailyRequests).toBe(-1);
    });

    test('reuses an existing StepX identity instead of creating a duplicate user', async () => {
      const user = makeUser({ id: 42, username: 'stepx_13800138000' });
      UserAuthState.findOne.mockResolvedValue({ userId: 42, stepxPhone: '13800138000' });
      User.findByPk.mockResolvedValue(user);
      authSessionService.issueSessionForUser.mockResolvedValue({
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        expiresAt: new Date(Date.now() + 60_000),
        refreshExpiresAt: new Date(Date.now() + 120_000),
        session: { id: 'sess_stepx_existing' },
      });
      authSessionService.createAuthResponseData.mockReturnValue({ user: user.toJSON(), accessToken: 'access-token' });
      const assertion = signAssertion('13800138000', 'test-stepx-secret');

      const response = await request(app)
        .post('/api/membership/stepx/session')
        .send({ phone: '13800138000', assertion });

      expect(response.status).toBe(200);
      expect(User.findByPk).toHaveBeenCalledWith(42);
      expect(User.create).not.toHaveBeenCalled();
      expect(UserAuthState.create).not.toHaveBeenCalled();
    });

    test('rejects nonce replay within the assertion validity window', async () => {
      const user = makeUser({ id: 42, username: 'stepx_13800138000' });
      UserAuthState.findOne.mockResolvedValue({ userId: 42, stepxPhone: '13800138000' });
      User.findByPk.mockResolvedValue(user);
      authSessionService.issueSessionForUser.mockResolvedValue({
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        expiresAt: new Date(Date.now() + 60_000),
        refreshExpiresAt: new Date(Date.now() + 120_000),
        session: { id: 'sess_stepx_replay' },
      });
      authSessionService.createAuthResponseData.mockReturnValue({ user: user.toJSON(), accessToken: 'access-token' });
      const assertion = signAssertion('13800138000', 'test-stepx-secret');

      const first = await request(app)
        .post('/api/membership/stepx/session')
        .send({ phone: '13800138000', assertion });
      const replay = await request(app)
        .post('/api/membership/stepx/session')
        .send({ phone: '13800138000', assertion });

      expect(first.status).toBe(200);
      expect(replay.status).toBe(401);
      expect(replay.body.error.code).toBe('REPLAY');
      expect(authSessionService.issueSessionForUser).toHaveBeenCalledTimes(1);
    });
  });

  describe('admin user management', () => {
    test('rejects anonymous user listing', async () => {
      const response = await request(app).get('/api/membership/users');

      expect(response.status).toBe(401);
      expect(User.findAll).not.toHaveBeenCalled();
    });

    test('rejects non-admin user listing', async () => {
      authenticateAs(makeUser({ role: 'user' }));

      const response = await request(app).get('/api/membership/users').set('Authorization', 'Bearer test-token');

      expect(response.status).toBe(403);
      expect(User.findAll).not.toHaveBeenCalled();
    });

    test('lists users with server-derived membership for administrators', async () => {
      authenticateAs(makeUser({ id: 1, role: 'admin' }));
      User.findAll.mockResolvedValue([
        makeUser({ id: 2, membershipTier: 'normal' }),
        makeUser({ id: 3, membershipTier: 'premium' }),
      ]);

      const response = await request(app).get('/api/membership/users').set('Authorization', 'Bearer test-token');

      expect(response.status).toBe(200);
      expect(response.body.data).toHaveLength(2);
      expect(response.body.data[0].membership).toMatchObject({ membershipTier: 'normal', accessTier: 'normal' });
      expect(response.body.data[1].membership).toMatchObject({ membershipTier: 'premium', accessTier: 'premium' });
    });

    test('rejects non-admin membership updates', async () => {
      authenticateAs(makeUser({ role: 'user' }));

      const response = await request(app)
        .patch('/api/membership/users/2')
        .set('Authorization', 'Bearer test-token')
        .send({ membershipTier: 'premium' });

      expect(response.status).toBe(403);
      expect(User.findByPk).not.toHaveBeenCalled();
    });

    test('lets administrators update role and membership tier', async () => {
      authenticateAs(makeUser({ id: 1, role: 'admin' }));
      const target = makeUser({ id: 2, role: 'user', membershipTier: 'normal' });
      User.findByPk.mockResolvedValue(target);

      const response = await request(app)
        .patch('/api/membership/users/2')
        .set('Authorization', 'Bearer test-token')
        .send({ membershipTier: 'premium', role: 'admin' });

      expect(response.status).toBe(200);
      expect(target.update).toHaveBeenCalledWith({ membershipTier: 'premium', role: 'admin' });
      expect(UserLogService.logUserAction).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 2,
          action: 'membership_update_by_admin',
          details: expect.objectContaining({ updatedBy: 1, updatedFields: ['membershipTier', 'role'] }),
        })
      );
      expect(response.body.data.membership).toMatchObject({
        role: 'admin',
        membershipTier: 'premium',
        accessTier: 'admin',
      });
    });

    test('rejects invalid membership tiers', async () => {
      authenticateAs(makeUser({ id: 1, role: 'admin' }));
      User.findByPk.mockResolvedValue(makeUser({ id: 2 }));

      const response = await request(app)
        .patch('/api/membership/users/2')
        .set('Authorization', 'Bearer test-token')
        .send({ membershipTier: 'enterprise' });

      expect(response.status).toBe(400);
      expect(response.body.error.code).toBe('INVALID_ARGUMENT');
    });

    test('rejects invalid roles', async () => {
      authenticateAs(makeUser({ id: 1, role: 'admin' }));
      User.findByPk.mockResolvedValue(makeUser({ id: 2 }));

      const response = await request(app)
        .patch('/api/membership/users/2')
        .set('Authorization', 'Bearer test-token')
        .send({ role: 'owner' });

      expect(response.status).toBe(400);
      expect(response.body.error.code).toBe('INVALID_ARGUMENT');
    });

    test('prevents the sole administrator from demoting themselves', async () => {
      authenticateAs(makeUser({ id: 1, role: 'admin' }));
      User.findByPk.mockResolvedValue(makeUser({ id: 1, role: 'admin' }));

      const response = await request(app)
        .patch('/api/membership/users/1')
        .set('Authorization', 'Bearer test-token')
        .send({ role: 'user' });

      expect(response.status).toBe(400);
      expect(response.body.error.code).toBe('INVALID_ARGUMENT');
    });

    test('rejects empty membership updates', async () => {
      authenticateAs(makeUser({ id: 1, role: 'admin' }));
      User.findByPk.mockResolvedValue(makeUser({ id: 2 }));

      const response = await request(app)
        .patch('/api/membership/users/2')
        .set('Authorization', 'Bearer test-token')
        .send({});

      expect(response.status).toBe(400);
      expect(response.body.error.code).toBe('INVALID_ARGUMENT');
    });

    test('returns 404 when an administrator updates a missing user', async () => {
      authenticateAs(makeUser({ id: 1, role: 'admin' }));
      User.findByPk.mockResolvedValue(null);

      const response = await request(app)
        .patch('/api/membership/users/999')
        .set('Authorization', 'Bearer test-token')
        .send({ membershipTier: 'premium' });

      expect(response.status).toBe(404);
      expect(response.body.error.code).toBe('NOT_FOUND');
    });
  });
});
