'use strict';

const crypto = require('crypto');
const { isDeepStrictEqual } = require('util');
const {
  sequelize,
  FamilyVault,
  FamilyVaultMember,
  FamilyVaultDevice,
  FamilyVaultRecord,
} = require('@khy/shared/models');

const FAMILY_MODELS = [FamilyVault, FamilyVaultMember, FamilyVaultDevice, FamilyVaultRecord];
const DEVICE_ONLINE_WINDOW_MS = 90000;
const FORBIDDEN_FIELDS = new Set(['secret', 'apikey', 'plaintext']);
let schemaReady = null;

function httpError(statusCode, message, details) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (details !== undefined) err.details = details;
  return err;
}

function isUniqueConstraintError(err) {
  if (!err) return false;
  if (err.name === 'SequelizeUniqueConstraintError') return true;
  if (err.original && (err.original.code === 'SQLITE_CONSTRAINT' || err.original.code === '23505')) return true;
  if (err.parent && (err.parent.code === 'SQLITE_CONSTRAINT' || err.parent.code === '23505')) return true;
  if (/UNIQUE constraint failed|duplicate key value violates unique constraint/i.test(String(err.message || ''))) return true;
  return Array.isArray(err.errors) && err.errors.some(isUniqueConstraintError);
}

async function ensureModelSchema(model) {
  // First create the table if absent. Then add newly introduced columns without
  // dropping/rewriting existing rows, so upgrades remain additive.
  // eslint-disable-next-line no-await-in-loop
  await model.sync();
  const qi = sequelize.getQueryInterface();
  const tableName = model.getTableName();
  // eslint-disable-next-line no-await-in-loop
  const table = await qi.describeTable(tableName);
  for (const [attributeName, attribute] of Object.entries(model.rawAttributes)) {
    const field = attribute.field || attributeName;
    if (table[field]) continue;
    try {
      // eslint-disable-next-line no-await-in-loop
      await qi.addColumn(tableName, field, {
        type: attribute.type,
        allowNull: attribute.allowNull !== false,
        ...(attribute.defaultValue !== undefined ? { defaultValue: attribute.defaultValue } : {}),
      });
    } catch (err) {
      // Another process may have added the same column concurrently.
      // eslint-disable-next-line no-await-in-loop
      const latest = await qi.describeTable(tableName);
      if (!latest[field]) throw err;
    }
  }
}

function ensureSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      for (const model of FAMILY_MODELS) {
        // Additive only: create missing tables/indexes and add missing columns.
        // eslint-disable-next-line no-await-in-loop
        await ensureModelSchema(model);
      }
    })().catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

function normalizeFieldName(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9]/g, '');
}

function assertNoForbiddenFields(value, path = 'body', depth = 0) {
  if (depth > 16) throw httpError(400, `${path} is nested too deeply`);
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoForbiddenFields(item, `${path}[${index}]`, depth + 1));
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_FIELDS.has(normalizeFieldName(key))) {
      throw httpError(400, `Field ${path}.${key} is not allowed`);
    }
    assertNoForbiddenFields(child, `${path}.${key}`, depth + 1);
  }
}

function assertAllowedKeys(value, allowed, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw httpError(400, `${label} must be an object`);
  }
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allowedSet.has(key)) {
      throw httpError(400, `Field ${label}.${key} is not allowed`);
    }
  }
}

function requiredString(value, label, maxLength) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw httpError(400, `${label} must be a non-empty string`);
  }
  if (value.length > maxLength) {
    throw httpError(400, `${label} is too long`);
  }
  return value;
}

function optionalString(value, label, maxLength, { nullable = false } = {}) {
  if (value === undefined) return undefined;
  if (value === null && nullable) return null;
  if (typeof value !== 'string' || value.length > maxLength) {
    throw httpError(400, `${label} must be a string of at most ${maxLength} characters`);
  }
  return value;
}

