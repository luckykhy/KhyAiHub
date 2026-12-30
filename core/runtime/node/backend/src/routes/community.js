'use strict';

const express = require('express');
const { Op } = require('sequelize');

const {
  CommunityResource,
  CommunityMember,
  CommunityFavorite,
  User,
  sequelize,
} = require('../models');
const { authMiddleware } = require('../middleware/auth');
const authSessionService = require('../services/authSessionService');
const apiResponse = require('../utils/apiResponse');

const router = express.Router();

async function optionalUser(req) {
  const match = String(req.headers.authorization || '').match(/^Bearer\s+([^\s]+)$/i);
  if (!match) return null;
  const result = await authSessionService.authenticateAccessToken(match[1]);
  return result.ok ? result.user : null;
}

async function membershipFor(resourceId, userId) {
  if (!userId) return null;
  return CommunityMember.findOne({ where: { resourceId, userId } });
}

function canView(resource, membership) {
  if (resource.visibility === 'public') return true;
  return !!membership;
}

function canEdit(resource, membership) {
  if (!membership) return false;
  if (membership.role === 'owner' || membership.role === 'editor') return true;
  return Number(resource.ownerId) === Number(membership.userId) && membership.role === 'owner';
}

function normalizeTags(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((item) => String(item).trim()).filter(Boolean))].slice(0, 20);
}

router.get('/resources', async (req, res) => {
  try {
    const scope = String(req.query.scope || 'public');
    const appId = String(req.query.appId || '').trim();
    const q = String(req.query.q || '').trim();
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
    const where = {};
    if (appId) where.appId = appId;
    if (q) where.title = { [Op.like]: `%${q}%` };

    if (scope === 'public') {
      where.visibility = 'public';
    } else {
      const user = await optionalUser(req);
      if (!user) return apiResponse.fail(res, 'UNAUTHORIZED', '请先登录', { status: 401 });
      if (scope === 'mine') {
        where.ownerId = user.id;
      } else if (scope === 'shared') {
        const memberships = await CommunityMember.findAll({ where: { userId: user.id } });
        const ids = memberships.map((item) => item.resourceId);
        where[Op.or] = [
          { ownerId: user.id },
          ...(ids.length ? [{ id: { [Op.in]: ids } }] : []),
        ];
      } else {
        return apiResponse.fail(res, 'VALIDATION_ERROR', '未知 scope', { status: 400 });
      }
    }

    const resources = await CommunityResource.findAll({
      where,
      order: [['updatedAt', 'DESC']],
      limit,
    });
    return apiResponse.success(res, resources);
  } catch (error) {
    console.error('List community resources error:', error);
    return apiResponse.fail(res, 'INTERNAL', '获取社区资源失败', { status: 500 });
  }
});

router.get('/resources/:id', async (req, res) => {
  try {
    const resource = await CommunityResource.findByPk(req.params.id);
    if (!resource) return apiResponse.fail(res, 'NOT_FOUND', '资源不存在', { status: 404 });
    const user = await optionalUser(req);
    const membership = await membershipFor(resource.id, user?.id);
    if (!canView(resource, membership)) {
      return apiResponse.fail(res, 'PERMISSION_DENIED', '无权查看此资源', { status: 403 });
    }
    return apiResponse.success(res, { ...resource.toJSON(), role: membership?.role || 'viewer' });
  } catch (error) {
    console.error('Get community resource error:', error);
    return apiResponse.fail(res, 'INTERNAL', '获取社区资源失败', { status: 500 });
  }
});

router.post('/resources', authMiddleware, async (req, res) => {
  try {
    const title = String(req.body?.title || '').trim();
    if (!title) return apiResponse.fail(res, 'VALIDATION_ERROR', '标题不能为空', { status: 400 });
    const visibility = ['private', 'shared', 'public'].includes(req.body?.visibility)
      ? req.body.visibility
      : 'private';
    const resource = await sequelize.transaction(async (transaction) => {
      const created = await CommunityResource.create({
        appId: String(req.body?.appId || '').trim() || 'generic',
        ownerId: req.user.id,
        title,
        description: String(req.body?.description || '').trim().slice(0, 2000),
        visibility,
        payload: req.body?.payload && typeof req.body.payload === 'object' && !Array.isArray(req.body.payload)
          ? req.body.payload
          : {},
        tags: normalizeTags(req.body?.tags),
      }, { transaction });
      await CommunityMember.create({ resourceId: created.id, userId: req.user.id, role: 'owner' }, { transaction });
      return created;
    });
    return apiResponse.success(res, resource, { status: 201 });
  } catch (error) {
    console.error('Create community resource error:', error);
    return apiResponse.fail(res, 'INTERNAL', '创建社区资源失败', { status: 500 });
  }
});

