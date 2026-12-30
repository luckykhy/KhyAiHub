'use strict';

const PROTOCOL_VERSION = 1;
const ALGORITHM = 'AES-256-GCM';
const KDF = 'scrypt';
const MASTER_KEY_BYTES = 32;
const DEK_BYTES = 32;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const MAX_CIPHERTEXT_BYTES = 1024 * 1024;

const DEFAULT_KDF_PARAMS = Object.freeze({ N: 16384, r: 8, p: 1, keylen: 32 });
const KDF_LIMITS = Object.freeze({
  minN: 1024,
  maxN: 65536,
  minR: 1,
  maxR: 16,
  maxP: 8,
  keylen: 32,
  maxmem: 128 * 1024 * 1024,
});

const ERROR_CODES = Object.freeze({
  UNKNOWN_VERSION: 'UNKNOWN_VERSION',
  UNSUPPORTED_ALGORITHM: 'UNSUPPORTED_ALGORITHM',
  UNSUPPORTED_KDF: 'UNSUPPORTED_KDF',
  INVALID_KDF_PARAMS: 'INVALID_KDF_PARAMS',
  INVALID_ENVELOPE: 'INVALID_ENVELOPE',
  INVALID_SCHEMA: 'INVALID_SCHEMA',
  INVALID_PLAINTEXT: 'INVALID_PLAINTEXT',
  INVALID_PASSPHRASE: 'INVALID_PASSPHRASE',
  INVALID_RECOVERY_CODE: 'INVALID_RECOVERY_CODE',
  INVALID_MASTER_KEY: 'INVALID_MASTER_KEY',
  CONTEXT_MISMATCH: 'CONTEXT_MISMATCH',
  AUTH_FAILED: 'AUTH_FAILED',
  SECRET_FIELD_FORBIDDEN: 'SECRET_FIELD_FORBIDDEN',
});

class FamilyVaultError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'FamilyVaultError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function fail(code, message, path) {
  const error = new FamilyVaultError(code, path ? `${message} at ${path}` : message);
  if (path) error.path = path;
  throw error;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertPlainObject(value, path, code = ERROR_CODES.INVALID_SCHEMA) {
  if (!isPlainObject(value)) fail(code, 'Expected a plain object', path);
}

function assertExactKeys(value, required, optional, path, code = ERROR_CODES.INVALID_SCHEMA) {
  assertPlainObject(value, path, code);
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail(code, `Unexpected field ${key}`, path);
  }
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) {
      fail(code, `Missing required field ${key}`, path);
    }
  }
}

function assertString(value, path, options = {}) {
  const { min = 1, max = 4096, code = ERROR_CODES.INVALID_SCHEMA } = options;
  if (typeof value !== 'string') fail(code, 'Expected a string', path);
  if (value.length < min || value.length > max) {
    fail(code, `String length must be between ${min} and ${max}`, path);
  }
}

function assertSafeInteger(value, path, options = {}) {
  const { min = 0, max = Number.MAX_SAFE_INTEGER, code = ERROR_CODES.INVALID_SCHEMA } = options;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    fail(code, `Expected an integer between ${min} and ${max}`, path);
  }
}

function validateKdfParams(params, path = 'kdfParams') {
  const code = ERROR_CODES.INVALID_KDF_PARAMS;
  assertExactKeys(params, ['N', 'r', 'p', 'keylen'], [], path, code);
  for (const key of ['N', 'r', 'p', 'keylen']) {
    if (!Number.isSafeInteger(params[key]))
      fail(code, `${key} must be an integer`, `${path}.${key}`);
  }
  if (
    params.N < KDF_LIMITS.minN ||
    params.N > KDF_LIMITS.maxN ||
    (params.N & (params.N - 1)) !== 0
  ) {
    fail(
      code,
      `N must be a power of two between ${KDF_LIMITS.minN} and ${KDF_LIMITS.maxN}`,
      `${path}.N`
    );
  }
  if (params.r < KDF_LIMITS.minR || params.r > KDF_LIMITS.maxR) {
    fail(code, `r must be between ${KDF_LIMITS.minR} and ${KDF_LIMITS.maxR}`, `${path}.r`);
  }
  if (params.p < 1 || params.p > KDF_LIMITS.maxP) {
    fail(code, `p must be between 1 and ${KDF_LIMITS.maxP}`, `${path}.p`);
  }
  if (params.keylen !== KDF_LIMITS.keylen) {
    fail(code, `keylen must be ${KDF_LIMITS.keylen}`, `${path}.keylen`);
  }
  const estimatedMemory = 128 * params.r * (params.N + params.p + 2);
  if (estimatedMemory > KDF_LIMITS.maxmem) {
    fail(code, 'KDF parameters exceed the memory budget', path);
  }
  return params;
}