function validTimezone(timezone) {
  if (typeof timezone !== 'string' || timezone.length < 1 || timezone.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function createRecoveryCode() {
  return crypto.randomBytes(32).toString('base64url');
}

function verifierFor(code) {
  return crypto.createHash('sha256').update(String(code)).digest('hex');
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

function publicVault(vault) {
  return {
    id: vault.id,
    name: vault.name,
    ownerUserId: vault.ownerUserId,
    timezone: vault.timezone,
    timezoneVersion: vault.timezoneVersion,
    changeRevision: Number(vault.changeRevision),
    wrap: vault.wrap,
    createdAt: vault.createdAt,
    updatedAt: vault.updatedAt,
  };
}

function publicRecord(record) {
  const out = {
    id: record.id,
    familyId: record.familyId,
    recordId: record.recordId,
    kind: record.kind,
    ciphertext: record.ciphertext,
    nonce: record.nonce,
    authTag: record.authTag,
    algorithm: record.algorithm,
    metadata: record.metadata,
    revision: record.revision,
    changeRevision: Number(record.changeRevision),
    deleted: record.deleted,
    createdByUserId: record.createdByUserId,
    updatedByUserId: record.updatedByUserId,
    lastDeviceId: record.lastDeviceId,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
  if (
    out.metadata
    && Object.prototype.hasOwnProperty.call(out.metadata, 'revision')
    && Object.prototype.hasOwnProperty.call(out.metadata, 'keyVersion')
    && typeof out.ciphertext === 'string'
  ) {
    try {
      const envelope = JSON.parse(out.ciphertext);
      if (envelope && typeof envelope === 'object' && !Array.isArray(envelope)) out.envelope = envelope;
    } catch {
      // Legacy ciphertext is not necessarily JSON; keep the original fields only.
    }
  }
  return out;
}

function parseIfMatch(header) {
  if (typeof header !== 'string' || header.trim().length === 0) {
    throw httpError(428, 'If-Match is required');
  }
  const match = /^(?:W\/)?"?(\d+)"?$/.exec(header.trim());
  if (!match) throw httpError(400, 'If-Match must be a record revision');
  const revision = Number(match[1]);
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw httpError(400, 'If-Match must be a positive revision');
  }
  return revision;
}

function validateRecordInput(body, { partial = false } = {}) {
  assertNoForbiddenFields(body);
  const allowed = partial
    ? ['ciphertext', 'nonce', 'authTag', 'algorithm', 'metadata']
    : ['recordId', 'ciphertext', 'nonce', 'authTag', 'algorithm', 'metadata'];
  assertAllowedKeys(body, allowed, 'record');
  const out = {};
  if (!partial) out.recordId = requiredString(body.recordId, 'record.recordId', 160);
  for (const key of ['ciphertext', 'nonce', 'authTag', 'algorithm']) {
    const value = optionalString(body[key], `record.${key}`, key === 'ciphertext' ? 2000000 : 256, {
      nullable: true,
    });
    if (value !== undefined) out[key] = value;
  }
  if (body.metadata !== undefined) {
    if (body.metadata !== null && (typeof body.metadata !== 'object' || Array.isArray(body.metadata))) {
      throw httpError(400, 'record.metadata must be an object or null');
    }
    out.metadata = body.metadata;
  }
  if (
    out.ciphertext === null
    && out.nonce === null
    && out.authTag === null
    && out.algorithm === null
  ) {
    return out;
  }
  if (!partial || out.ciphertext !== undefined) {
    out.ciphertext = requiredString(out.ciphertext, 'record.ciphertext', 2000000);
    out.nonce = requiredString(out.nonce, 'record.nonce', 256);
    out.authTag = requiredString(out.authTag, 'record.authTag', 256);
    out.algorithm = requiredString(out.algorithm, 'record.algorithm', 64);
  }
  return out;
}

function normalizeWrap(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw httpError(400, 'vault.wrap must be an object or null');
  }
  assertNoForbiddenFields(value, 'vault.wrap');
  return value;
}

function compatibleRecordInput(body, recordId) {
  assertNoForbiddenFields(body, 'record');
  assertAllowedKeys(body, [
    'recordId', 'envelope', 'deleted', 'revision', 'keyVersion', 'updatedAt',
  ], 'record');
  if (body.recordId !== recordId) throw httpError(400, 'Body recordId does not match the route');
  const deleted = body.deleted === true;
  if (deleted && (body.envelope === null || body.envelope === undefined)) {
    if (!Number.isSafeInteger(body.revision) || body.revision < 0) {
      throw httpError(400, 'record.revision must be a non-negative safe integer');
    }
    if (
      !(typeof body.keyVersion === 'string' && body.keyVersion.length > 0 && body.keyVersion.length <= 160)
      && !(Number.isSafeInteger(body.keyVersion) && body.keyVersion >= 0)
    ) {
      throw httpError(400, 'record.keyVersion must be a non-empty string or non-negative integer');
    }
    return {
      input: {
        ciphertext: null,
        nonce: null,
        authTag: null,
        algorithm: null,
        metadata: { revision: body.revision, keyVersion: body.keyVersion, deleted: true },
      },
      deleted: true,
    };
  }
  if (!body.envelope || typeof body.envelope !== 'object' || Array.isArray(body.envelope)) {
    throw httpError(400, 'record.envelope must be an object');
  }
  assertNoForbiddenFields(body.envelope, 'record.envelope');
  const envelope = body.envelope;
  const iv = requiredString(envelope.iv, 'record.envelope.iv', 256);
  const tag = requiredString(envelope.tag, 'record.envelope.tag', 256);
  const alg = requiredString(envelope.alg, 'record.envelope.alg', 64);
  if (!Number.isSafeInteger(body.revision) || body.revision < 0) {
    throw httpError(400, 'record.revision must be a non-negative safe integer');
  }
  if (
    !(typeof body.keyVersion === 'string' && body.keyVersion.length > 0 && body.keyVersion.length <= 160)
    && !(Number.isSafeInteger(body.keyVersion) && body.keyVersion >= 0)
  ) {
    throw httpError(400, 'record.keyVersion must be a non-empty string or non-negative integer');
  }
  if (body.deleted !== undefined && typeof body.deleted !== 'boolean') {
    throw httpError(400, 'record.deleted must be a boolean');
  }
  if (body.updatedAt !== undefined) {
    const parsed = typeof body.updatedAt === 'number'
      ? body.updatedAt
      : Date.parse(body.updatedAt);
    if (!Number.isFinite(parsed) || Number.isNaN(new Date(parsed).getTime())) {
      throw httpError(400, 'record.updatedAt must be an ISO timestamp or milliseconds');
    }
  }
  return {
    input: {
      ciphertext: JSON.stringify(envelope),
      nonce: iv,
      authTag: tag,
      algorithm: alg,
      metadata: {
        revision: body.revision,
        keyVersion: body.keyVersion,
        deleted: body.deleted === true,
      },
    },
    deleted: body.deleted === true,
  };
}

async function getVault(familyId) {
  await ensureSchema();
  const vault = await FamilyVault.findByPk(familyId);
  if (!vault) throw httpError(404, 'Family vault not found');
  return vault;
}

async function authorizeFamilyAccess(userId, familyId, deviceId, { ownerOnly = false } = {}) {
  if (userId == null) throw httpError(401, 'Authentication required');
  const vault = await getVault(familyId);
  const member = await FamilyVaultMember.findOne({
    where: { familyId, userId, status: 'active' },
  });
  if (!member) throw httpError(403, 'Active family membership required');
  if (ownerOnly && member.role !== 'owner') throw httpError(403, 'Family owner required');
  const device = await FamilyVaultDevice.findOne({
    where: { id: deviceId, familyId, userId, status: 'active' },
  });
  if (!device) throw httpError(403, 'Active family device required');
  return { vault, member, device };
}

async function createVault(userId, body, deviceId) {
  await ensureSchema();
  assertNoForbiddenFields(body);
  assertAllowedKeys(body, ['name', 'timezone', 'wrap', 'recoveryCodeVerifier'], 'vault');
  const name = requiredString(body.name, 'vault.name', 120);
  const timezone = body.timezone === undefined ? 'UTC' : body.timezone;
  const wrap = normalizeWrap(body.wrap);
  const recoveryCodeVerifier = body.recoveryCodeVerifier === undefined
    ? undefined
    : requiredString(body.recoveryCodeVerifier, 'vault.recoveryCodeVerifier', 64);
  if (recoveryCodeVerifier !== undefined && !/^[0-9a-f]{64}$/i.test(recoveryCodeVerifier)) {
    throw httpError(400, 'vault.recoveryCodeVerifier must be a SHA-256 hex digest');
  }
  if (!validTimezone(timezone)) throw httpError(400, 'vault.timezone must be a valid IANA timezone');
  const recoveryCode = body.wrap === undefined ? createRecoveryCode() : undefined;
  const requestedId = wrap && typeof wrap === 'object' ? wrap.familyId : undefined;
  const initialDeviceId = deviceId === undefined ? undefined : requiredString(deviceId, 'deviceId', 160);
  if (requestedId !== undefined) {
    if (typeof requestedId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestedId)) {
      throw httpError(400, 'vault.wrap.familyId must be a UUID');
    }
    if (await FamilyVault.findByPk(requestedId)) throw httpError(409, 'Family vault already exists');
  }
  let vault;
  try {
    vault = await sequelize.transaction(async (transaction) => {
      // eslint-disable-next-line no-await-in-loop
      const created = await FamilyVault.create({
        id: requestedId,
        name,
        ownerUserId: userId,
        timezone,
        timezoneVersion: 1,
        changeRevision: 0,
        recoveryCodeVerifier: recoveryCode ? verifierFor(recoveryCode) : (recoveryCodeVerifier || null),
        wrap: wrap === undefined ? null : wrap,
      }, { transaction });
      // eslint-disable-next-line no-await-in-loop
      await FamilyVaultMember.create({
        familyId: created.id,
        userId,
        role: 'owner',
        status: 'active',
      }, { transaction });
      if (initialDeviceId) {
        // eslint-disable-next-line no-await-in-loop
        await FamilyVaultDevice.create({
          id: initialDeviceId,
          familyId: created.id,
          userId,
          deviceName: 'Initial device',
          status: 'active',
        }, { transaction });
      }
      return created;
    });
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      throw httpError(409, 'Family vault already exists');
    }
    throw err;
  }
  return recoveryCode
    ? { vault: publicVault(vault), recoveryCode }
    : { vault: publicVault(vault) };
}

