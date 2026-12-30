'use strict';

/**
 * mdEditor — .md 文件关联的状态与控制 API（挂载于 /api/md-editor）。
 *
 * 三个端点共用 services/mdAssociation.js 这一个控制面（CLI 与 Electron 桌面端也调它），
 * 不在这里重写任何注册语义——本仓刚修掉的漂移事故（核内两份键名互相不认识）正是那么来的。
 *
 * 门禁照 clientApps 先例在路由内部自挂（devEnv 注释：挂在路由内才不会被别的挂载点绕过），
 * 且不在 server.js 挂载处重复加（会双认证）。写操作是机器级副作用，读+写都取 admin 档，
 * 对齐 /api/cc-switch 的裁决口径。
 */

const express = require('express');

const { authMiddleware, adminMiddleware } = require('../../middleware/auth');

const router = express.Router();

router.use(authMiddleware);
router.use(adminMiddleware);

const svc = require('../../services/mdAssociation');

// GET /api/md-editor/status — 权威状态。只读注册表，无任何写入。
router.get('/status', (req, res) => {
  try {
    res.json({ success: true, data: svc.getStatus() });
  } catch (err) {
    res.status(500).json({
      success: false,
      message: (err && err.message) || String(err),
      code: 'MD_EDITOR_STATUS_ERROR',
    });
  }
});

// POST /api/md-editor/register — 注册并回拉一次状态，UI 不漂移。
router.post('/register', async (req, res) => {
  try {
    const out = await svc.register();
    if (!out.ok) {
      return res.status(409).json({
        success: false,
        message: svc.describeFailure('register', out),
        code: 'MD_EDITOR_REGISTER_FAILED',
        data: out,
      });
    }
    res.json({ success: true, data: { result: out, status: svc.getStatus() } });
  } catch (err) {
    res.status(500).json({
      success: false,
      message: (err && err.message) || String(err),
      code: 'MD_EDITOR_REGISTER_ERROR',
    });
  }
});

// POST /api/md-editor/unregister — 注销并回拉一次状态。
router.post('/unregister', async (req, res) => {
  try {
    const out = await svc.unregister();
    if (!out.ok) {
      return res.status(409).json({
        success: false,
        message: svc.describeFailure('unregister', out),
        code: 'MD_EDITOR_UNREGISTER_FAILED',
        data: out,
      });
    }
    res.json({ success: true, data: { result: out, status: svc.getStatus() } });
  } catch (err) {
    res.status(500).json({
      success: false,
      message: (err && err.message) || String(err),
      code: 'MD_EDITOR_UNREGISTER_ERROR',
    });
  }
});

module.exports = router;