function decodeBase64(value, path, expectedBytes, options = {}) {
  const { code = ERROR_CODES.INVALID_ENVELOPE, maxBytes } = options;
  assertString(value, path, {
    min: 4,
    max: Math.max(4096, (maxBytes || expectedBytes || 4096) * 2),
    code,
  });
  const decoded = Buffer.from(value, 'base64');
  if (decoded.toString('base64') !== value) fail(code, 'Expected canonical base64', path);
  if (expectedBytes !== undefined && decoded.length !== expectedBytes) {
    fail(code, `Expected ${expectedBytes} bytes`, path);
  }
  if (maxBytes !== undefined && (decoded.length < 1 || decoded.length > maxBytes)) {
    fail(code, `Ciphertext must contain 1 to ${maxBytes} bytes`, path);
  }
  return decoded;
}

function validateRecordContext(context, path = 'context') {
  assertExactKeys(
    context,
    ['familyId', 'kind', 'recordId', 'revision', 'keyVersion'],
    [],
    path,
    ERROR_CODES.INVALID_SCHEMA
  );
  assertString(context.familyId, `${path}.familyId`, { max: 128 });
  if (context.kind !== 'profile' && context.kind !== 'key') {
    fail(ERROR_CODES.INVALID_SCHEMA, 'kind must be profile or key', `${path}.kind`);
  }
  assertString(context.recordId, `${path}.recordId`, { max: 128 });
  assertSafeInteger(context.revision, `${path}.revision`);
  assertSafeInteger(context.keyVersion, `${path}.keyVersion`);
  return context;
}

function validateCryptoHeader(envelope, path = 'envelope') {
  if (envelope.v !== PROTOCOL_VERSION) {
    fail(ERROR_CODES.UNKNOWN_VERSION, `Unsupported protocol version ${envelope.v}`, `${path}.v`);
  }
  if (envelope.alg !== ALGORITHM) {
    fail(ERROR_CODES.UNSUPPORTED_ALGORITHM, `Unsupported algorithm ${envelope.alg}`, `${path}.alg`);
  }
  if (envelope.kdf !== KDF) {
    fail(ERROR_CODES.UNSUPPORTED_KDF, `Unsupported KDF ${envelope.kdf}`, `${path}.kdf`);
  }
  validateKdfParams(envelope.kdfParams, `${path}.kdfParams`);
  decodeBase64(envelope.salt, `${path}.salt`, SALT_BYTES);
}

function validateRecordEnvelope(envelope) {
  assertNoForbiddenSyncFields(envelope, 'envelope');
  const code = ERROR_CODES.INVALID_ENVELOPE;
  assertExactKeys(
    envelope,
    [
      'v',
      'alg',
      'kdf',
      'kdfParams',
      'salt',
      'familyId',
      'kind',
      'recordId',
      'revision',
      'keyVersion',
      'wrapIv',
      'wrapTag',
      'wrappedDek',
      'iv',
      'tag',
      'ct',
    ],
    [],
    'envelope',
    code
  );
  validateCryptoHeader(envelope);
  validateRecordContext(
    {
      familyId: envelope.familyId,
      kind: envelope.kind,
      recordId: envelope.recordId,
      revision: envelope.revision,
      keyVersion: envelope.keyVersion,
    },
    'envelope'
  );
  decodeBase64(envelope.wrapIv, 'envelope.wrapIv', IV_BYTES);
  decodeBase64(envelope.wrapTag, 'envelope.wrapTag', TAG_BYTES);
  decodeBase64(envelope.wrappedDek, 'envelope.wrappedDek', DEK_BYTES);
  decodeBase64(envelope.iv, 'envelope.iv', IV_BYTES);
  decodeBase64(envelope.tag, 'envelope.tag', TAG_BYTES);
  decodeBase64(envelope.ct, 'envelope.ct', undefined, { maxBytes: MAX_CIPHERTEXT_BYTES });
  return envelope;
}