async function updateVault(userId, familyId, deviceId, body) {
  assertNoForbiddenFields(body);
  assertAllowedKeys(body, ['name', 'timezone', 'wrap', 'recoveryCodeVerifier'], 'vault');
  await authorizeFamilyAccess(userId, familyId, deviceId, {
    ownerOnly: body.wrap !== undefined || body.recoveryCodeVerifier !== undefined,
  });
  const vault = await sequelize.transaction(async (transaction) => {
    // eslint-disable-next-line no-await-in-loop
    const current = await FamilyVault.findByPk(familyId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!current) throw httpError(404, 'Family vault not found');
    const patch = {};
    if (body.name !== undefined) patch.name = requiredString(body.name, 'vault.name', 120);
    if (body.wrap !== undefined) {
      patch.wrap = normalizeWrap(body.wrap);
      if (patch.wrap !== null && body.recoveryCodeVerifier === undefined) patch.recoveryCodeVerifier = null;
    }
    if (body.recoveryCodeVerifier !== undefined) {
      const verifier = requiredString(body.recoveryCodeVerifier, 'vault.recoveryCodeVerifier', 64);
      if (!/^[0-9a-f]{64}$/i.test(verifier)) {
        throw httpError(400, 'vault.recoveryCodeVerifier must be a SHA-256 hex digest');
      }
      patch.recoveryCodeVerifier = verifier;
    }
    if (body.timezone !== undefined) {
      if (!validTimezone(body.timezone)) throw httpError(400, 'vault.timezone must be a valid IANA timezone');
      if (body.timezone !== current.timezone) {
        patch.timezone = body.timezone;
        patch.timezoneVersion = current.timezoneVersion + 1;
      }
    }
    if (Object.keys(patch).length > 0) await current.update(patch, { transaction });
    return current;
  });
  return publicVault(vault);
}

