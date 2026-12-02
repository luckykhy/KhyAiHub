'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  createFamilyVault,
  unlockFamilyVault,
  recoverFamilyVault,
  rotatePassphrase,
  rotateRecovery,
  createRecoveryCode,
  sealRecord,
  openRecord,
  createKnownVector,
  canonicalJson,
} = require('../src/services/familyVaultCrypto');
const {
  ERROR_CODES,
  validateRecordEnvelope,
  validateVaultWrap,
} = require('../src/services/familyVaultProtocol');

function hasCode(code) {
  return (error) => error && error.code === code;
}

function makeVault() {
  return createFamilyVault({ passphrase: 'correct horse battery staple' });
}

function makeRecord(vault, overrides = {}) {
  const context = {
    masterKey: vault.masterKey,
    familyId: vault.familyId,
    kind: 'profile',
    recordId: 'profile-001',
    revision: 1,
    keyVersion: 1,
    ...overrides,
  };
  const plaintext = overrides.plaintext || { displayName: 'Ada', role: 'owner' };
  const envelope = sealRecord({ ...context, plaintext });
  return { context, plaintext, envelope };
}

test('passphrase rotation preserves the master key and invalidates the old passphrase', () => {
  const vault = makeVault();
  const rotated = rotatePassphrase({
    wrap: vault.wrap,
    masterKey: vault.masterKey,
    newPassphrase: 'new family passphrase',
  });
  const unlocked = unlockFamilyVault({ wrap: rotated.newWrap, passphrase: 'new family passphrase' });
  assert.deepEqual(unlocked.masterKey, vault.masterKey);
  assert.throws(
    () => unlockFamilyVault({ wrap: rotated.newWrap, passphrase: 'correct horse battery staple' }),
    hasCode(ERROR_CODES.AUTH_FAILED)
  );
});

test('family vault wraps one random master key with passphrase and recovery credentials', () => {
  const vault = makeVault();
  assert.equal(typeof vault.familyId, 'string');
  assert.equal(vault.masterKey.length, 32);
  assert.equal(vault.recovery.code.length, 43);
  assert.equal(vault.recoveryCode, vault.recovery.code);
  assert.match(vault.recovery.code, /^[A-Za-z0-9_-]+$/);
  validateVaultWrap(vault.wrap);

  const unlocked = unlockFamilyVault({
    wrap: vault.wrap,
    passphrase: 'correct horse battery staple',
  });
  assert.equal(unlocked.familyId, vault.familyId);
  assert.deepEqual(unlocked.masterKey, vault.masterKey);
  assert.throws(
    () => unlockFamilyVault({ wrap: vault.wrap, passphrase: 'wrong passphrase' }),
    hasCode(ERROR_CODES.AUTH_FAILED)
  );
});

test('caller-supplied recovery codes must meet the high-entropy length floor', () => {
  assert.throws(
    () =>
      createFamilyVault({ passphrase: 'correct horse battery staple', recoveryCode: 'too-short' }),
    hasCode(ERROR_CODES.INVALID_RECOVERY_CODE)
  );
});

test('recovery unwraps the same master key and rotates the recovery credential', () => {
  const vault = makeVault();
  const recovered = recoverFamilyVault({ wrap: vault.wrap, recoveryCode: vault.recovery.code });
  assert.equal(recovered.familyId, vault.familyId);
  assert.deepEqual(recovered.masterKey, vault.masterKey);
  assert.notEqual(recovered.newRecoveryCode, vault.recovery.code);
  validateVaultWrap(recovered.newWrap);

  assert.throws(
    () => recoverFamilyVault({ wrap: recovered.newWrap, recoveryCode: vault.recovery.code }),
    hasCode(ERROR_CODES.AUTH_FAILED)
  );
  const recoveredAgain = recoverFamilyVault({
    wrap: recovered.newWrap,
    recoveryCode: recovered.newRecoveryCode,
  });
  assert.deepEqual(recoveredAgain.masterKey, vault.masterKey);

  const unlocked = unlockFamilyVault({
    wrap: recovered.newWrap,
    passphrase: 'correct horse battery staple',
  });
  assert.deepEqual(unlocked.masterKey, vault.masterKey);
});

