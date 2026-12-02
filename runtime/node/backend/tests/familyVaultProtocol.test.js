'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  ERROR_CODES,
  FamilyVaultError,
  DEFAULT_KDF_PARAMS,
  KDF_LIMITS,
  validateKdfParams,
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
} = require('../src/services/familyVaultProtocol');

function hasCode(code) {
  return (error) => error instanceof FamilyVaultError && error.code === code;
}

function recordEnvelope() {
  return {
    v: 1,
    alg: 'AES-256-GCM',
    kdf: 'scrypt',
    kdfParams: { ...DEFAULT_KDF_PARAMS },
    salt: 'AAECAwQFBgcICQoLDA0ODw==',
    familyId: 'family-001',
    kind: 'profile',
    recordId: 'profile-001',
    revision: 1,
    keyVersion: 2,
    wrapIv: 'EBESExQVFhcYGRob',
    wrapTag: 'R4T+/DIrWLthYBH6XIBkmA==',
    wrappedDek: 'uBH+eEdVNSMQYHSuqLNL3lWuQWDOxYZysIhtV3/Y6mY=',
    iv: 'ICEiIyQlJicoKSor',
    tag: '0RkJPbOGMtxqREityx2YfA==',
    ct: 'j08bzr3hEqR2a4HToH37Gxj86Gvf76FjTXXiJR5XeB3NtUfu',
  };
}

function masterWrapEnvelope(familyId = 'family-001') {
  return {
    v: 1,
    alg: 'AES-256-GCM',
    kdf: 'scrypt',
    kdfParams: { ...DEFAULT_KDF_PARAMS },
    salt: 'AAECAwQFBgcICQoLDA0ODw==',
    familyId,
    iv: 'EBESExQVFhcYGRob',
    tag: 'R4T+/DIrWLthYBH6XIBkmA==',
    wrappedMasterKey: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=',
  };
}

test('protocol exposes stable versions, algorithms, and bounded KDF defaults', () => {
  assert.equal(DEFAULT_KDF_PARAMS.N, 16384);
  assert.equal(KDF_LIMITS.maxN, 65536);
  assert.equal(KDF_LIMITS.maxmem, 128 * 1024 * 1024);
  assert.deepEqual(validateKdfParams({ ...DEFAULT_KDF_PARAMS }), DEFAULT_KDF_PARAMS);
});

test('record context requires stable identity and monotonic integer fields', () => {
  const context = {
    familyId: 'family-001',
    kind: 'profile',
    recordId: 'profile-001',
    revision: 0,
    keyVersion: 1,
  };
  assert.equal(validateRecordContext(context), context);
  for (const change of [
    { kind: 'other' },
    { revision: -1 },
    { keyVersion: 1.5 },
    { recordId: '' },
  ]) {
    assert.throws(() => validateRecordContext({ ...context, ...change }));
  }
});

test('record envelope validator accepts the Node known vector shape', () => {
  const envelope = recordEnvelope();
  assert.equal(validateRecordEnvelope(envelope), envelope);
});

test('record envelope validator rejects missing, unknown, and secret-bearing fields', () => {
  const envelope = recordEnvelope();
  const missing = { ...envelope };
  delete missing.ct;
  assert.throws(() => validateRecordEnvelope(missing), hasCode(ERROR_CODES.INVALID_ENVELOPE));
  assert.throws(
    () => validateRecordEnvelope({ ...envelope, plaintext: { displayName: 'Ada' } }),
    hasCode(ERROR_CODES.SECRET_FIELD_FORBIDDEN)
  );
  assert.throws(
    () => validateRecordEnvelope({ ...envelope, apiKey: 'must-not-sync' }),
    hasCode(ERROR_CODES.SECRET_FIELD_FORBIDDEN)
  );
});

