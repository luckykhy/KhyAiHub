'use strict';

const crypto = require('crypto');

const {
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
  validateKdfParams,
  decodeBase64,
  validateRecordContext,
  validateRecordEnvelope,
  validateVaultWrap,
} = require('./familyVaultProtocol');

const RECORD_AAD_PREFIX = 'khy-family-vault-record:v1:';
const PASSPHRASE_AAD_PREFIX = 'khy-family-vault-passphrase:v1:';
const RECOVERY_AAD_PREFIX = 'khy-family-vault-recovery:v1:';

function assertPassphrase(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 1024) {
    throw new FamilyVaultError(
      ERROR_CODES.INVALID_PASSPHRASE,
      'passphrase must be a non-empty string of at most 1024 characters'
    );
  }
  return value;
}

function assertRecoveryCode(value) {
  if (typeof value !== 'string' || value.length < 32 || value.length > 1024) {
    throw new FamilyVaultError(
      ERROR_CODES.INVALID_RECOVERY_CODE,
      'recoveryCode must be a high-entropy string of 32..1024 characters'
    );
  }
  return value;
}

function assertMasterKey(masterKey) {
  if (!Buffer.isBuffer(masterKey) && !(masterKey instanceof Uint8Array)) {
    throw new FamilyVaultError(ERROR_CODES.INVALID_MASTER_KEY, 'masterKey must be a byte buffer');
  }
  const key = Buffer.from(masterKey);
  if (key.length !== MASTER_KEY_BYTES) {
    throw new FamilyVaultError(
      ERROR_CODES.INVALID_MASTER_KEY,
      `masterKey must be ${MASTER_KEY_BYTES} bytes`
    );
  }
  return key;
}

function deriveKek(secret, salt, params = DEFAULT_KDF_PARAMS) {
  validateKdfParams(params);
  if (!Buffer.isBuffer(salt) || salt.length !== SALT_BYTES) {
    throw new FamilyVaultError(ERROR_CODES.INVALID_KDF_PARAMS, `salt must be ${SALT_BYTES} bytes`);
  }
  const normalizedSecret =
    Buffer.isBuffer(secret) || secret instanceof Uint8Array ? Buffer.from(secret) : secret;
  return crypto.scryptSync(normalizedSecret, salt, params.keylen, {
    N: params.N,
    r: params.r,
    p: params.p,
    maxmem: KDF_LIMITS.maxmem,
  });
}

function aesGcmEncrypt(key, iv, plaintext, aad) {
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { ciphertext, tag: cipher.getAuthTag() };
}

function aesGcmDecrypt(key, iv, tag, ciphertext, aad) {
  try {
    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new FamilyVaultError(ERROR_CODES.AUTH_FAILED, 'Vault authentication failed');
  }
}