async function listMembers(userId, familyId, deviceId) {
  await authorizeFamilyAccess(userId, familyId, deviceId);
  return FamilyVaultMember.findAll({
    where: { familyId },
    attributes: ['id', 'familyId', 'userId', 'role', 'status', 'joinedAt', 'revokedAt'],
    order: [['joinedAt', 'ASC']],
  });
}

async function addMember(userId, familyId, deviceId, body) {
  assertNoForbiddenFields(body);
  assertAllowedKeys(body, ['userId'], 'member');
  await authorizeFamilyAccess(userId, familyId, deviceId, { ownerOnly: true });
  if (!Number.isSafeInteger(body.userId) || body.userId <= 0) {
    throw httpError(400, 'member.userId must be a positive integer');
  }
  const existing = await FamilyVaultMember.findOne({ where: { familyId, userId: body.userId } });
  if (existing) {
    if (existing.status === 'active') throw httpError(409, 'Family member already exists');
    await existing.update({ status: 'active', role: 'member', revokedAt: null });
    return existing;
  }
  return FamilyVaultMember.create({ familyId, userId: body.userId, role: 'member', status: 'active' });
}

async function revokeMember(userId, familyId, deviceId, memberId) {
  const { vault } = await authorizeFamilyAccess(userId, familyId, deviceId, { ownerOnly: true });
  const member = await sequelize.transaction(async (transaction) => {
    // eslint-disable-next-line no-await-in-loop
    const current = await FamilyVaultMember.findOne({ where: { id: memberId, familyId }, transaction });
    if (!current) throw httpError(404, 'Family member not found');
    if (current.role === 'owner' || current.userId === vault.ownerUserId) {
      throw httpError(409, 'Cannot revoke the family owner');
    }
    // eslint-disable-next-line no-await-in-loop
    await current.update({ status: 'revoked', revokedAt: new Date() }, { transaction });
    // eslint-disable-next-line no-await-in-loop
    await FamilyVaultDevice.update(
      { status: 'revoked', revokedAt: new Date() },
      { where: { familyId, userId: current.userId, status: 'active' }, transaction }
    );
    return current;
  });
  return member;
}

