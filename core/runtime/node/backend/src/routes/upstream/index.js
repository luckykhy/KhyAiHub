'use strict';

const express = require('express');
const router = express.Router();

const { createUpstreamService } = require('../../services/upstreamService');
const { requireLoopback, originGuard } = require('../../middleware/originGuard');

const service = createUpstreamService();

router.use(requireLoopback, originGuard);
router.use(express.json({ limit: '16kb' }));

function fail(res, error) {
  const message = error && error.message ? error.message : String(error);
  const status = /未知上游目标/.test(message) ? 400 : 500;
  return res.status(status).json({ success: false, message });
}

router.get('/status', async (_req, res) => {
  try {
    return res.json({ success: true, data: await service.status() });
  } catch (error) {
    return fail(res, error);
  }
});

router.post('/start', async (req, res) => {
  try {
    return res.json({ success: true, data: await service.start(req.body?.target || 'all') });
  } catch (error) {
    return fail(res, error);
  }
});

router.post('/stop', async (req, res) => {
  try {
    return res.json({ success: true, data: await service.stop(req.body?.target || 'all') });
  } catch (error) {
    return fail(res, error);
  }
});

router.post('/diagnose', async (_req, res) => {
  try {
    return res.json({ success: true, data: await service.diagnose() });
  } catch (error) {
    return fail(res, error);
  }
});

module.exports = router;
