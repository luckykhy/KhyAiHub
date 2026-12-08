'use strict';

const express = require('express');

const { authMiddleware, adminMiddleware } = require('../middleware/auth');
const { User } = require('../models');
const authSessionService = require('../services/authSessionService');
const stepxIdentityService = require('../services/stepxIdentityService');
const UserLogService = require('../services/userLogService');
const { getMembership, getTiers, normalizeTier } = require('../services/membershipService');
const apiResponse = require('../utils/apiResponse');

const router = express.Router();

router.get('/tiers', (req, res) => {
  return apiResponse.success(res, Object.values(getTiers()));
});

router.get('/me', authMiddleware, (req, res) => {
  return apiResponse.success(res, getMembership(req.user));
});

// Deprecated compatibility alias. New clients must use /api/oauth/stepx/login.
router.post('/stepx/session', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const { user, bundle } = await stepxIdentityService.loginStepx(req.body || {}, req, { authMethod: 'stepx-sms' });
    const authData = authSessionService.createAuthResponseData(user, bundle);
    return res.json({ success: true, data: { ...authData, membership: getMembership(user) } });
  } catch (error) {
    if (error instanceof stepxIdentityService.StepxIdentityError) {
      return apiResponse.fail(res, error.code, error.message, { status: error.status });
    }
    console.error('Create StepX membership session error:', error);
    return apiResponse.fail(res, 'INTERNAL', 'StepX 登录失败', { status: 500 });
  }
});

router.get('/users', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const users = await User.findAll({
      attributes: ['id', 'username', 'email', 'role', 'membershipTier', 'status', 'createdAt', 'updatedAt'],
      order: [['updatedAt', 'DESC']],
    });
    return apiResponse.success(res, users.map((user) => ({ ...user.toJSON(), membership: getMembership(user) })));
  } catch (error) {
    console.error('List membership users error:', error);
    return apiResponse.fail(res, 'INTERNAL', '获取用户列表失败', { status: 500 });
  }
});

router.patch('/users/:id', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const user = await User.findByPk(req.params.id);
    if (!user) return apiResponse.fail(res, 'NOT_FOUND', '用户不存在', { status: 404 });

    const patch = {};
    if (req.body?.membershipTier !== undefined) {
      if (!['normal', 'premium'].includes(req.body.membershipTier)) {
        return apiResponse.fail(res, 'INVALID_ARGUMENT', '会员等级无效', { status: 400 });
      }
      patch.membershipTier = normalizeTier(req.body.membershipTier);
    }
    if (req.body?.role !== undefined) {
      if (!['user', 'admin'].includes(req.body.role)) {
        return apiResponse.fail(res, 'INVALID_ARGUMENT', '角色无效', { status: 400 });
      }
      if (Number(user.id) === Number(req.user.id) && req.body.role !== 'admin') {
        return apiResponse.fail(res, 'INVALID_ARGUMENT', '不能取消自己的管理员权限', { status: 400 });
      }
      patch.role = req.body.role;
    }
    if (Object.keys(patch).length === 0) {
      return apiResponse.fail(res, 'INVALID_ARGUMENT', '没有可更新的会员字段', { status: 400 });
    }

    await user.update(patch);
    await UserLogService.logUserAction({
      userId: user.id,
      username: user.username,
      action: 'membership_update_by_admin',
      actionDescription: '管理员更新用户角色或会员等级',
      ipAddress: req.ip,
      userAgent: req.get('User-Agent'),
      status: 'success',
      details: { updatedBy: req.user.id, updatedFields: Object.keys(patch), role: user.role, membershipTier: user.membershipTier },
    });
    return apiResponse.success(res, { ...user.toJSON(), membership: getMembership(user) });
  } catch (error) {
    console.error('Update membership user error:', error);
    return apiResponse.fail(res, 'INTERNAL', '更新会员权限失败', { status: 500 });
  }
});

module.exports = router;