async function joinWithRecoveryCode(userId, familyId, body) {
  await ensureSchema();
  assertNoForbiddenFields(body);
  assertAllowedKeys(body, ['recoveryCode', 'deviceName'], 'join');
  const recoveryCode = requiredString(body.recoveryCode, 'join.recoveryCode', 256);
  const deviceName = requiredString(body.deviceName, 'join.deviceName', 120);
  const vault = await FamilyVault.findByPk(familyId);
  if (!vault) throw httpError(404, 'Family vault not found');
  if (!safeEqualHex(vault.recoveryCodeVerifier, verifierFor(recoveryCode))) {
    throw httpError(403, 'Invalid recovery code');
  }
  const [member, created] = await FamilyVaultMember.findOrCreate({
    where: { familyId, userId },
    defaults: { familyId, userId, role: 'member', status: 'active' },
  });
  if (member.status !== 'active') await member.update({ status: 'active', revokedAt: null });
  const device = await FamilyVaultDevice.create({
    familyId,
    userId,
    deviceName,
    status: 'active',
  });
  return { member: created ? member : await member.reload(), device };
}

async function registerDevice(userId, familyId, currentDeviceId, body) {
  assertNoForbiddenFields(body);
  assertAllowedKeys(body, ['deviceName'], 'device');
  const deviceName = requiredString(body.deviceName, 'device.deviceName', 120);
  await authorizeFamilyAccess(userId, familyId, currentDeviceId, {});
  return FamilyVaultDevice.create({ familyId, userId, deviceName, status: 'active' });
}

async function revokeDevice(userId, familyId, deviceId, targetDeviceId) {
  const { member } = await authorizeFamilyAccess(userId, familyId, deviceId);
  const device = await FamilyVaultDevice.findOne({
    where: { id: targetDeviceId, familyId, status: 'active' },
  });
  if (!device) throw httpError(404, 'Family device not found');
  if (member.role !== 'owner' && device.userId !== userId) throw httpError(403, 'Cannot revoke this device');
  await device.update({ status: 'revoked', revokedAt: new Date() });
  return device;
}