test('record envelope validator rejects non-canonical base64 and wrong byte lengths', () => {
  const envelope = recordEnvelope();
  assert.throws(
    () => validateRecordEnvelope({ ...envelope, salt: 'AAECAwQFBgcICQoLDA0ODw' }),
    hasCode(ERROR_CODES.INVALID_ENVELOPE)
  );
  assert.throws(
    () => validateRecordEnvelope({ ...envelope, iv: 'AA==' }),
    hasCode(ERROR_CODES.INVALID_ENVELOPE)
  );
  assert.throws(
    () => validateRecordEnvelope({ ...envelope, ct: '' }),
    hasCode(ERROR_CODES.INVALID_ENVELOPE)
  );
});

test('record envelope validator rejects unknown versions and algorithms', () => {
  const envelope = recordEnvelope();
  assert.throws(
    () => validateRecordEnvelope({ ...envelope, v: 2 }),
    hasCode(ERROR_CODES.UNKNOWN_VERSION)
  );
  assert.throws(
    () => validateRecordEnvelope({ ...envelope, alg: 'AES-128-GCM' }),
    hasCode(ERROR_CODES.UNSUPPORTED_ALGORITHM)
  );
  assert.throws(
    () => validateRecordEnvelope({ ...envelope, kdf: 'pbkdf2' }),
    hasCode(ERROR_CODES.UNSUPPORTED_KDF)
  );
});

test('KDF validator rejects resource poisoning and undeclared parameters', () => {
  for (const params of [
    { N: 2 ** 31, r: 8, p: 1, keylen: 32 },
    { N: 16384, r: 1024, p: 1, keylen: 32 },
    { N: 16384, r: 8, p: 1024, keylen: 32 },
    { N: 16384, r: 8, p: 1, keylen: 64 },
    { N: 16384, r: 8, p: 1, keylen: 32, maxmem: 2 ** 40 },
  ]) {
    assert.throws(() => validateKdfParams(params), hasCode(ERROR_CODES.INVALID_KDF_PARAMS));
  }
});

test('master wrap and vault wrap validators enforce family binding', () => {
  const passphrase = masterWrapEnvelope();
  const recovery = masterWrapEnvelope();
  assert.equal(validateMasterWrapEnvelope(passphrase), passphrase);
  const wrap = { v: 1, familyId: 'family-001', passphrase, recovery };
  assert.equal(validateVaultWrap(wrap), wrap);
  assert.throws(
    () => validateVaultWrap({ ...wrap, recovery: masterWrapEnvelope('family-002') }),
    hasCode(ERROR_CODES.CONTEXT_MISMATCH)
  );
  assert.throws(() => validateVaultWrap({ ...wrap, v: 9 }), hasCode(ERROR_CODES.UNKNOWN_VERSION));
});

test('sync payload validator rejects secret-like fields at any depth and casing', () => {
  const forbidden = [
    'secret',
    'apiKey',
    'api_key',
    'plaintext',
    'passphrase',
    'recoveryCode',
    'masterKey',
    'token',
    'privateKey',
    'accessToken',
    'authorization',
    'clientSecret',
  ];
  for (const field of forbidden) {
    assert.throws(
      () => validateSyncPayload({ envelope: recordEnvelope(), nested: [{ [field]: 'value' }] }),
      hasCode(ERROR_CODES.SECRET_FIELD_FORBIDDEN)
    );
  }
  assert.doesNotThrow(() =>
    validateSyncPayload({ envelope: recordEnvelope(), budget: { daily: { tokens: 100 } } })
  );
});

