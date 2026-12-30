'use strict';

/**
 * crossApp.js — 跨应用交互编排 API（[DESIGN-ARCH-249] §10/§12）。
 *
 * POST /api/cross-app/batch：steps:[{domain, action, params}] 按 nativeApiRegistry
 * 域路由到各域执行器（filesystem/memory/os-desktop-ui 已接线，其余域诚实回报未接线）。
 *
 * 响应契约（§12 统一信封）：成功 { success:true, code:'OK', message, data }；
 * 异常 { success:false, code, message, hint, status }。
 */

const express = require('express');
const router = express.Router();

const { authMiddleware } = require('../middleware/auth');
const { runCrossApp } = require('../services/crossAppRunner');
const { ok, fail, invalidArg } = require('../services/apiEnvelope');

router.use(authMiddleware);

// POST /api/cross-app/batch — 跨应用多步编排。
router.post('/batch', async (req, res) => {
  const steps = (req && req.body && Array.isArray(req.body.steps)) ? req.body.steps : [];
  if (steps.length === 0) {
    return res.status(400).json(invalidArg('需要 body.steps 数组（每步 {domain, action, params}）'));
  }
  if (steps.length > 50) {
    return res.status(413).json(fail('TOO_LARGE', { ctx: `步数 ${steps.length} > 50` }));
  }
  try {
    const summary = await runCrossApp(steps, { stopOnError: req.body.stopOnError === true });
    return res.json(ok({
      total: summary.total,
      ok: summary.ok,
      failed: summary.failed,
      results: summary.results,
    }, `跨应用编排完成：ok ${summary.ok}/${summary.total}`));
  } catch (err) {
    return res.status(500).json(fail('INTERNAL_ERROR', { ctx: `batch 失败：${(err && err.message) || err}` }));
  }
});

module.exports = router;