function deviceStatus(device, now = Date.now()) {
  const lastSeenMs = device.lastSeenAt ? new Date(device.lastSeenAt).getTime() : 0;
  return {
    deviceId: device.id,
    online: device.status === 'active' && lastSeenMs > 0 && now - lastSeenMs <= DEVICE_ONLINE_WINDOW_MS,
    locked: device.locked === true,
    executorReady: device.executorReady === true,
    lastSeenAt: lastSeenMs > 0 ? lastSeenMs : null,
  };
}

async function resolveFamilyId(userId, deviceId) {
  await ensureSchema();
  const device = await FamilyVaultDevice.findOne({
    where: { id: deviceId, userId, status: 'active' },
  });
  if (!device) throw httpError(403, 'Active family device required');
  const member = await FamilyVaultMember.findOne({
    where: { familyId: device.familyId, userId, status: 'active' },
  });
  if (!member) throw httpError(403, 'Active family membership required');
  return device.familyId;
}

async function getDeviceStatus(userId, familyId, currentDeviceId, targetDeviceId) {
  await authorizeFamilyAccess(userId, familyId, currentDeviceId);
  const device = await FamilyVaultDevice.findOne({ where: { id: targetDeviceId, familyId } });
  if (!device) throw httpError(404, 'Family device not found');
  return deviceStatus(device);
}

async function heartbeatDevice(userId, familyId, currentDeviceId, targetDeviceId, body) {
  assertNoForbiddenFields(body);
  assertAllowedKeys(body, ['locked', 'executorReady'], 'heartbeat');
  if (typeof body.locked !== 'boolean' || typeof body.executorReady !== 'boolean') {
    throw httpError(400, 'heartbeat.locked and heartbeat.executorReady must be booleans');
  }
  await authorizeFamilyAccess(userId, familyId, currentDeviceId);
  if (currentDeviceId !== targetDeviceId) throw httpError(403, 'A device can only heartbeat for itself');
  const now = new Date();
  const [updated] = await FamilyVaultDevice.update(
    { locked: body.locked, executorReady: body.executorReady, lastSeenAt: now },
    { where: { id: targetDeviceId, familyId, userId, status: 'active' } }
  );
  if (updated !== 1) throw httpError(403, 'Active family device required');
  const device = await FamilyVaultDevice.findOne({ where: { id: targetDeviceId, familyId, userId } });
  return deviceStatus(device, now.getTime());
}

async function rotateRecoveryCode(userId, familyId, deviceId, body = {}) {
  assertNoForbiddenFields(body);
  assertAllowedKeys(body, ['wrap', 'recoveryCodeVerifier'], 'rotation');
  const { vault } = await authorizeFamilyAccess(userId, familyId, deviceId, { ownerOnly: true });
  const verifier = requiredString(body.recoveryCodeVerifier, 'vault.recoveryCodeVerifier', 64);
  if (!/^[0-9a-f]{64}$/i.test(verifier)) {
    throw httpError(400, 'vault.recoveryCodeVerifier must be a SHA-256 hex digest');
  }
  let wrap;
  try {
    wrap = normalizeWrap(body.wrap);
    if (!wrap) throw new Error('wrap is required');
    // Reuse the device/runtime protocol validator rather than inventing a weaker
    // cloud-only schema. The server stores ciphertext only and cannot derive a
    // replacement recovery envelope without the master key.
    const { validateVaultWrap } = require('../../../backend/src/services/familyVaultProtocol');
    validateVaultWrap(wrap);
  } catch (err) {
    throw httpError(400, `Invalid recovery rotation wrap: ${err.message}`);
  }
  if (wrap.familyId !== familyId) throw httpError(400, 'Vault wrap familyId does not match the route');
  const updated = await sequelize.transaction(async (transaction) => {
    // eslint-disable-next-line no-await-in-loop
    const current = await FamilyVault.findByPk(familyId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!current) throw httpError(404, 'Family vault not found');
    if (!current.wrap) throw httpError(409, 'Vault has no recovery wrap to rotate');
    if (!isDeepStrictEqual(wrap.passphrase, current.wrap.passphrase)) {
      throw httpError(400, 'Recovery rotation must preserve the passphrase wrap');
    }
    // A single SQL UPDATE is the atomic commit point: readers can observe the old
    // pair or the new pair, never a verifier paired with the wrong master-key wrap.
    // eslint-disable-next-line no-await-in-loop
    await current.update({ wrap, recoveryCodeVerifier: verifier }, { transaction });
    return current;
  });
  return { wrap: updated.wrap };
}