function validateMasterWrapEnvelope(envelope, path = 'wrap') {
  const code = ERROR_CODES.INVALID_ENVELOPE;
  assertExactKeys(
    envelope,
    ['v', 'alg', 'kdf', 'kdfParams', 'salt', 'familyId', 'iv', 'tag', 'wrappedMasterKey'],
    [],
    path,
    code
  );
  validateCryptoHeader(envelope, path);
  assertString(envelope.familyId, `${path}.familyId`, { max: 128, code });
  decodeBase64(envelope.iv, `${path}.iv`, IV_BYTES);
  decodeBase64(envelope.tag, `${path}.tag`, TAG_BYTES);
  decodeBase64(envelope.wrappedMasterKey, `${path}.wrappedMasterKey`, MASTER_KEY_BYTES);
  return envelope;
}

function validateVaultWrap(wrap) {
  const code = ERROR_CODES.INVALID_ENVELOPE;
  assertExactKeys(wrap, ['v', 'familyId', 'passphrase', 'recovery'], [], 'wrap', code);
  if (wrap.v !== PROTOCOL_VERSION) {
    fail(ERROR_CODES.UNKNOWN_VERSION, `Unsupported protocol version ${wrap.v}`, 'wrap.v');
  }
  assertString(wrap.familyId, 'wrap.familyId', { max: 128, code });
  validateMasterWrapEnvelope(wrap.passphrase, 'wrap.passphrase');
  validateMasterWrapEnvelope(wrap.recovery, 'wrap.recovery');
  if (wrap.passphrase.familyId !== wrap.familyId || wrap.recovery.familyId !== wrap.familyId) {
    fail(ERROR_CODES.CONTEXT_MISMATCH, 'Vault familyId does not match its wrappers', 'wrap');
  }
  return wrap;
}

function normalizeForbiddenField(key) {
  return key.toLowerCase().replace(/[_-]/g, '');
}

const FORBIDDEN_SYNC_FIELDS = new Set([
  'secret',
  'apikey',
  'plaintext',
  'passphrase',
  'recoverycode',
  'masterkey',
  'dek',
  'kek',
  'token',
  'password',
  'privatekey',
  'accesstoken',
  'refreshtoken',
  'authorization',
  'credential',
  'clientsecret',
]);

function assertNoForbiddenSyncFields(value, path = 'payload', seen = new Set()) {
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) fail(ERROR_CODES.INVALID_SCHEMA, 'Cyclic sync payload', path);
  seen.add(value);
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoForbiddenSyncFields(item, `${path}[${index}]`, seen));
  } else {
    for (const [key, child] of Object.entries(value)) {
      if (FORBIDDEN_SYNC_FIELDS.has(normalizeForbiddenField(key))) {
        fail(
          ERROR_CODES.SECRET_FIELD_FORBIDDEN,
          `Field ${key} is forbidden in sync payloads`,
          path
        );
      }
      assertNoForbiddenSyncFields(child, `${path}.${key}`, seen);
    }
  }
  seen.delete(value);
}

function validateSyncPayload(payload) {
  assertPlainObject(payload, 'payload');
  assertNoForbiddenSyncFields(payload);
  return payload;
}