router.patch('/resources/:id', authMiddleware, async (req, res) => {
  try {
    const resource = await CommunityResource.findByPk(req.params.id);
    if (!resource) return apiResponse.fail(res, 'NOT_FOUND', '资源不存在', { status: 404 });
    const membership = await membershipFor(resource.id, req.user.id);
    if (!canEdit(resource, membership)) {
      return apiResponse.fail(res, 'PERMISSION_DENIED', '无权编辑此资源', { status: 403 });
    }
    const patch = {};
    if (req.body?.title !== undefined) patch.title = String(req.body.title).trim().slice(0, 160);
    if (req.body?.description !== undefined) patch.description = String(req.body.description).trim().slice(0, 2000);
    if (req.body?.visibility !== undefined) {
      if (!['private', 'shared', 'public'].includes(req.body.visibility)) {
        return apiResponse.fail(res, 'VALIDATION_ERROR', '无效可见性', { status: 400 });
      }
      patch.visibility = req.body.visibility;
    }
    if (req.body?.payload !== undefined && req.body.payload && typeof req.body.payload === 'object' && !Array.isArray(req.body.payload)) {
      patch.payload = req.body.payload;
    }
    if (req.body?.tags !== undefined) patch.tags = normalizeTags(req.body.tags);
    await resource.update(patch);
    return apiResponse.success(res, resource);
  } catch (error) {
    console.error('Update community resource error:', error);
    return apiResponse.fail(res, 'INTERNAL', '更新社区资源失败', { status: 500 });
  }
});

router.delete('/resources/:id', authMiddleware, async (req, res) => {
  try {
    const resource = await CommunityResource.findByPk(req.params.id);
    if (!resource) return apiResponse.fail(res, 'NOT_FOUND', '资源不存在', { status: 404 });
    const membership = await membershipFor(resource.id, req.user.id);
    if (!membership || membership.role !== 'owner') {
      return apiResponse.fail(res, 'PERMISSION_DENIED', '仅所有者可以删除', { status: 403 });
    }
    await sequelize.transaction(async (transaction) => {
      await CommunityMember.destroy({ where: { resourceId: resource.id }, transaction });
      await CommunityFavorite.destroy({ where: { resourceId: resource.id }, transaction });
      await resource.destroy({ transaction });
    });
    return apiResponse.success(res, null);
  } catch (error) {
    console.error('Delete community resource error:', error);
    return apiResponse.fail(res, 'INTERNAL', '删除社区资源失败', { status: 500 });
  }
});

router.get('/resources/:id/members', authMiddleware, async (req, res) => {
  try {
    const resource = await CommunityResource.findByPk(req.params.id);
    if (!resource) return apiResponse.fail(res, 'NOT_FOUND', '资源不存在', { status: 404 });
    const membership = await membershipFor(resource.id, req.user.id);
    if (!canView(resource, membership)) {
      return apiResponse.fail(res, 'PERMISSION_DENIED', '无权查看成员', { status: 403 });
    }
    const members = await CommunityMember.findAll({
      where: { resourceId: resource.id },
      include: [{ model: User, as: 'user', attributes: ['id', 'username', 'displayName'] }],
    });
    return apiResponse.success(res, members);
  } catch (error) {
    console.error('List community members error:', error);
    return apiResponse.fail(res, 'INTERNAL', '获取成员失败', { status: 500 });
  }
});