async function listRecords(userId, familyId, deviceId) {
  await authorizeFamilyAccess(userId, familyId, deviceId);
  const rows = await FamilyVaultRecord.findAll({
    where: { familyId },
    order: [['updatedAt', 'ASC']],
  });
  return rows.map(publicRecord);
}

async function nextChangeRevision(familyId, transaction) {
  const vault = await FamilyVault.findByPk(familyId, { transaction, lock: transaction.LOCK.UPDATE });
  if (!vault) throw httpError(404, 'Family vault not found');
  const next = Number(vault.changeRevision) + 1;
  await vault.update({ changeRevision: next }, { transaction });
  return next;
}

async function createRecord(userId, familyId, deviceId, body, kind = 'default', options = {}) {
  const input = validateRecordInput(body);
  const normalizedKind = requiredString(kind, 'kind', 80);
  await authorizeFamilyAccess(userId, familyId, deviceId);
  const existing = await FamilyVaultRecord.findOne({ where: { familyId, kind: normalizedKind, recordId: input.recordId } });
  if (existing) throw httpError(409, 'Record already exists', { current: publicRecord(existing) });
  try {
    const record = await sequelize.transaction(async (transaction) => {
      // eslint-disable-next-line no-await-in-loop
      const changeRevision = await nextChangeRevision(familyId, transaction);
      // eslint-disable-next-line no-await-in-loop
      return FamilyVaultRecord.create({
        familyId,
        recordId: input.recordId,
        kind: normalizedKind,
        ciphertext: input.ciphertext,
        nonce: input.nonce,
        authTag: input.authTag,
        algorithm: input.algorithm,
        metadata: input.metadata === undefined ? null : input.metadata,
        revision: 1,
        changeRevision,
        deleted: options.deleted === true,
        createdByUserId: userId,
        updatedByUserId: userId,
        lastDeviceId: deviceId,
      }, { transaction });
    });
    return publicRecord(record);
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      const current = await FamilyVaultRecord.findOne({ where: { familyId, kind: normalizedKind, recordId: input.recordId } });
      throw httpError(409, 'Record already exists', { current: publicRecord(current) });
    }
    throw err;
  }
}

async function updateRecord(userId, familyId, deviceId, recordId, ifMatch, body, kind = 'default', options = {}) {
  const expectedRevision = parseIfMatch(ifMatch);
  const input = validateRecordInput(body, { partial: true });
  if (Object.keys(input).length === 0) throw httpError(400, 'At least one record field is required');
  const normalizedKind = requiredString(kind, 'kind', 80);
  await authorizeFamilyAccess(userId, familyId, deviceId);
  const where = { familyId, kind: normalizedKind, recordId };
  const record = await sequelize.transaction(async (transaction) => {
    // eslint-disable-next-line no-await-in-loop
    const changeRevision = await nextChangeRevision(familyId, transaction);
    // eslint-disable-next-line no-await-in-loop
    const current = await FamilyVaultRecord.findOne({ where, transaction });
    if (!current) throw httpError(404, 'Record not found');
    if (current.deleted && !options.allowTombstoneUpdate) {
      throw httpError(409, 'Record is tombstoned', { current: publicRecord(current) });
    }
    if (current.revision !== expectedRevision) {
      throw httpError(409, 'Record revision conflict', { current: publicRecord(current) });
    }
    const patch = {
      ...input,
      revision: expectedRevision + 1,
      changeRevision,
      updatedByUserId: userId,
      lastDeviceId: deviceId,
    };
    if (typeof options.deleted === 'boolean') patch.deleted = options.deleted;
    // eslint-disable-next-line no-await-in-loop
    const [updated] = await FamilyVaultRecord.update(patch, {
      where: { ...where, revision: expectedRevision },
      transaction,
    });
    if (updated !== 1) {
      // eslint-disable-next-line no-await-in-loop
      const latest = await FamilyVaultRecord.findOne({ where, transaction });
      throw httpError(409, 'Record revision conflict', { current: publicRecord(latest) });
    }
    // eslint-disable-next-line no-await-in-loop
    return current.reload({ transaction });
  });
  return publicRecord(record);
}

