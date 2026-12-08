'use strict';

const express = require('express');
const request = require('supertest');

jest.mock('../../src/models', () => ({
  sequelize: { transaction: jest.fn() },
  CommunityResource: {
    create: jest.fn(), findByPk: jest.fn(), findAll: jest.fn(),
  },
  CommunityMember: {
    create: jest.fn(), findOne: jest.fn(), findAll: jest.fn(),
    findOrCreate: jest.fn(), destroy: jest.fn(),
  },
  CommunityFavorite: {
    findOrCreate: jest.fn(), destroy: jest.fn(),
  },
  User: { findOne: jest.fn() },
}));

jest.mock('../../src/services/authSessionService', () => ({
  authenticateAccessToken: jest.fn(),
}));

jest.mock('../../src/middleware/auth', () => ({
  authMiddleware: async (req, res, next) => {
    const result = await require('../../src/services/authSessionService').authenticateAccessToken(
      String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')
    );
    if (!result.ok) return res.sendStatus(401);
    req.user = result.user;
    next();
  },
}));

const {
  sequelize, CommunityResource, CommunityMember, CommunityFavorite, User,
} = require('../../src/models');
const authSessionService = require('../../src/services/authSessionService');
const communityRouter = require('../../src/routes/community');

const transaction = { id: 'tx-community' };
let app;
let currentUser;
let resources;
let members;
let favorites;

function resource(overrides = {}) {
  return {
    id: 10,
    ownerId: 1,
    visibility: 'private',
    title: 'Resource',
    toJSON() { return { ...this }; },
    update: jest.fn(async function update(patch) { Object.assign(this, patch); return this; }),
    destroy: jest.fn(async function destroy() {
      resources = resources.filter((item) => item.id !== this.id);
    }),
    ...overrides,
  };
}

function authenticateAs(id = 1) {
  currentUser = { id, username: `user${id}` };
  authSessionService.authenticateAccessToken.mockResolvedValue({ ok: true, user: currentUser });
}

beforeEach(() => {
  jest.clearAllMocks();
  resources = [];
  members = [];
  favorites = [];
  authenticateAs();
  sequelize.transaction.mockImplementation(async (callback) => {
    const snapshot = { resources: [...resources], members: [...members], favorites: [...favorites] };
    try {
      return await callback(transaction);
    } catch (error) {
      resources = snapshot.resources;
      members = snapshot.members;
      favorites = snapshot.favorites;
      throw error;
    }
  });
  CommunityResource.create.mockImplementation(async (values) => {
    const created = resource(values);
    resources.push(created);
    return created;
  });
  CommunityMember.create.mockImplementation(async (values) => {
    const created = { id: members.length + 1, ...values };
    members.push(created);
    return created;
  });
  CommunityMember.destroy.mockImplementation(async ({ where }) => {
    members = members.filter((item) => item.resourceId !== where.resourceId
      || (where.userId !== undefined && item.userId !== where.userId));
  });
  CommunityFavorite.destroy.mockImplementation(async ({ where }) => {
    favorites = favorites.filter((item) => item.resourceId !== where.resourceId);
  });
  CommunityMember.findOrCreate.mockResolvedValue([{ id: 2, resourceId: 10, userId: 2, role: 'viewer', update: jest.fn() }, true]);
  CommunityFavorite.findOrCreate.mockResolvedValue([{ id: 1 }, true]);
  User.findOne.mockResolvedValue({ id: 2, username: 'user2' });
  app = express();
  app.use(express.json());
  app.use('/api/community', communityRouter);
});

describe('community resource transactions and permissions', () => {
  test('owner cannot be demoted through member upsert', async () => {
    const ownerMember = { id: 1, resourceId: 10, userId: 1, role: 'owner', update: jest.fn() };
    CommunityResource.findByPk.mockResolvedValue(resource());
    CommunityMember.findOne.mockResolvedValue(ownerMember);
    CommunityMember.findOrCreate.mockResolvedValue([ownerMember, false]);

    const response = await request(app)
      .post('/api/community/resources/10/members')
      .set('Authorization', 'Bearer token')
      .send({ identifier: '1', role: 'viewer' });

    expect(response.status).toBe(400);
    expect(ownerMember.update).not.toHaveBeenCalled();
  });

  test('creation rolls back the resource when owner member creation fails', async () => {
    CommunityMember.create.mockRejectedValueOnce(new Error('member write failed'));

    const response = await request(app)
      .post('/api/community/resources')
      .set('Authorization', 'Bearer token')
      .send({ title: 'Rollback me' });

    expect(response.status).toBe(500);
    expect(resources).toHaveLength(0);
    expect(CommunityResource.create).toHaveBeenCalledWith(expect.any(Object), { transaction });
    expect(CommunityMember.create).toHaveBeenCalledWith(expect.objectContaining({ role: 'owner' }), { transaction });
  });

  test('clone rolls back the copy when owner member creation fails', async () => {
    const source = resource({ id: 10, title: 'Source', visibility: 'public' });
    CommunityResource.findByPk.mockResolvedValue(source);
    CommunityMember.findOne.mockResolvedValue(null);
    CommunityMember.create.mockRejectedValueOnce(new Error('member write failed'));

    const response = await request(app)
      .post('/api/community/resources/10/clone')
      .set('Authorization', 'Bearer token');

    expect(response.status).toBe(500);
    expect(resources).toHaveLength(0);
    expect(CommunityResource.create).toHaveBeenCalledWith(expect.objectContaining({ title: 'Source（副本）' }), { transaction });
  });

  test('delete removes member and favorite rows in the same transaction', async () => {
    const target = resource();
    resources.push(target);
    members.push({ resourceId: 10, userId: 1 }, { resourceId: 10, userId: 2 });
    favorites.push({ resourceId: 10, userId: 1 });
    CommunityResource.findByPk.mockResolvedValue(target);
    CommunityMember.findOne.mockResolvedValue({ role: 'owner', userId: 1 });

    const response = await request(app)
      .delete('/api/community/resources/10')
      .set('Authorization', 'Bearer token');

    expect(response.status).toBe(200);
    expect(members).toHaveLength(0);
    expect(favorites).toHaveLength(0);
    expect(CommunityMember.destroy).toHaveBeenCalledWith({ where: { resourceId: 10 }, transaction });
    expect(CommunityFavorite.destroy).toHaveBeenCalledWith({ where: { resourceId: 10 }, transaction });
    expect(target.destroy).toHaveBeenCalledWith({ transaction });
  });

  test.each([
    ['viewer', 403, false],
    ['editor', 200, true],
    ['owner', 200, true],
  ])('%s membership enforces resource edit boundary', async (role, status, updated) => {
    const target = resource();
    CommunityResource.findByPk.mockResolvedValue(target);
    CommunityMember.findOne.mockResolvedValue({ role, userId: 1 });

    const response = await request(app)
      .patch('/api/community/resources/10')
      .set('Authorization', 'Bearer token')
      .send({ title: 'Updated' });

    expect(response.status).toBe(status);
    expect(target.update).toHaveBeenCalledTimes(updated ? 1 : 0);
  });

  test('viewer cannot manage members', async () => {
    CommunityResource.findByPk.mockResolvedValue(resource());
    CommunityMember.findOne.mockResolvedValue({ role: 'viewer', userId: 1 });

    const response = await request(app)
      .post('/api/community/resources/10/members')
      .set('Authorization', 'Bearer token')
      .send({ identifier: '2', role: 'editor' });

    expect(response.status).toBe(403);
    expect(User.findOne).not.toHaveBeenCalled();
  });
});
