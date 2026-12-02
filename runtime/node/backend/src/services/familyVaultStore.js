'use strict';

/**
 * Local ciphertext-only cache for the family vault.
 *
 * Plaintext profiles and provider keys never enter this store. The active
 * profile is a device-local preference and is deliberately not part of the
 * synchronized vault payload.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const atomicWriteJson = require('../utils/atomicWriteJson');
const { getDataDir } = require('../utils/dataHome');

const EMPTY_STATE = Object.freeze({
  v: 1,
  familyId: '',
  revision: 0,
  wrap: null,
  recoveryCodeVerifier: '',
  records: {},
  activeProfileId: '',
  deviceId: '',
});

function _defaultFile() {
  return path.join(getDataDir('credentials', 'family-vault'), 'vault.json');
}

function _normalizeRecord(record) {
  if (!record || typeof record !== 'object') return null;
  const kind = String(record.kind || '');
  const recordId = String(record.recordId || '');
  if (!kind || !recordId) return null;
  if (record.secret || record.apiKey || record.plaintext) {
    throw new TypeError('family vault records must be ciphertext-only');
  }
  return {
    kind,
    recordId,
    revision: Number(record.revision) || 0,
    changeRevision: Number(record.changeRevision) || Number(record.revision) || 0,
    keyVersion: Number(record.keyVersion) || 1,
    deleted: Boolean(record.deleted),
    envelope: record.envelope || null,
    updatedAt: Number(record.updatedAt) || Date.now(),
  };
}

class FamilyVaultStore {
  constructor(options = {}) {
    this.filePath = options.filePath || _defaultFile();
    this.state = this._read();
    if (!this.state.deviceId) {
      this.state.deviceId = crypto.randomUUID();
      this._write();
    }
  }

  _read() {
    let raw;
    try {
      raw = fs.readFileSync(this.filePath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return { ...EMPTY_STATE, records: {} };
      throw err;
    }
    try {
      const parsed = JSON.parse(raw);
      if (
        !parsed || parsed.v !== 1
        || typeof parsed.records !== 'object' || parsed.records === null || Array.isArray(parsed.records)
      ) {
        throw new TypeError('unsupported or malformed family vault cache schema');
      }
      return { ...EMPTY_STATE, ...parsed, records: { ...parsed.records } };
    } catch (err) {
      // Never replace the only surviving copy with EMPTY_STATE. Keep a byte-for-byte
      // backup beside it, including when a backup from an earlier failure exists.
      const backupPath = `${this.filePath}.corrupt-${Date.now()}-${process.pid}`;
      let backupCreated = false;
      try {
        fs.copyFileSync(this.filePath, backupPath, fs.constants.COPYFILE_EXCL);
        backupCreated = true;
      } catch {
        // The original may be unreadable or another backup may already exist.
      }
      const error = new TypeError(
        `Family vault cache is unreadable or unsupported: ${this.filePath}. `
        + `Original file was left untouched; ${backupCreated ? `backup: ${backupPath}; ` : ''}`
        + `restore a known-good backup or recover from the synchronized vault before retrying`
        + `${err && err.code ? ` (${err.code})` : ''}.`
      );
      error.code = 'FAMILY_VAULT_CACHE_UNREADABLE';
      error.cause = err;
      throw error;
    }
  }

  _write() {
    if (!atomicWriteJson(this.filePath, this.state, { mode: 0o600 })) {
      throw new Error(`failed to persist family vault cache: ${this.filePath}`);
    }
  }

  all() {
    return JSON.parse(JSON.stringify(this.state));
  }

  getWrap() {
    return this.state.wrap ? JSON.parse(JSON.stringify(this.state.wrap)) : null;
  }

  setWrap(wrap) {
    if (!wrap || typeof wrap !== 'object') throw new TypeError('vault wrap is required');
    if (wrap.secret || wrap.apiKey || wrap.plaintext) {
      throw new TypeError('vault wrap must be ciphertext-only');
    }
    this.state.wrap = JSON.parse(JSON.stringify(wrap));
    this.state.familyId = String(wrap.familyId || this.state.familyId || '');
    this._write();
  }

  setRecoveryCodeVerifier(verifier) {
    this.state.recoveryCodeVerifier = String(verifier || '');
    this._write();
  }

  getRecoveryCodeVerifier() {
    return String(this.state.recoveryCodeVerifier || '');
  }

  setRevision(revision) {
    this.state.revision = Math.max(0, Number(revision) || 0);
    this._write();
  }

  listRecords(kind) {
    const wanted = kind ? String(kind) : '';
    return Object.values(this.state.records)
      .filter((record) => !wanted || record.kind === wanted)
      .map((record) => JSON.parse(JSON.stringify(record)));
  }

  getRecord(kind, recordId) {
    const record = this.state.records[`${kind}:${recordId}`];
    return record ? JSON.parse(JSON.stringify(record)) : null;
  }

  putRecord(record) {
    const normalized = _normalizeRecord(record);
    if (!normalized) throw new TypeError('record requires kind and recordId');
    const key = `${normalized.kind}:${normalized.recordId}`;
    const previous = this.state.records[key];
    if (previous && previous.revision > normalized.revision) return false;
    this.state.records[key] = normalized;
    this.state.revision = Math.max(this.state.revision, normalized.changeRevision);
    this._write();
    return true;
  }

  setActiveProfileId(profileId) {
    this.state.activeProfileId = String(profileId || '').trim();
    this._write();
  }

  getActiveProfileId() {
    return String(this.state.activeProfileId || '');
  }

  getDeviceId() {
    return String(this.state.deviceId || '');
  }

  replaceFromRemote(remote) {
    if (!remote || remote.v !== 1 || typeof remote.records !== 'object') return false;
    const nextRecords = {};
    for (const [key, record] of Object.entries(remote.records)) {
      const normalized = _normalizeRecord(record);
      if (normalized) nextRecords[`${normalized.kind}:${normalized.recordId}`] = normalized;
    }
    this.state.records = nextRecords;
    this.state.revision = Math.max(0, Number(remote.revision) || 0);
    this.state.wrap = remote.wrap ? JSON.parse(JSON.stringify(remote.wrap)) : null;
    this.state.familyId = String(remote.familyId || this.state.familyId || '');
    this._write();
    return true;
  }
}

module.exports = { FamilyVaultStore };
