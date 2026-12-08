'use strict';

const express = require('express');
const request = require('supertest');

jest.mock('../../src/models', () => ({
  User: {
    findAll: jest.fn(),
    findOne: jest.fn(),
    findByPk: jest.fn(),
    create: jest.fn(),
    count: jest.fn(),
    update: jest.fn(),
  },
  sequelize: {
    authenticate: jest.fn(),
    getDialect: jest.fn(),
    getQueryInterface: jest.fn(),
  },
  Strategy: {},
  Announcement: {},
  Feedback: {},
  Trade: {},
}));

jest.mock('../../src/services/userLogService', () => ({
  logUserAction: jest.fn().mockResolvedValue(true),
}));

jest.mock('../../src/services/authSessionService', () => ({
  authenticateAccessToken: jest.fn(),
  revokeUserSessions: jest.fn(),
}));

jest.mock('../../src/config/settingsWhitelist', () => ({
  isAllowedSettingKey: () => false,
}));

jest.mock('../../src/utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const { User, sequelize } = require('../../src/models');
const authSessionService = require('../../src/services/authSessionService');
const UserLogService = require('../../src/services/userLogService');
const adminRouter = require('../../src/routes/admin');

function makeUser(overrides = {}) {
  return {
    id: 2,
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
    destroy: jest.fn(),
    toJSON() {
      const { update, destroy, ...safe } = this;
      return safe;
    },
  };
}

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminRouter);
  return app;
}