function validateProfilePlaintext(profile) {
  assertExactKeys(
    profile,
    ['profileId', 'displayName'],
    ['schemaVersion', 'provider', 'endpoint', 'defaultModel', 'timezone', 'budget', 'keyBindings'],
    'profile',
    ERROR_CODES.INVALID_PLAINTEXT
  );
  assertString(profile.profileId, 'profile.profileId', {
    min: 1,
    max: 128,
    code: ERROR_CODES.INVALID_PLAINTEXT,
  });
  assertString(profile.displayName, 'profile.displayName', {
    min: 1,
    max: 80,
    code: ERROR_CODES.INVALID_PLAINTEXT,
  });
  if (profile.schemaVersion !== undefined) {
    assertSafeInteger(profile.schemaVersion, 'profile.schemaVersion', {
      min: 1,
      code: ERROR_CODES.INVALID_PLAINTEXT,
    });
  }
  for (const field of ['provider', 'endpoint', 'defaultModel', 'timezone']) {
    if (profile[field] !== undefined) {
      assertString(profile[field], `profile.${field}`, {
        min: 1,
        max: 2048,
        code: ERROR_CODES.INVALID_PLAINTEXT,
      });
    }
  }
  if (profile.budget !== undefined && profile.budget !== null) {
    validateBudget(profile.budget);
  }
  if (profile.keyBindings !== undefined) {
    if (!Array.isArray(profile.keyBindings) || profile.keyBindings.length > 100) {
      fail(
        ERROR_CODES.INVALID_PLAINTEXT,
        'keyBindings must be an array of at most 100 items',
        'profile.keyBindings'
      );
    }
    profile.keyBindings.forEach((binding, index) => {
      const path = `profile.keyBindings[${index}]`;
      assertExactKeys(
        binding,
        ['bindingId', 'keyId'],
        ['provider', 'priority', 'enabled'],
        path,
        ERROR_CODES.INVALID_PLAINTEXT
      );
      assertString(binding.bindingId, `${path}.bindingId`, {
        min: 1,
        max: 128,
        code: ERROR_CODES.INVALID_PLAINTEXT,
      });
      assertString(binding.keyId, `${path}.keyId`, {
        min: 1,
        max: 128,
        code: ERROR_CODES.INVALID_PLAINTEXT,
      });
      if (binding.provider !== undefined) {
        assertString(binding.provider, `${path}.provider`, {
          min: 1,
          max: 80,
          code: ERROR_CODES.INVALID_PLAINTEXT,
        });
      }
      if (binding.priority !== undefined) {
        assertSafeInteger(binding.priority, `${path}.priority`, {
          code: ERROR_CODES.INVALID_PLAINTEXT,
        });
      }
      if (binding.enabled !== undefined && typeof binding.enabled !== 'boolean') {
        fail(ERROR_CODES.INVALID_PLAINTEXT, 'enabled must be a boolean', `${path}.enabled`);
      }
    });
  }
  return profile;
}

function validateKeyPlaintext(key) {
  assertExactKeys(
    key,
    ['keyId', 'provider'],
    ['schemaVersion', 'secret', 'apiKey', 'label', 'endpoint'],
    'key',
    ERROR_CODES.INVALID_PLAINTEXT
  );
  assertString(key.keyId, 'key.keyId', {
    min: 1,
    max: 128,
    code: ERROR_CODES.INVALID_PLAINTEXT,
  });
  assertString(key.provider, 'key.provider', {
    min: 1,
    max: 80,
    code: ERROR_CODES.INVALID_PLAINTEXT,
  });
  const credentialFields = ['secret', 'apiKey'].filter((field) => key[field] !== undefined);
  if (credentialFields.length !== 1) {
    fail(ERROR_CODES.INVALID_PLAINTEXT, 'Exactly one of secret or apiKey is required', 'key');
  }
  assertString(key[credentialFields[0]], `key.${credentialFields[0]}`, {
    min: 1,
    max: 4096,
    code: ERROR_CODES.INVALID_PLAINTEXT,
  });
  if (key.schemaVersion !== undefined) {
    assertSafeInteger(key.schemaVersion, 'key.schemaVersion', {
      min: 1,
      code: ERROR_CODES.INVALID_PLAINTEXT,
    });
  }
  for (const field of ['label', 'endpoint']) {
    if (key[field] !== undefined) {
      assertString(key[field], `key.${field}`, {
        min: 1,
        max: 2048,
        code: ERROR_CODES.INVALID_PLAINTEXT,
      });
    }
  }
  return key;
}