router.post('/resources/:id/members', authMiddleware, async (req, res) => {
  try {
    const resource = await CommunityResource.findByPk(req.params.id);
    if (!resource) return apiResponse.fail(res, 'NOT_FOUND', '资源不存在', { status: 404 });
    const membership = await membershipFor(resource.id, req.user.id);
    if (!membership || membership.role !== 'owner') {
      return apiResponse.fail(res, 'PERMISSION_DENIED', '仅所有者可以管理成员', { status: 403 });
    }
    const identifier = String(req.body?.identifier || '').trim();
    const user = await User.findOne({
      where: {
        [Op.or]: [
          { id: Number(identifier) || -1 },
          { username: identifier },
          { email: identifier },
        ],
      },
    });
    if (!user) return apiResponse.fail(res, 'NOT_FOUND', '用户不存在', { status: 404 });
    const role = ['editor', 'viewer'].includes(req.body?.role) ? req.body.role : 'viewer';
    const [member, created] = await CommunityMember.findOrCreate({
      where: { resourceId: resource.id, userId: user.id },
      defaults: { role },
    });
    if (member.role === 'owner' || Number(resource.ownerId) === Number(user.id)) {
      return apiResponse.fail(res, 'VALIDATION_ERROR', '不能降级所有者', { status: 400 });
    }
    if (!created) await member.update({ role });
    return apiResponse.success(res, member, { status: created ? 201 : 200 });
  } catch (error) {
    console.error('Add community member error:', error);
    return apiResponse.fail(res, 'INTERNAL', '添加成员失败', { status: 500 });
  }
});

router.delete('/resources/:id/members/:userId', authMiddleware, async (req, res) => {
  try {
    const resource = await CommunityResource.findByPk(req.params.id);
    if (!resource) return apiResponse.fail(res, 'NOT_FOUND', '资源不存在', { status: 404 });
    const membership = await membershipFor(resource.id, req.user.id);
    if (!membership || membership.role !== 'owner') {
      return apiResponse.fail(res, 'PERMISSION_DENIED', '仅所有者可以管理成员', { status: 403 });
    }
    if (Number(req.params.userId) === Number(resource.ownerId)) {
      return apiResponse.fail(res, 'VALIDATION_ERROR', '不能移除所有者', { status: 400 });
    }
    await CommunityMember.destroy({ where: { resourceId: resource.id, userId: req.params.userId } });
    return apiResponse.success(res, null);
  } catch (error) {
    console.error('Remove community member error:', error);
    return apiResponse.fail(res, 'INTERNAL', '移除成员失败', { status: 500 });
  }
});

router.post('/resources/:id/favorite', authMiddleware, async (req, res) => {
  try {
    const resource = await CommunityResource.findByPk(req.params.id);
    if (!resource) return apiResponse.fail(res, 'NOT_FOUND', '资源不存在', { status: 404 });
    const membership = await membershipFor(resource.id, req.user.id);
    if (!canView(resource, membership)) {
      return apiResponse.fail(res, 'PERMISSION_DENIED', '无权收藏此资源', { status: 403 });
    }
    const [favorite, created] = await CommunityFavorite.findOrCreate({
      where: { resourceId: resource.id, userId: req.user.id },
      defaults: {},
    });
    return apiResponse.success(res, favorite, { status: created ? 201 : 200 });
  } catch (error) {
    console.error('Favorite community resource error:', error);
    return apiResponse.fail(res, 'INTERNAL', '收藏失败', { status: 500 });
  }
});

router.delete('/resources/:id/favorite', authMiddleware, async (req, res) => {
  try {
    await CommunityFavorite.destroy({ where: { resourceId: req.params.id, userId: req.user.id } });
    return apiResponse.success(res, null);
  } catch (error) {
    console.error('Unfavorite community resource error:', error);
    return apiResponse.fail(res, 'INTERNAL', '取消收藏失败', { status: 500 });
  }
});

router.post('/resources/:id/clone', authMiddleware, async (req, res) => {
  try {
    const source = await CommunityResource.findByPk(req.params.id);
    if (!source) return apiResponse.fail(res, 'NOT_FOUND', '资源不存在', { status: 404 });
    const membership = await membershipFor(source.id, req.user.id);
    if (!canView(source, membership)) {
      return apiResponse.fail(res, 'PERMISSION_DENIED', '无权复制此资源', { status: 403 });
    }
    const clone = await sequelize.transaction(async (transaction) => {
      const created = await CommunityResource.create({
        appId: source.appId,
        ownerId: req.user.id,
        title: `${source.title}（副本）`,
        description: source.description,
        visibility: 'private',
        payload: source.payload,
        tags: source.tags,
      }, { transaction });
      await CommunityMember.create({ resourceId: created.id, userId: req.user.id, role: 'owner' }, { transaction });
      return created;
    });
    return apiResponse.success(res, clone, { status: 201 });
  } catch (error) {
    console.error('Clone community resource error:', error);
    return apiResponse.fail(res, 'INTERNAL', '复制资源失败', { status: 500 });
  }
});

module.exports = router;
