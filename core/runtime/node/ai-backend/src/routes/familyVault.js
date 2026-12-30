'use strict';

const express = require('express');
const router = express.Router();
const { authenticateToken } = require('../middleware/auth');
const reqUserId = require('../utils/reqUserId');
const svc = require('../services/familyVaultService');

router.use(authenticateToken);

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function deviceId(req) {
  const value = req.get('X-Khy-Device-Id') || req.get('X-Family-Device-Id') || req.get('X-Device-Id');
  if (!value) throw svc.httpError(400, 'X-Khy-Device-Id header is required');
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
  if (status >= 500) console.error('[family-vault] request failed');
  return res.status(status).json(body);
}

router.post('/vaults', wrap(async (req, res) => {
  const data = await svc.createVault(reqUserId(req), req.body || {}, req.get('X-Khy-Device-Id'));
  res.status(201).json({ success: true, data });
}));

router.get('/vaults/:familyId', wrap(async (req, res) => {
  const { vault } = await svc.authorizeFamilyAccess(reqUserId(req), req.params.familyId, deviceId(req));
  res.json({ success: true, data: {
    id: vault.id,
    name: vault.name,
    ownerUserId: vault.ownerUserId,
    timezone: vault.timezone,
    timezoneVersion: vault.timezoneVersion,
    changeRevision: Number(vault.changeRevision),
    wrap: vault.wrap,
    createdAt: vault.createdAt,
    updatedAt: vault.updatedAt,
  } });
}));

router.patch('/vaults/:familyId', wrap(async (req, res) => {
  const data = await svc.updateVault(reqUserId(req), req.params.familyId, deviceId(req), req.body || {});
  res.json({ success: true, data });
}));

router.get('/vaults/:familyId/members', wrap(async (req, res) => {
  const data = await svc.listMembers(reqUserId(req), req.params.familyId, deviceId(req));
  res.json({ success: true, data });
}));

router.post('/vaults/:familyId/members', wrap(async (req, res) => {
  const data = await svc.addMember(reqUserId(req), req.params.familyId, deviceId(req), req.body || {});
  res.status(201).json({ success: true, data });
}));

router.delete('/vaults/:familyId/members/:memberId', wrap(async (req, res) => {
  const data = await svc.revokeMember(reqUserId(req), req.params.familyId, deviceId(req), req.params.memberId);
  res.json({ success: true, data });
}));

router.post('/vaults/:familyId/devices/join', wrap(async (req, res) => {
  const data = await svc.joinWithRecoveryCode(reqUserId(req), req.params.familyId, req.body || {});
  res.status(201).json({ success: true, data });
}));

router.post('/vaults/:familyId/devices', wrap(async (req, res) => {
  const data = await svc.registerDevice(reqUserId(req), req.params.familyId, deviceId(req), req.body || {});
  res.status(201).json({ success: true, data });
}));

router.delete('/vaults/:familyId/devices/:targetDeviceId', wrap(async (req, res) => {
  const data = await svc.revokeDevice(
    reqUserId(req), req.params.familyId, deviceId(req), req.params.targetDeviceId
  );
  res.json({ success: true, data });
}));

router.get('/devices/:deviceId/status', wrap(async (req, res) => {
  const currentDeviceId = deviceId(req);
  const familyId = req.query.familyId || req.get('X-Khy-Family-Id') || req.get('X-Family-Id')
    || await svc.resolveFamilyId(reqUserId(req), currentDeviceId);
  const data = await svc.getDeviceStatus(
    reqUserId(req), familyId, currentDeviceId, req.params.deviceId
  );
  res.json({ success: true, data, ...data });
}));

router.post('/devices/:deviceId/heartbeat', wrap(async (req, res) => {
  const currentDeviceId = deviceId(req);
  const familyId = req.query.familyId || req.get('X-Khy-Family-Id') || req.get('X-Family-Id')
    || await svc.resolveFamilyId(reqUserId(req), currentDeviceId);
  const data = await svc.heartbeatDevice(
    reqUserId(req), familyId, currentDeviceId, req.params.deviceId, req.body || {}
  );
  res.json({ success: true, data, ...data });
}));

router.post('/vaults/:familyId/recovery-codes/rotate', wrap(async (req, res) => {
  const data = await svc.rotateRecoveryCode(
    reqUserId(req), req.params.familyId, deviceId(req), req.body || {}
  );
  res.json({ success: true, data });
}));

router.get('/vaults/:familyId/records', wrap(async (req, res) => {
  const data = await svc.listRecords(reqUserId(req), req.params.familyId, deviceId(req));
  res.json({ success: true, data });
}));

router.post('/vaults/:familyId/records', wrap(async (req, res) => {
  const data = await svc.createRecord(reqUserId(req), req.params.familyId, deviceId(req), req.body || {});
  res.status(201).json({ success: true, data });
}));

router.put('/vaults/:familyId/records/:recordId', wrap(async (req, res) => {
  const data = await svc.updateRecord(
    reqUserId(req), req.params.familyId, deviceId(req), req.params.recordId,
    req.get('If-Match'), req.body || {}
  );
  res.json({ success: true, data });
}));

router.delete('/vaults/:familyId/records/:recordId', wrap(async (req, res) => {
  const data = await svc.deleteRecord(
    reqUserId(req), req.params.familyId, deviceId(req), req.params.recordId, req.get('If-Match')
  );
  res.json({ success: true, data });
}));

router.get('/vaults/:familyId/changes', wrap(async (req, res) => {
  const data = await svc.listChanges(reqUserId(req), req.params.familyId, deviceId(req), req.query.since);
  res.json({ success: true, data });
}));

router.get('/families/:familyId/bootstrap', wrap(async (req, res) => {
  const data = await svc.bootstrap(
    reqUserId(req), req.params.familyId, deviceId(req),
    req.query.sinceRevision === undefined ? undefined : req.query.sinceRevision
  );
  res.json({ success: true, data });
}));

router.put('/families/:familyId/records/:kind/:recordId', wrap(async (req, res) => {
  const familyId = req.params.familyId;
  const kind = req.params.kind;
  const recordId = req.params.recordId;
  const ifMatch = svc.parseScopedIfMatch(req.get('If-Match'), familyId);
  const body = { ...(req.body || {}) };
  let input = body;
  let options = {};
  if (body.envelope !== undefined) {
    const mapped = svc.compatibleRecordInput(body, recordId);
    input = mapped.input;
    options = { deleted: mapped.deleted, allowTombstoneUpdate: true };
  } else {
    if (body.recordId !== undefined && body.recordId !== recordId) {
      throw svc.httpError(400, 'Body recordId does not match the route');
    }
    input = { ...body, recordId };
  }
  if (ifMatch === '0') {
    const createInput = body.envelope === undefined ? input : { ...input, recordId };
    const data = await svc.createRecord(reqUserId(req), familyId, deviceId(req), createInput, kind, options);
    return res.status(201).json({ success: true, data });
  }
  const data = await svc.updateRecord(
    reqUserId(req), familyId, deviceId(req), recordId, ifMatch, input, kind, options
  );
  res.json({ success: true, data });
}));

router.get('/families/:familyId/changes', wrap(async (req, res) => {
  const data = await svc.listChanges(
    reqUserId(req), req.params.familyId, deviceId(req),
    req.query.afterRevision === undefined ? undefined : req.query.afterRevision
  );
  res.json({ success: true, data });
}));

router.use(fail);

module.exports = router;