function validateBudget(budget) {
  assertExactKeys(budget, [], ['daily', 'warnRatio'], 'budget', ERROR_CODES.INVALID_SCHEMA);
  if (budget.warnRatio !== undefined) {
    if (!Number.isFinite(budget.warnRatio) || budget.warnRatio <= 0 || budget.warnRatio > 1) {
      fail(ERROR_CODES.INVALID_SCHEMA, 'warnRatio must be in (0, 1]', 'budget.warnRatio');
    }
  }
  if (budget.daily !== undefined) {
    assertExactKeys(
      budget.daily,
      [],
      ['costMicroUsd', 'tokens', 'requests', 'dailyCostUsd', 'usd', 'dailyTokens', 'dailyRequests'],
      'budget.daily',
      ERROR_CODES.INVALID_SCHEMA
    );
    for (const field of ['costMicroUsd', 'tokens', 'requests', 'dailyTokens', 'dailyRequests']) {
      if (budget.daily[field] !== undefined) {
        assertSafeInteger(budget.daily[field], `budget.daily.${field}`);
      }
    }
    for (const field of ['dailyCostUsd', 'usd']) {
      if (budget.daily[field] !== undefined) {
        if (!Number.isFinite(budget.daily[field]) || budget.daily[field] < 0) {
          fail(
            ERROR_CODES.INVALID_SCHEMA,
            `${field} must be a non-negative number`,
            `budget.daily.${field}`
          );
        }
      }
    }
  }
  return budget;
}

function validateRequestContext(context) {
  assertExactKeys(
    context,
    [],
    [
      'familyId',
      'profileId',
      'profileRevision',
      'requestId',
      'traceId',
      'sessionId',
      'userId',
      'deviceId',
      'executorNodeId',
    ],
    'requestContext'
  );
  for (const field of Object.keys(context)) {
    if (field === 'profileRevision') {
      assertSafeInteger(context[field], `requestContext.${field}`);
    } else {
      assertString(context[field], `requestContext.${field}`, { max: 256 });
    }
  }
  return context;
}

function validateUsageEvent(event) {
  assertExactKeys(
    event,
    [
      'eventId',
      'familyId',
      'profileId',
      'deviceId',
      'requestId',
      'occurredAt',
      'inputTokens',
      'outputTokens',
      'totalTokens',
      'costMicroUsd',
      'requestCount',
    ],
    ['attemptOrdinal', 'operationId', 'keyId', 'adapter', 'provider', 'model',
      'cacheReadTokens', 'cacheWriteTokens', 'costState', 'outcome', 'httpStatus',
      'failureKind', 'retryAfterUntil'],
    'usageEvent'
  );
  for (const field of ['eventId', 'familyId', 'profileId', 'deviceId', 'requestId']) {
    assertString(event[field], `usageEvent.${field}`, { max: 128 });
  }
  for (const field of [
    'occurredAt',
    'inputTokens',
    'outputTokens',
    'totalTokens',
    'requestCount',
  ]) {
    assertSafeInteger(event[field], `usageEvent.${field}`);
  }
  if (event.costMicroUsd !== null) {
    assertSafeInteger(event.costMicroUsd, 'usageEvent.costMicroUsd');
  }
  for (const field of ['cacheReadTokens', 'cacheWriteTokens', 'httpStatus', 'retryAfterUntil']) {
    if (event[field] !== undefined && event[field] !== null) {
      assertSafeInteger(event[field], `usageEvent.${field}`);
    }
  }
  for (const field of ['operationId', 'keyId', 'adapter', 'provider', 'model', 'costState', 'outcome', 'failureKind']) {
    if (event[field] !== undefined) assertString(event[field], `usageEvent.${field}`, { max: 256 });
  }
  if (event.totalTokens !== event.inputTokens + event.outputTokens) {
    fail(
      ERROR_CODES.INVALID_SCHEMA,
      'totalTokens must equal inputTokens + outputTokens',
      'usageEvent.totalTokens'
    );
  }
  return event;
}

module.exports = {
  PROTOCOL_VERSION,
  ALGORITHM,
  KDF,
  MASTER_KEY_BYTES,
  DEK_BYTES,
  SALT_BYTES,
  IV_BYTES,
  TAG_BYTES,
  MAX_CIPHERTEXT_BYTES,
  DEFAULT_KDF_PARAMS,
  KDF_LIMITS,
  ERROR_CODES,
  FamilyVaultError,
  isPlainObject,
  validateKdfParams,
  decodeBase64,
  validateRecordContext,
  validateRecordEnvelope,
  validateMasterWrapEnvelope,
  validateVaultWrap,
  validateSyncPayload,
  validateProfilePlaintext,
  validateKeyPlaintext,
  validateBudget,
  validateRequestContext,
  validateUsageEvent,
};