function canonicalJson(value, path = 'plaintext', stack = new Set()) {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new FamilyVaultError(ERROR_CODES.INVALID_PLAINTEXT, `Non-finite number at ${path}`);
    }
    return JSON.stringify(value);
  }
  if (typeof value !== 'object') {
    throw new FamilyVaultError(ERROR_CODES.INVALID_PLAINTEXT, `Unsupported JSON value at ${path}`);
  }
  if (stack.has(value)) {
    throw new FamilyVaultError(ERROR_CODES.INVALID_PLAINTEXT, `Cyclic value at ${path}`);
  }
  stack.add(value);
  let result;
  if (Array.isArray(value)) {
    const items = [];
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, index)) {
        throw new FamilyVaultError(ERROR_CODES.INVALID_PLAINTEXT, `Sparse array at ${path}`);
      }
      items.push(canonicalJson(value[index], `${path}[${index}]`, stack));
    }
    result = `[${items.join(',')}]`;
  } else {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new FamilyVaultError(ERROR_CODES.INVALID_PLAINTEXT, `Non-plain object at ${path}`);
    }
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key], `${path}.${key}`, stack)}`);
    result = `{${entries.join(',')}}`;
  }
  stack.delete(value);
  return result;
}

function encodePlaintext(plaintext) {
  const encoded = Buffer.from(canonicalJson(plaintext), 'utf8');
  if (encoded.length < 1 || encoded.length > MAX_CIPHERTEXT_BYTES) {
    throw new FamilyVaultError(
      ERROR_CODES.INVALID_PLAINTEXT,
      `Plaintext must encode to 1..${MAX_CIPHERTEXT_BYTES} bytes`
    );
  }
  return encoded;
}

function recordAad(context, purpose) {
  const identity = JSON.stringify([
    context.familyId,
    context.kind,
    context.recordId,
    context.revision,
    context.keyVersion,
  ]);
  return `${RECORD_AAD_PREFIX}${purpose}:${identity}`;
}

function wrapAad(familyId, purpose) {
  return `${purpose === 'passphrase' ? PASSPHRASE_AAD_PREFIX : RECOVERY_AAD_PREFIX}${familyId}`;
}

function wrapMasterKey(masterKey, familyId, secret, purpose) {
  const salt = crypto.randomBytes(SALT_BYTES);
  const iv = crypto.randomBytes(IV_BYTES);
  const kek = deriveKek(secret, salt, DEFAULT_KDF_PARAMS);
  const encrypted = aesGcmEncrypt(kek, iv, masterKey, wrapAad(familyId, purpose));
  return {
    v: PROTOCOL_VERSION,
    alg: ALGORITHM,
    kdf: KDF,
    kdfParams: { ...DEFAULT_KDF_PARAMS },
    salt: salt.toString('base64'),
    familyId,
    iv: iv.toString('base64'),
    tag: encrypted.tag.toString('base64'),
    wrappedMasterKey: encrypted.ciphertext.toString('base64'),
  };
}

function unwrapMasterKey(envelope, secret, purpose) {
  const salt = decodeBase64(envelope.salt, `${purpose}.salt`, SALT_BYTES);
  const iv = decodeBase64(envelope.iv, `${purpose}.iv`, IV_BYTES);
  const tag = decodeBase64(envelope.tag, `${purpose}.tag`, TAG_BYTES);
  const wrappedMasterKey = decodeBase64(
    envelope.wrappedMasterKey,
    `${purpose}.wrappedMasterKey`,
    MASTER_KEY_BYTES
  );
  const kek = deriveKek(secret, salt, envelope.kdfParams);
  const masterKey = aesGcmDecrypt(
    kek,
    iv,
    tag,
    wrappedMasterKey,
    wrapAad(envelope.familyId, purpose)
  );
  if (masterKey.length !== MASTER_KEY_BYTES) {
    throw new FamilyVaultError(ERROR_CODES.AUTH_FAILED, 'Vault authentication failed');
  }
  return masterKey;
}

function createRecoveryCode() {
  return crypto.randomBytes(32).toString('base64url');
}

function createFamilyVault({ passphrase, recoveryCode } = {}) {
  assertPassphrase(passphrase);
  const familyId = crypto.randomUUID();
  const masterKey = crypto.randomBytes(MASTER_KEY_BYTES);
  const code = recoveryCode === undefined ? createRecoveryCode() : assertRecoveryCode(recoveryCode);
  const passphraseWrap = wrapMasterKey(masterKey, familyId, passphrase, 'passphrase');
  const recoveryWrap = wrapMasterKey(masterKey, familyId, code, 'recovery');
  const wrap = {
    v: PROTOCOL_VERSION,
    familyId,
    passphrase: passphraseWrap,
    recovery: recoveryWrap,
  };
  return {
    familyId,
    masterKey,
    wrap,
    recoveryCode: code,
    recovery: { code, wrap: recoveryWrap },
  };
}

function unlockFamilyVault({ wrap, passphrase } = {}) {
  validateVaultWrap(wrap);
  assertPassphrase(passphrase);
  const masterKey = unwrapMasterKey(wrap.passphrase, passphrase, 'passphrase');
  return { familyId: wrap.familyId, masterKey };
}

function rotatePassphrase({ wrap, masterKey, newPassphrase } = {}) {
  validateVaultWrap(wrap);
  const key = assertMasterKey(masterKey);
  assertPassphrase(newPassphrase);
  const passphrase = wrapMasterKey(key, wrap.familyId, newPassphrase, 'passphrase');
  const newWrap = { ...wrap, passphrase };
  return { familyId: wrap.familyId, newWrap };
}

function rotateRecovery({
  wrap,
  masterKey,
  currentRecoveryCode,
  newRecoveryCode,
  recoveryCode,
} = {}) {
  validateVaultWrap(wrap);
  const key = assertMasterKey(masterKey);
  const currentCode = currentRecoveryCode === undefined ? recoveryCode : currentRecoveryCode;
  assertRecoveryCode(currentCode);
  const recoveredKey = unwrapMasterKey(wrap.recovery, currentCode, 'recovery');
  if (!crypto.timingSafeEqual(recoveredKey, key)) {
    throw new FamilyVaultError(
      ERROR_CODES.AUTH_FAILED,
      'Recovery credential does not match masterKey'
    );
  }
  const code =
    newRecoveryCode === undefined ? createRecoveryCode() : assertRecoveryCode(newRecoveryCode);
  const recoveryWrap = wrapMasterKey(key, wrap.familyId, code, 'recovery');
  const newWrap = { ...wrap, recovery: recoveryWrap };
  return {
    familyId: wrap.familyId,
    newWrap,
    recovery: { code, wrap: recoveryWrap },
  };
}

function recoverFamilyVault({ wrap, recoveryCode } = {}) {
  validateVaultWrap(wrap);
  assertRecoveryCode(recoveryCode);
  const masterKey = unwrapMasterKey(wrap.recovery, recoveryCode, 'recovery');
  const rotated = rotateRecovery({ wrap, masterKey, currentRecoveryCode: recoveryCode });
  return {
    familyId: wrap.familyId,
    masterKey,
    newWrap: rotated.newWrap,
    newRecoveryCode: rotated.recovery.code,
    recovery: rotated.recovery,
  };
}

function sameRecordContext(envelope, context) {
  return (
    envelope.familyId === context.familyId &&
    envelope.kind === context.kind &&
    envelope.recordId === context.recordId &&
    envelope.revision === context.revision &&
    envelope.keyVersion === context.keyVersion
  );
}

function sealRecordWithMaterial({
  masterKey,
  familyId,
  kind,
  recordId,
  revision,
  keyVersion,
  plaintext,
  salt,
  dek,
  wrapIv,
  iv,
}) {
  const context = validateRecordContext({ familyId, kind, recordId, revision, keyVersion });
  const key = assertMasterKey(masterKey);
  const plaintextBytes = encodePlaintext(plaintext);
  if (!Buffer.isBuffer(salt) || salt.length !== SALT_BYTES) {
    throw new FamilyVaultError(ERROR_CODES.INVALID_KDF_PARAMS, `salt must be ${SALT_BYTES} bytes`);
  }
  if (!Buffer.isBuffer(dek) || dek.length !== DEK_BYTES) {
    throw new FamilyVaultError(ERROR_CODES.INVALID_MASTER_KEY, `dek must be ${DEK_BYTES} bytes`);
  }
  if (
    !Buffer.isBuffer(wrapIv) ||
    wrapIv.length !== IV_BYTES ||
    !Buffer.isBuffer(iv) ||
    iv.length !== IV_BYTES
  ) {
    throw new FamilyVaultError(
      ERROR_CODES.INVALID_ENVELOPE,
      `iv and wrapIv must be ${IV_BYTES} bytes`
    );
  }
  const recordKek = deriveKek(key, salt, DEFAULT_KDF_PARAMS);
  const wrappedDek = aesGcmEncrypt(recordKek, wrapIv, dek, recordAad(context, 'dek'));
  const encrypted = aesGcmEncrypt(dek, iv, plaintextBytes, recordAad(context, 'data'));
  return {
    v: PROTOCOL_VERSION,
    alg: ALGORITHM,
    kdf: KDF,
    kdfParams: { ...DEFAULT_KDF_PARAMS },
    salt: salt.toString('base64'),
    familyId,
    kind,
    recordId,
    revision,
    keyVersion,
    wrapIv: wrapIv.toString('base64'),
    wrapTag: wrappedDek.tag.toString('base64'),
    wrappedDek: wrappedDek.ciphertext.toString('base64'),
    iv: iv.toString('base64'),
    tag: encrypted.tag.toString('base64'),
    ct: encrypted.ciphertext.toString('base64'),
  };
}

function sealRecord({ masterKey, familyId, kind, recordId, revision, keyVersion, plaintext }) {
  return sealRecordWithMaterial({
    masterKey,
    familyId,
    kind,
    recordId,
    revision,
    keyVersion,
    plaintext,
    salt: crypto.randomBytes(SALT_BYTES),
    dek: crypto.randomBytes(DEK_BYTES),
    wrapIv: crypto.randomBytes(IV_BYTES),
    iv: crypto.randomBytes(IV_BYTES),
  });
}

function openRecord({ masterKey, familyId, kind, recordId, revision, keyVersion, envelope }) {
  const context = validateRecordContext({ familyId, kind, recordId, revision, keyVersion });
  const key = assertMasterKey(masterKey);
  validateRecordEnvelope(envelope);
  if (!sameRecordContext(envelope, context)) {
    throw new FamilyVaultError(
      ERROR_CODES.CONTEXT_MISMATCH,
      'Envelope context does not match the requested record'
    );
  }
  const salt = decodeBase64(envelope.salt, 'envelope.salt', SALT_BYTES);
  const wrapIv = decodeBase64(envelope.wrapIv, 'envelope.wrapIv', IV_BYTES);
  const wrapTag = decodeBase64(envelope.wrapTag, 'envelope.wrapTag', TAG_BYTES);
  const wrappedDek = decodeBase64(envelope.wrappedDek, 'envelope.wrappedDek', DEK_BYTES);
  const recordKek = deriveKek(key, salt, envelope.kdfParams);
  const dek = aesGcmDecrypt(recordKek, wrapIv, wrapTag, wrappedDek, recordAad(context, 'dek'));
  if (dek.length !== DEK_BYTES) {
    throw new FamilyVaultError(ERROR_CODES.AUTH_FAILED, 'Vault authentication failed');
  }
  const iv = decodeBase64(envelope.iv, 'envelope.iv', IV_BYTES);
  const tag = decodeBase64(envelope.tag, 'envelope.tag', TAG_BYTES);
  const ciphertext = decodeBase64(envelope.ct, 'envelope.ct', undefined, {
    maxBytes: MAX_CIPHERTEXT_BYTES,
  });
  const plaintextBytes = aesGcmDecrypt(dek, iv, tag, ciphertext, recordAad(context, 'data'));
  try {
    return JSON.parse(plaintextBytes.toString('utf8'));
  } catch {
    throw new FamilyVaultError(ERROR_CODES.INVALID_PLAINTEXT, 'Decrypted record is not valid JSON');
  }
}

function createKnownVector() {
  const masterKey = Buffer.from(Array.from({ length: 32 }, (_, index) => index));
  const salt = Buffer.from(Array.from({ length: 16 }, (_, index) => index));
  const dek = Buffer.from(Array.from({ length: 32 }, (_, index) => index + 48));
  const wrapIv = Buffer.from(Array.from({ length: 12 }, (_, index) => index + 16));
  const iv = Buffer.from(Array.from({ length: 12 }, (_, index) => index + 32));
  const context = {
    familyId: 'family-vector-001',
    kind: 'profile',
    recordId: 'profile-001',
    revision: 7,
    keyVersion: 2,
  };
  const plaintext = { displayName: 'Ada', role: 'owner' };
  const envelope = sealRecordWithMaterial({
    masterKey,
    ...context,
    plaintext,
    salt,
    dek,
    wrapIv,
    iv,
  });
  return {
    note: 'Deterministic Node vector for Dart interoperability; base64 fields are standard padded base64.',
    masterKeyHex: masterKey.toString('hex'),
    saltHex: salt.toString('hex'),
    dekHex: dek.toString('hex'),
    wrapIvHex: wrapIv.toString('hex'),
    ivHex: iv.toString('hex'),
    canonicalPlaintext: canonicalJson(plaintext),
    dekAad: recordAad(context, 'dek'),
    dataAad: recordAad(context, 'data'),
    envelope,
  };
}

module.exports = {
  createFamilyVault,
  unlockFamilyVault,
  recoverFamilyVault,
  rotatePassphrase,
  rotateRecovery,
  createRecoveryCode,
  sealRecord,
  openRecord,
  createKnownVector,
  deriveKek,
  canonicalJson,
};