test('explicit recovery rotation requires the current recovery credential', () => {
  const vault = makeVault();
  const nextCode = createRecoveryCode();
  const rotated = rotateRecovery({
    wrap: vault.wrap,
    masterKey: vault.masterKey,
    currentRecoveryCode: vault.recovery.code,
    newRecoveryCode: nextCode,
  });
  assert.equal(rotated.recovery.code, nextCode);
  assert.deepEqual(
    recoverFamilyVault({ wrap: rotated.newWrap, recoveryCode: nextCode }).masterKey,
    vault.masterKey
  );
  assert.throws(
    () =>
      rotateRecovery({
        wrap: vault.wrap,
        masterKey: vault.masterKey,
        currentRecoveryCode: 'x'.repeat(43),
      }),
    hasCode(ERROR_CODES.AUTH_FAILED)
  );
});

test('profile and key records round-trip without exposing plaintext fields', () => {
  const vault = makeVault();
  const profile = makeRecord(vault);
  validateRecordEnvelope(profile.envelope);
  assert.deepEqual(
    openRecord({ ...profile.context, envelope: profile.envelope }),
    profile.plaintext
  );
  assert.equal(Object.hasOwn(profile.envelope, 'plaintext'), false);
  assert.equal(Object.hasOwn(profile.envelope, 'apiKey'), false);
  assert.equal(JSON.stringify(profile.envelope).includes('Ada'), false);

  const keyPlaintext = {
    provider: 'openai',
    apiKey: 'sk-test-only-not-a-real-key',
    label: ' household',
    model: 'test-model',
    baseUrl: 'https://example.invalid/v1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const keyRecord = makeRecord(vault, {
    kind: 'key',
    recordId: 'key-001',
    revision: 3,
    keyVersion: 2,
    plaintext: keyPlaintext,
  });
  assert.deepEqual(
    openRecord({ ...keyRecord.context, envelope: keyRecord.envelope }),
    keyPlaintext
  );
  assert.equal(JSON.stringify(keyRecord.envelope).includes(keyPlaintext.apiKey), false);
});

test('record authentication rejects tag, IV, wrapped-DEK, and ciphertext tampering', () => {
  const vault = makeVault();
  const { context, envelope } = makeRecord(vault);
  const flipFirstByte = (value) => {
    const bytes = Buffer.from(value, 'base64');
    bytes[0] ^= 1;
    return bytes.toString('base64');
  };
  for (const field of ['tag', 'iv', 'wrapTag', 'wrapIv', 'wrappedDek', 'ct']) {
    const tampered = { ...envelope, [field]: flipFirstByte(envelope[field]) };
    assert.throws(
      () => openRecord({ ...context, envelope: tampered }),
      hasCode(ERROR_CODES.AUTH_FAILED),
      `${field} tampering must fail authentication`
    );
  }
  const wrongMaster = Buffer.alloc(32, 9);
  assert.throws(
    () => openRecord({ ...context, masterKey: wrongMaster, envelope }),
    hasCode(ERROR_CODES.AUTH_FAILED)
  );
});

test('AAD binds every record identity field', () => {
  const vault = makeVault();
  const { context, envelope } = makeRecord(vault);
  const changes = [
    { familyId: 'another-family' },
    { kind: 'key' },
    { recordId: 'profile-002' },
    { revision: context.revision + 1 },
    { keyVersion: context.keyVersion + 1 },
  ];
  for (const change of changes) {
    assert.throws(
      () => openRecord({ ...context, ...change, envelope }),
      hasCode(ERROR_CODES.CONTEXT_MISMATCH)
    );
  }
});