test('ProfilePlaintext validates the device-local profile shape', () => {
  const profile = {
    profileId: 'profile-001',
    schemaVersion: 1,
    displayName: 'Ada',
    provider: 'opencode',
    endpoint: 'https://example.invalid/v1',
    defaultModel: 'model-a',
    timezone: 'Asia/Shanghai',
    budget: { daily: { tokens: 1000, requests: 10 } },
    keyBindings: [
      { bindingId: 'binding-1', keyId: 'key-1', provider: 'opencode', priority: 1, enabled: true },
    ],
  };
  assert.equal(validateProfilePlaintext(profile), profile);
  assert.throws(
    () => validateProfilePlaintext({ ...profile, displayName: '' }),
    hasCode(ERROR_CODES.INVALID_PLAINTEXT)
  );
  assert.throws(
    () => validateProfilePlaintext({ ...profile, keyBindings: [{ bindingId: 'b' }] }),
    hasCode(ERROR_CODES.INVALID_PLAINTEXT)
  );
  assert.throws(
    () => validateProfilePlaintext({ ...profile, secret: 'no' }),
    hasCode(ERROR_CODES.INVALID_PLAINTEXT)
  );
});

test('KeyPlaintext permits a local credential but never in a sync payload', () => {
  const key = {
    keyId: 'key-1',
    schemaVersion: 1,
    provider: 'opencode',
    secret: 'test-only-not-a-real-secret',
    label: 'home',
    endpoint: 'https://example.invalid/v1',
  };
  assert.equal(validateKeyPlaintext(key), key);
  assert.equal(
    validateKeyPlaintext({ ...key, secret: undefined, apiKey: 'test-only-api-key' }).apiKey,
    'test-only-api-key'
  );
  assert.throws(
    () => validateKeyPlaintext({ ...key, secret: '' }),
    hasCode(ERROR_CODES.INVALID_PLAINTEXT)
  );
  assert.throws(
    () => validateKeyPlaintext({ ...key, apiKey: 'two-credentials' }),
    hasCode(ERROR_CODES.INVALID_PLAINTEXT)
  );
  assert.throws(() => validateSyncPayload({ key }), hasCode(ERROR_CODES.SECRET_FIELD_FORBIDDEN));
});

test('Budget validates daily cost, token, and request limits', () => {
  const budget = {
    warnRatio: 0.8,
    daily: { costMicroUsd: 1_000_000, tokens: 1000, requests: 10, dailyCostUsd: 1 },
  };
  assert.equal(validateBudget(budget), budget);
  assert.throws(
    () => validateBudget({ daily: { tokens: -1 } }),
    hasCode(ERROR_CODES.INVALID_SCHEMA)
  );
  assert.throws(
    () => validateBudget({ daily: { requests: 1.5 } }),
    hasCode(ERROR_CODES.INVALID_SCHEMA)
  );
  assert.throws(() => validateBudget({ warnRatio: 2 }), hasCode(ERROR_CODES.INVALID_SCHEMA));
});

test('RequestContext accepts only secret-free identity fields', () => {
  const context = {
    requestId: 'request-001',
    familyId: 'family-001',
    profileId: 'profile-001',
    profileRevision: 3,
    deviceId: 'device-001',
    traceId: 'trace-001',
  };
  assert.equal(validateRequestContext(context), context);
  assert.throws(
    () => validateRequestContext({ ...context, apiKey: 'must-not-copy' }),
    hasCode(ERROR_CODES.INVALID_SCHEMA)
  );
  assert.throws(
    () => validateRequestContext({ ...context, profileRevision: -1 }),
    hasCode(ERROR_CODES.INVALID_SCHEMA)
  );
});

test('UsageEvent validates token totals, cost, and occurrence time', () => {
  const event = {
    eventId: 'event-001',
    familyId: 'family-001',
    profileId: 'profile-001',
    deviceId: 'device-001',
    requestId: 'request-001',
    attemptOrdinal: 1,
    occurredAt: 1700000000000,
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
    costMicroUsd: 2,
    requestCount: 1,
  };
  assert.equal(validateUsageEvent(event), event);
  assert.throws(
    () => validateUsageEvent({ ...event, totalTokens: 14 }),
    hasCode(ERROR_CODES.INVALID_SCHEMA)
  );
  assert.throws(
    () => validateUsageEvent({ ...event, costMicroUsd: -1 }),
    hasCode(ERROR_CODES.INVALID_SCHEMA)
  );
});
