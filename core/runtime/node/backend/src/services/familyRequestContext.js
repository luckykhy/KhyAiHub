'use strict';

const { AsyncLocalStorage } = require('async_hooks');

const CONTEXT_FIELDS = Object.freeze([
  'familyId',
  'profileId',
  'profileRevision',
  'requestId',
  'traceId',
  'sessionId',
  'userId',
  'deviceId',
  'executorNodeId',
]);
const store = new AsyncLocalStorage();
const _id = (value) => (typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '');

/**
 * Immutable, secret-free request identity. Unknown fields (including apiKey)
 * are deliberately discarded rather than copied into diagnostics.
 */
function createRequestContext(input = {}) {
  const source = input && input.requestContext && typeof input.requestContext === 'object'
    ? input.requestContext
    : input;
  const values = {};
  for (const field of CONTEXT_FIELDS) {
    const value = _id(source[field]);
    if (value) values[field] = value;
  }
  return Object.freeze(values);
}

function getRequestContext() {
  return Object.freeze({ ...(store.getStore() || {}) });
}

function withRequestContext(input, fn) {
  const context = createRequestContext(input);
  const traceContext = {};
  for (const field of CONTEXT_FIELDS) {
    if (context[field]) traceContext[field] = context[field];
  }
  const run = () => store.run(context, () => fn(context));
  try {
    return require('./traceAuditService').runWithContext(traceContext, run);
  } catch {
    return run();
  }
}

let _activeProfileCache = { at: 0, id: '', familyId: '', profileRevision: 0, deviceId: '' };

function getActiveFamilyContext() {
  const now = Date.now();
  if (now - _activeProfileCache.at < 1000) {
    return {
      familyId: _activeProfileCache.familyId,
      profileId: _activeProfileCache.id,
      profileRevision: _activeProfileCache.profileRevision,
      deviceId: _activeProfileCache.deviceId,
    };
  }
  try {
    const runtime = require('./familyVaultRuntime').getDefaultRuntime();
    const id = String(runtime.store.getActiveProfileId() || '').trim();
    _activeProfileCache = {
      at: now,
      id,
      familyId: id ? String(runtime.familyId || '') : '',
      profileRevision: id ? Number(runtime.store.all().revision) || 0 : 0,
      deviceId: id ? String(runtime.store.getDeviceId() || '') : '',
    };
  } catch {
    _activeProfileCache = { at: now, id: '', familyId: '', profileRevision: 0, deviceId: '' };
  }
  return {
    familyId: _activeProfileCache.familyId,
    profileId: _activeProfileCache.id,
    profileRevision: _activeProfileCache.profileRevision,
    deviceId: _activeProfileCache.deviceId,
  };
}

function getActiveFamilyProfileId() {
  return getActiveFamilyContext().profileId;
}

function isProfileRequest(context = getRequestContext()) {
  return Boolean(context && context.profileId);
}
module.exports = {
  CONTEXT_FIELDS,
  createRequestContext,
  getRequestContext,
  getActiveFamilyContext,
  getActiveFamilyProfileId,
  withRequestContext,
  isProfileRequest,
};