async function deleteRecord(userId, familyId, deviceId, recordId, ifMatch, kind = 'default') {
  const expectedRevision = parseIfMatch(ifMatch);
  await authorizeFamilyAccess(userId, familyId, deviceId);
  const where = { familyId, kind: requiredString(kind, 'kind', 80), recordId };
  const record = await sequelize.transaction(async (transaction) => {
    // eslint-disable-next-line no-await-in-loop
    const changeRevision = await nextChangeRevision(familyId, transaction);
    // eslint-disable-next-line no-await-in-loop
    const current = await FamilyVaultRecord.findOne({ where, transaction });
    if (!current) throw httpError(404, 'Record not found');
    if (current.revision !== expectedRevision) {
      throw httpError(409, 'Record revision conflict', { current: publicRecord(current) });
    }
    // eslint-disable-next-line no-await-in-loop
    const [updated] = await FamilyVaultRecord.update(
      {
        deleted: true,
        ciphertext: null,
        nonce: null,
        authTag: null,
        algorithm: null,
        metadata: null,
        revision: expectedRevision + 1,
        changeRevision,
        updatedByUserId: userId,
        lastDeviceId: deviceId,
      },
      { where: { ...where, revision: expectedRevision }, transaction }
    );
    if (updated !== 1) {
      // eslint-disable-next-line no-await-in-loop
      const latest = await FamilyVaultRecord.findOne({ where, transaction });
      throw httpError(409, 'Record revision conflict', { current: publicRecord(latest) });
    }
    // eslint-disable-next-line no-await-in-loop
    return current.reload({ transaction });
  });
  return publicRecord(record);
}

async function listChanges(userId, familyId, deviceId, since) {
  await authorizeFamilyAccess(userId, familyId, deviceId);
  const revision = since === undefined ? 0 : Number(since);
  if (!Number.isSafeInteger(revision) || revision < 0) throw httpError(400, 'since must be a non-negative integer');
  return FamilyVaultRecord.findAll({
    where: {
      familyId,
      changeRevision: { [require('sequelize').Op.gt]: revision },
    },
    attributes: ['recordId', 'kind', 'revision', 'changeRevision', 'deleted', 'updatedAt'],
    order: [['changeRevision', 'ASC']],
  });
}

async function bootstrap(userId, familyId, deviceId, since) {
  const { vault } = await authorizeFamilyAccess(userId, familyId, deviceId);
  const records = await listRecords(userId, familyId, deviceId);
  const changes = await listChanges(userId, familyId, deviceId, since);
  return { vault: publicVault(vault), revision: Number(vault.changeRevision), wrap: vault.wrap, records, changes };
}

function parseScopedIfMatch(header, familyId) {
  if (typeof header !== 'string') throw httpError(428, 'If-Match is required');
  const match = /^"([^:"]+):(\d+)"$/.exec(header.trim());
  if (!match) throw httpError(400, 'If-Match must have the form "familyId:revision"');
  if (match[1] !== familyId) throw httpError(409, 'If-Match family does not match the route');
  const revision = Number(match[2]);
  if (!Number.isSafeInteger(revision) || revision < 0) throw httpError(400, 'If-Match revision must be non-negative');
  return String(revision);
}

module.exports = {
  ensureSchema,
  ensureModelSchema,
  httpError,
  assertNoForbiddenFields,
  assertAllowedKeys,
  requiredString,
  compatibleRecordInput,
  validTimezone,
  authorizeFamilyAccess,
  resolveFamilyId,
  createVault,
  updateVault,
  listMembers,
  addMember,
  revokeMember,
  joinWithRecoveryCode,
  registerDevice,
  revokeDevice,
  getDeviceStatus,
  heartbeatDevice,
  rotateRecoveryCode,
  listRecords,
  createRecord,
  updateRecord,
  deleteRecord,
  listChanges,
  bootstrap,
  parseScopedIfMatch,
};