describe('admin user management and database status', () => {
  let app;

  beforeEach(() => {
    jest.clearAllMocks();
    User.findOne.mockResolvedValue(null);
    User.count.mockResolvedValue(1);
    authSessionService.revokeUserSessions.mockResolvedValue({ revokedCount: 1 });
    sequelize.authenticate.mockResolvedValue(true);
    sequelize.getDialect.mockReturnValue('sqlite');
    sequelize.getQueryInterface.mockReturnValue({
      showAllTables: jest.fn().mockResolvedValue(['users', 'auth_sessions', 'community_resources']),
    });
    app = createApp();
  });

  function authenticateAs(user) {
    authSessionService.authenticateAccessToken.mockResolvedValue({
      ok: true,
      user,
      session: { id: 'sess_admin_test' },
    });
  }

  describe('GET /api/admin/users', () => {
    test('rejects anonymous access', async () => {
      const response = await request(app).get('/api/admin/users');

      expect(response.status).toBe(401);
      expect(User.findAll).not.toHaveBeenCalled();
    });

    test('rejects non-admin access', async () => {
      authenticateAs(makeUser({ id: 2, role: 'user' }));

      const response = await request(app).get('/api/admin/users').set('Authorization', 'Bearer test-token');

      expect(response.status).toBe(403);
      expect(User.findAll).not.toHaveBeenCalled();
    });

    test('lists safe user fields with server-derived membership', async () => {
      authenticateAs(makeUser({ id: 1, role: 'admin' }));
      User.findAll.mockResolvedValue([
        makeUser({ id: 2, membershipTier: 'normal' }),
        makeUser({ id: 3, membershipTier: 'premium' }),
      ]);

      const response = await request(app).get('/api/admin/users').set('Authorization', 'Bearer test-token');

      expect(response.status).toBe(200);
      expect(response.body.data).toHaveLength(2);
      expect(response.body.data[0]).not.toHaveProperty('password');
      expect(response.body.data[0].membership).toMatchObject({ membershipTier: 'normal', accessTier: 'normal' });
      expect(response.body.data[1].membership).toMatchObject({ membershipTier: 'premium', accessTier: 'premium' });
    });
  });

  describe('POST /api/admin/users', () => {
    test('rejects non-admin creation', async () => {
      authenticateAs(makeUser({ id: 2, role: 'user' }));

      const response = await request(app)
        .post('/api/admin/users')
        .set('Authorization', 'Bearer test-token')
        .send({ username: 'new-user', email: 'new@example.com', password: 'test-password' });

      expect(response.status).toBe(403);
      expect(User.create).not.toHaveBeenCalled();
    });

    test('creates a user with plaintext password for a single model-hook hash', async () => {
      authenticateAs(makeUser({ id: 1, role: 'admin' }));
      User.create.mockResolvedValue(makeUser({ id: 3, username: 'new-user', email: 'new@example.com' }));

      const response = await request(app)
        .post('/api/admin/users')
        .set('Authorization', 'Bearer test-token')
        .send({
          username: 'new-user',
          email: 'new@example.com',
          password: 'test-password',
          role: 'user',
          membershipTier: 'premium',
          status: 'active',
        });

      expect(response.status).toBe(201);
      expect(User.create).toHaveBeenCalledWith(
        expect.objectContaining({
          username: 'new-user',
          email: 'new@example.com',
          password: 'test-password',
          role: 'user',
          membershipTier: 'premium',
          status: 'active',
        })
      );
      expect(UserLogService.logUserAction).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'account_created_by_admin', details: { createdBy: 1 } })
      );
    });

    test('rejects duplicate username or email', async () => {
      authenticateAs(makeUser({ id: 1, role: 'admin' }));
      User.findOne.mockResolvedValue(makeUser({ id: 3 }));

      const response = await request(app)
        .post('/api/admin/users')
        .set('Authorization', 'Bearer test-token')
        .send({ username: 'member', email: 'member@example.com', password: 'test-password' });

      expect(response.status).toBe(400);
      expect(User.create).not.toHaveBeenCalled();
    });
  });

  describe('DELETE /api/admin/users/:id', () => {
    test('prevents self-deletion', async () => {
      authenticateAs(makeUser({ id: 1, role: 'admin' }));

      const response = await request(app)
        .delete('/api/admin/users/1')
        .set('Authorization', 'Bearer test-token');

      expect(response.status).toBe(400);
      expect(response.body.error.code).toBe('INVALID_ARGUMENT');
    });

    test('prevents deletion of the last administrator', async () => {
      authenticateAs(makeUser({ id: 1, role: 'admin' }));
      User.findByPk.mockResolvedValue(makeUser({ id: 2, role: 'admin' }));
      User.count.mockResolvedValue(1);

      const response = await request(app)
        .delete('/api/admin/users/2')
        .set('Authorization', 'Bearer test-token');

      expect(response.status).toBe(400);
      expect(response.body.error.code).toBe('INVALID_ARGUMENT');
      expect(authSessionService.revokeUserSessions).not.toHaveBeenCalled();
    });

    test('soft-deletes a user, revokes sessions, and preserves business data', async () => {
      authenticateAs(makeUser({ id: 1, role: 'admin' }));
      const target = makeUser({ id: 2, role: 'user' });
      User.findByPk.mockResolvedValue(target);

      const response = await request(app)
        .delete('/api/admin/users/2')
        .set('Authorization', 'Bearer test-token');

      expect(response.status).toBe(200);
      expect(target.update).toHaveBeenCalledWith({ status: 'banned' });
      expect(target.destroy).not.toHaveBeenCalled();
      expect(authSessionService.revokeUserSessions).toHaveBeenCalledWith(2, { reason: 'account_deleted_by_admin' });
      expect(response.body.data).toMatchObject({ id: 2, status: 'banned', deleted: true, mode: 'soft' });
    });

    test('returns 404 for a missing user', async () => {
      authenticateAs(makeUser({ id: 1, role: 'admin' }));
      User.findByPk.mockResolvedValue(null);

      const response = await request(app)
        .delete('/api/admin/users/999')
        .set('Authorization', 'Bearer test-token');

      expect(response.status).toBe(404);
      expect(response.body.error.code).toBe('MODEL_NOT_FOUND');
    });
  });

  describe('GET /api/admin/database/status', () => {
    test('rejects non-admin access', async () => {
      authenticateAs(makeUser({ id: 2, role: 'user' }));

      const response = await request(app)
        .get('/api/admin/database/status')
        .set('Authorization', 'Bearer test-token');

      expect(response.status).toBe(403);
      expect(sequelize.authenticate).not.toHaveBeenCalled();
    });

    test('returns read-only database status without connection secrets', async () => {
      authenticateAs(makeUser({ id: 1, role: 'admin' }));

      const response = await request(app)
        .get('/api/admin/database/status')
        .set('Authorization', 'Bearer test-token');

      expect(response.status).toBe(200);
      expect(response.body.data).toMatchObject({
        connected: true,
        dialect: 'sqlite',
        tableCount: 3,
        tables: ['users', 'auth_sessions', 'community_resources'],
        capabilities: { sqlConsole: false, backupApi: false, restoreApi: false },
      });
      expect(JSON.stringify(response.body)).not.toMatch(/password|secret|token|sqlitePath/i);
    });

    test('returns 503 when the database is unavailable', async () => {
      authenticateAs(makeUser({ id: 1, role: 'admin' }));
      sequelize.authenticate.mockRejectedValue(new Error('database offline'));

      const response = await request(app)
        .get('/api/admin/database/status')
        .set('Authorization', 'Bearer test-token');

      expect(response.status).toBe(503);
      expect(response.body.error.code).toBe('DATABASE_UNAVAILABLE');
    });
  });
});