test('KDF parameters are bounded before scrypt is invoked', () => {
  const vault = makeVault();
  const { context, envelope } = makeRecord(vault);
  const poison = [
    { N: 2 ** 31 },
    { N: 1000 },
    { r: 999 },
    { p: 999 },
    { keylen: 64 },
    { N: 16384.5 },
    { maxmem: 2 ** 40 },
  ];
  for (const change of poison) {
    const tampered = { ...envelope, kdfParams: { ...envelope.kdfParams, ...change } };
    assert.throws(
      () => openRecord({ ...context, envelope: tampered }),
      hasCode(ERROR_CODES.INVALID_KDF_PARAMS)
    );
  }

  const poisonedWrap = structuredClone(vault.wrap);
  poisonedWrap.passphrase.kdfParams.N = 2 ** 31;
  assert.throws(
    () => unlockFamilyVault({ wrap: poisonedWrap, passphrase: 'correct horse battery staple' }),
    hasCode(ERROR_CODES.INVALID_KDF_PARAMS)
  );
});

test('unknown protocol versions are rejected for records and vault wrappers', () => {
  const vault = makeVault();
  const { context, envelope } = makeRecord(vault);
  assert.throws(
    () => openRecord({ ...context, envelope: { ...envelope, v: 2 } }),
    hasCode(ERROR_CODES.UNKNOWN_VERSION)
  );
  assert.throws(
    () =>
      unlockFamilyVault({
        wrap: { ...vault.wrap, v: 2 },
        passphrase: 'correct horse battery staple',
      }),
    hasCode(ERROR_CODES.UNKNOWN_VERSION)
  );
});

test('canonical JSON is stable across object insertion order', () => {
  const vault = makeVault();
  const first = makeRecord(vault, { plaintext: { b: 2, a: { d: 4, c: 3 } } });
  const second = makeRecord(vault, { plaintext: { a: { c: 3, d: 4 }, b: 2 } });
  assert.equal(
    canonicalJson({ b: 2, a: { d: 4, c: 3 } }),
    canonicalJson({ a: { c: 3, d: 4 }, b: 2 })
  );
  assert.deepEqual(openRecord({ ...first.context, envelope: first.envelope }), first.plaintext);
  assert.deepEqual(openRecord({ ...second.context, envelope: second.envelope }), second.plaintext);
});

test('canonical JSON rejects sparse arrays instead of silently changing them', () => {
  assert.throws(() => canonicalJson(new Array(1)), hasCode(ERROR_CODES.INVALID_PLAINTEXT));
});

test('Node publishes a deterministic cross-language known vector', () => {
  const vector = createKnownVector();
  assert.deepEqual(createKnownVector(), vector);
  assert.equal(
    vector.masterKeyHex,
    '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f'
  );
  assert.equal(vector.saltHex, '000102030405060708090a0b0c0d0e0f');
  assert.equal(vector.dekHex, '303132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f');
  assert.equal(vector.wrapIvHex, '101112131415161718191a1b');
  assert.equal(vector.ivHex, '202122232425262728292a2b');
  assert.equal(vector.canonicalPlaintext, '{"displayName":"Ada","role":"owner"}');
  assert.equal(
    vector.dekAad,
    'khy-family-vault-record:v1:dek:["family-vector-001","profile","profile-001",7,2]'
  );
  assert.equal(
    vector.dataAad,
    'khy-family-vault-record:v1:data:["family-vector-001","profile","profile-001",7,2]'
  );
  assert.deepEqual(vector.envelope, {
    v: 1,
    alg: 'AES-256-GCM',
    kdf: 'scrypt',
    kdfParams: { N: 16384, r: 8, p: 1, keylen: 32 },
    salt: 'AAECAwQFBgcICQoLDA0ODw==',
    familyId: 'family-vector-001',
    kind: 'profile',
    recordId: 'profile-001',
    revision: 7,
    keyVersion: 2,
    wrapIv: 'EBESExQVFhcYGRob',
    wrapTag: 'R4T+/DIrWLthYBH6XIBkmA==',
    wrappedDek: 'uBH+eEdVNSMQYHSuqLNL3lWuQWDOxYZysIhtV3/Y6mY=',
    iv: 'ICEiIyQlJicoKSor',
    tag: '0RkJPbOGMtxqREityx2YfA==',
    ct: 'j08bzr3hEqR2a4HToH37Gxj86Gvf76FjTXXiJR5XeB3NtUfu',
  });
});
