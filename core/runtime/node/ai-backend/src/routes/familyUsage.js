'use strict';

const express = require('express');
const router = express.Router();
const { authenticateToken } = require('../middleware/auth');
const reqUserId = require('../utils/reqUserId');
const svc = require('../services/familyUsageLedgerService');
const { resolveFamilyId } = require('../services/familyVaultService');

router.use(authenticateToken);

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function deviceId(req) {
  const value = req.get('X-Khy-Device-Id') || req.get('X-Family-Device-Id') || req.get('X-Device-Id');
  if (!value) throw httpError(400, 'X-Khy-Device-Id header is required');
  return value;
}

function fail(err, req, res, next) {
  if (res.headersSent) return next(err);
  const status = err && Number.isInteger(err.statusCode) ? err.statusCode : 500;
  const body = {
    success: false,
    message: status >= 500 ? 'Internal server error' : (err.message || 'Request failed'),
  };
  if (err && err.details !== undefined) body.details = err.details;
  if (status >= 500) console.error('[family-usage] request failed');
  return res.status(status).json(body);
}

router.post('/families/:familyId/events:batch', wrap(async (req, res) => {
  const data = await svc.ingestEvents(
    reqUserId(req), req.params.familyId, deviceId(req),
    { ...(req.body || {}), familyId: req.params.familyId }
  );
  res.json({
    success: true,
    data,
    acceptedEventIds: data.acceptedEventIds,
    duplicateEventIds: data.duplicateEventIds,
    rejected: data.rejected,
  });
}));

router.post('/events:batch', wrap(async (req, res) => {
  const data = await svc.ingestEvents(
    reqUserId(req), undefined, deviceId(req), req.body || {}
  );
  res.json({
    success: true,
    data,
    acceptedEventIds: data.acceptedEventIds,
    duplicateEventIds: data.duplicateEventIds,
    rejected: data.rejected,
  });
}));

router.get('/profiles/:profileId/today', wrap(async (req, res) => {
  const currentDeviceId = deviceId(req);
  const familyId = req.query.familyId || req.get('X-Khy-Family-Id') || req.get('X-Family-Id')
    || await resolveFamilyId(reqUserId(req), currentDeviceId);
  const data = await svc.getToday(reqUserId(req), familyId, currentDeviceId, req.params.profileId);
  res.json({ success: true, data });
}));

router.get('/families/:familyId/daily', wrap(async (req, res) => {
  const data = await svc.listDailyUsage(reqUserId(req), req.params.familyId, deviceId(req), req.query);
  res.json({ success: true, data });
}));

router.get('/families/:familyId/events', wrap(async (req, res) => {
  const data = await svc.listEvents(reqUserId(req), req.params.familyId, deviceId(req), req.query);
  res.json({ success: true, data });
}));

router.use(fail);

module.exports = router;
