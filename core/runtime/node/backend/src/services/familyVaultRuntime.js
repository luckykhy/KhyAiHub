'use strict';

/**
 * Device-local family vault runtime.
 *
 * The synchronized store contains ciphertext only. This runtime is the only
 * place where the master key and decrypted profile/key material may exist in
 * memory, and it never writes those values back to disk.
 */

const crypto = require('crypto');
const { FamilyVaultStore } = require('./familyVaultStore');
const { FamilyUsageOutbox } = require('./familyUsageOutbox');
const { validateProfilePlaintext, validateKeyPlaintext, validateUsageEvent } = require('./familyVaultProtocol');
const { assessProfileBudget } = require('./familyBudgetAssessment');
const { mergeVaultRemote } = require('./familyVaultMerge');

function _crypto() {
  return require('./familyVaultCrypto');
}

function _publicProfile(profile) {
  return {
    profileId: profile.profileId,
    displayName: profile.displayName || profile.name || profile.profileId,
    provider: profile.provider || '',
    endpoint: profile.endpoint || '',
    defaultModel: profile.defaultModel || '',
    timezone: profile.timezone || 'UTC',
    budget: profile.budget || null,
    keyBindings: Array.isArray(profile.keyBindings)
      ? profile.keyBindings.map((binding) => ({
          bindingId: binding.bindingId,
          keyId: binding.keyId,
          provider: binding.provider || profile.provider || '',
          priority: Number(binding.priority) || 0,
          enabled: binding.enabled !== false,
        }))
      : [],
  };
}

class FamilyVaultRuntime {
  constructor(options = {}) {
    this.store = options.store || new FamilyVaultStore(options.storeOptions);
    this.crypto = options.crypto || _crypto();
    this.outbox =
      options.outbox ||
      new FamilyUsageOutbox({ filePath: options.outboxFile, db: options.outboxDb });
    this.syncClient = options.syncClient || null;
    this.masterKey = null;
    this.recoveryCode = '';
    this.wrap = this.store.getWrap();
    this.profiles = new Map();
    this.keys = new Map();
    this.pendingRecords = new Map();
  }

  get locked() {
    return !this.masterKey;
  }

  get familyId() {
    return this.wrap && this.wrap.familyId ? this.wrap.familyId : this.store.all().familyId;
  }

  status() {
    return {
      locked: this.locked,
      familyId: this.familyId || '',
      revision: this.store.all().revision,
      activeProfileId: this.store.getActiveProfileId(),
      profileCount: this.profiles.size,
      deviceId: this.store.getDeviceId(),
      pendingRecords: this.pendingRecords.size,
      syncConfigured: Boolean(this.syncClient),
    };
  }

  create({ passphrase, recoveryCode } = {}) {
    if (this.wrap) throw new Error('family vault already exists on this device');
    const created = this.crypto.createFamilyVault({ passphrase, recoveryCode });
    this.wrap = created.wrap;
    this.masterKey = created.masterKey;
    this.recoveryCode = created.recoveryCode;
    this.store.setRecoveryCodeVerifier(crypto.createHash('sha256').update(created.recoveryCode).digest('hex'));
    this.store.setWrap(this.wrap);
    this.store.setRevision(1);
    this._startHeartbeat();
    return {
      familyId: created.familyId,
      recoveryCode: created.recoveryCode,
      status: this.status(),
    };
  }

  unlock({ passphrase } = {}) {
    if (!this.wrap) throw new Error('family vault is not configured on this device');
    const unlocked = this.crypto.unlockFamilyVault({ wrap: this.wrap, passphrase });
    this._activate(unlocked);
    return this.status();
  }

  recover({ recoveryCode } = {}) {
    if (!this.wrap) throw new Error('family vault is not configured on this device');
    const recovered = this.crypto.recoverFamilyVault({ wrap: this.wrap, recoveryCode });
    this.wrap = recovered.newWrap || recovered.wrap;
    this.recoveryCode = recovered.newRecoveryCode || recovered.recoveryCode || '';
    if (this.recoveryCode) {
      this.store.setRecoveryCodeVerifier(crypto.createHash('sha256').update(this.recoveryCode).digest('hex'));
    }
    this.store.setWrap(this.wrap);
    this._activate(recovered);
    return {
      familyId: recovered.familyId,
      recoveryCode: recovered.newRecoveryCode || recovered.recoveryCode || '',
      status: this.status(),
    };
  }

  _activate(unlocked) {
    this.masterKey = unlocked.masterKey;
    this.profiles.clear();
    this.keys.clear();
    for (const record of this.store.listRecords()) {
      if (record.deleted || !record.envelope) continue;
      const plaintext = this.crypto.openRecord({
        masterKey: this.masterKey,
        familyId: this.familyId,
        kind: record.kind,
        recordId: record.recordId,
        revision: record.revision,
        keyVersion: record.keyVersion,
        envelope: record.envelope,
      });
      if (record.kind === 'profile') this.profiles.set(record.recordId, plaintext);
      if (record.kind === 'key') this.keys.set(record.recordId, plaintext);
    }
    this._startHeartbeat();
  }

  _startHeartbeat() {
    if (!this.syncClient || this._heartbeatTimer) return;
    this.heartbeat().catch(() => {});
    this._heartbeatTimer = setInterval(() => this.heartbeat().catch(() => {}), 30000);
    if (this._heartbeatTimer.unref) this._heartbeatTimer.unref();
  }

  _stopHeartbeat() {
    if (!this._heartbeatTimer) return;
    clearInterval(this._heartbeatTimer);
    this._heartbeatTimer = null;
  }

  lock() {
    if (this.syncClient) {
      this.syncClient.heartbeat(this.familyId, this.store.getDeviceId(), {
        locked: true,
        executorReady: false,
      }).catch(() => {});
    }
    this._stopHeartbeat();
    if (this.masterKey && typeof this.masterKey.fill === 'function') this.masterKey.fill(0);
    this.masterKey = null;
    this.recoveryCode = '';
    this.profiles.clear();
    this.keys.clear();
    return this.status();
  }

  listProfiles() {
    this._assertUnlocked();
    return [...this.profiles.values()].map(_publicProfile);
  }

  getProfile(profileId) {
    this._assertUnlocked();
    const profile = this.profiles.get(String(profileId || ''));
    return profile ? _publicProfile(profile) : null;
  }

  saveProfile(profile) {
    this._assertUnlocked();
    const profileId = String(profile && profile.profileId ? profile.profileId : '').trim();
    if (!profileId) throw new TypeError('profileId is required');
    const plaintext = validateProfilePlaintext({ ...profile, profileId, schemaVersion: 1 });
    const record = this._seal('profile', profileId, plaintext);
    this.profiles.set(profileId, plaintext);
    return _publicProfile(plaintext);
  }

  saveKey(key) {
    this._assertUnlocked();
    const keyId = String(key && key.keyId ? key.keyId : '').trim();
    if (!keyId) throw new TypeError('keyId is required');
    if (!key.secret) throw new TypeError('key secret is required');
    const plaintext = validateKeyPlaintext({ ...key, schemaVersion: 1 });
    const record = this._seal('key', keyId, plaintext);
    this.keys.set(keyId, plaintext);
    return { keyId, provider: key.provider || '', label: key.label || '', endpoint: key.endpoint || '' };
  }

  deleteRecord(kind, recordId) {
    this._assertUnlocked();
    const normalizedKind = String(kind || '');
    const id = String(recordId || '');
    if (!normalizedKind || !id) throw new TypeError('kind and recordId are required');
    this._seal(normalizedKind, id, null, true);
    this.profiles.delete(id);
    this.keys.delete(id);
    return { kind: normalizedKind, recordId: id, deleted: true };
  }

  _seal(kind, recordId, plaintext, deleted = false) {
    const previous = this.store.getRecord(kind, recordId);
    const revision = previous ? Number(previous.revision || 0) + 1 : 1;
    const changeRevision = this.store.all().revision + 1;
    const envelope = plaintext
      ? this.crypto.sealRecord({
          masterKey: this.masterKey,
          familyId: this.familyId,
          kind,
          recordId,
          revision,
          keyVersion: 1,
          plaintext,
        })
      : null;
    const record = {
      kind,
      recordId,
      revision,
      changeRevision,
      keyVersion: 1,
      deleted,
      envelope,
      updatedAt: Date.now(),
    };
    this.store.putRecord(record);
    this.store.setRevision(changeRevision);
    this.pendingRecords.set(`${kind}:${recordId}`, record);
    return record;
  }

  setActiveProfile(profileId) {
    const id = String(profileId || '').trim();
    if (id && !this.profiles.has(id)) throw new Error(`unknown family profile: ${id}`);
    this.store.setActiveProfileId(id);
    return this.status();
  }

  resolveCredentials(profileId) {
    this._assertUnlocked();
    const id = String(profileId || this.store.getActiveProfileId() || '');
    const profile = this.profiles.get(id);
    if (!profile) throw new Error(`unknown family profile: ${id}`);
    const bindings = (profile.keyBindings || [])
      .filter((binding) => binding.enabled !== false)
      .sort((left, right) => Number(right.priority || 0) - Number(left.priority || 0));
    for (const binding of bindings) {
      const key = this.keys.get(binding.keyId);
      if (!key || !key.secret) continue;
      return { profile, key, binding };
    }
    throw new Error(`family profile has no usable key: ${id}`);
  }

  async registerCloud({ name, timezone } = {}) {
    if (!this.syncClient) throw new Error('family vault sync client is not configured');
    if (!this.wrap) throw new Error('family vault is not configured on this device');
    const result = await this.syncClient.createVault({
      name: name || 'Family Vault',
      timezone: timezone || 'Asia/Shanghai',
      wrap: this.wrap,
      recoveryCodeVerifier: this.store.getRecoveryCodeVerifier(),
    });
    await this.heartbeat();
    return result;
  }

  async persistWrap() {
    if (!this.syncClient) return { persisted: false };
    if (!this.wrap) throw new Error('family vault is not configured on this device');
    await this.syncClient.updateVault(this.familyId, {
      wrap: this.wrap,
      recoveryCodeVerifier: this.store.getRecoveryCodeVerifier(),
    });
    return { persisted: true };
  }

  async joinCloud({ familyId, recoveryCode, passphrase, deviceName } = {}) {
    if (!this.syncClient) throw new Error('family vault sync client is not configured');
    if (!familyId || !recoveryCode) throw new Error('familyId and recoveryCode are required');
    await this.syncClient.joinDevice(familyId, recoveryCode, deviceName || 'New device');
    const bootstrap = await this.syncClient.bootstrap(familyId, { sinceRevision: 0 });
    if (!bootstrap.wrap) throw new Error('family vault wrap is unavailable');
    const recovered = this.crypto.recoverFamilyVault({ wrap: bootstrap.wrap, recoveryCode });
    this.masterKey = recovered.masterKey;
    this.recoveryCode = recovered.newRecoveryCode || recoveryCode;
    this.wrap = recovered.newWrap || bootstrap.wrap;
    if (passphrase) {
      const rotated = this.crypto.rotatePassphrase({
        wrap: this.wrap,
        masterKey: this.masterKey,
        newPassphrase: passphrase,
      });
      this.wrap = rotated.newWrap;
    }
    this.store.replaceFromRemote({
      v: 1,
      familyId,
      revision: Number(bootstrap.revision) || 0,
      wrap: this.wrap,
      records: bootstrap.records || [],
    });
    this.store.setRecoveryCodeVerifier(crypto.createHash('sha256').update(this.recoveryCode).digest('hex'));
    await this.syncClient.updateVault(familyId, {
      wrap: this.wrap,
      recoveryCodeVerifier: this.store.getRecoveryCodeVerifier(),
    });
    this._activate({ masterKey: this.masterKey });
    return { familyId, recoveryCode: this.recoveryCode, status: this.status() };
  }

  async assessBudget(profileId) {
    const id = String(profileId || this.store.getActiveProfileId() || '');
    const profile = this.getProfile(id);
    if (!profile) throw new Error(`unknown family profile: ${id}`);
    const remoteUsage = this.syncClient
      ? await this.syncClient.profileToday(this.familyId, id).catch(() => null)
      : null;
    const pendingEvents = this.outbox.pending({ limit: 10000 }).map((item) => item.event);
    return assessProfileBudget({ profile, remoteUsage, pendingEvents });
  }

  async heartbeat() {
    if (!this.syncClient) throw new Error('family vault sync client is not configured');
    return this.syncClient.heartbeat(this.familyId, this.store.getDeviceId(), {
      locked: this.locked,
      executorReady: !this.locked,
    });
  }

  async sync() {
    if (!this.syncClient) throw new Error('family vault sync client is not configured');
    const bootstrap = await this.syncClient.bootstrap(this.familyId, {
      sinceRevision: this.store.all().revision,
    });
    const remoteRecords = Array.isArray(bootstrap.records)
      ? bootstrap.records
      : Object.values(bootstrap.records || {});
    const remote = {
      v: 1,
      familyId: String((bootstrap.vault && bootstrap.vault.id) || this.familyId),
      revision: Number(bootstrap.revision) || 0,
      wrap: bootstrap.wrap || null,
      records: remoteRecords,
    };
    const pending = [...this.pendingRecords.values()];
    const merged = mergeVaultRemote({ local: this.store.all(), remote, pendingRecords: pending });
    this.store.replaceFromRemote(merged);
    this.wrap = this.store.getWrap();
    if (!this.locked) this._activate({ masterKey: this.masterKey });

    for (const record of pending) {
      const remoteRecord = remoteRecords.find(
        (item) => item.kind === record.kind && item.recordId === record.recordId
      );
      if (remoteRecord && Number(remoteRecord.revision) === Number(record.revision)) {
        const same = JSON.stringify(remoteRecord.envelope) === JSON.stringify(record.envelope);
        if (!same) throw new Error(`family vault revision conflict: ${record.kind}:${record.recordId}`);
        this.pendingRecords.delete(`${record.kind}:${record.recordId}`);
        continue;
      }
      const expectedRevision = remoteRecord ? Number(remoteRecord.revision) || 0 : 0;
      const saved = await this.syncClient.putRecord(
        this.familyId,
        record.kind,
        record.recordId,
        record,
        expectedRevision
      );
      if (saved && saved.envelope) {
        this.store.putRecord(saved);
        this.pendingRecords.delete(`${record.kind}:${record.recordId}`);
      }
      if (saved && saved.changeRevision) this.store.setRevision(saved.changeRevision);
    }
    if (this.outbox.pending({ limit: 1 }).length > 0) await this.flushUsage();
    return this.status();
  }

  recordUsage(event) {
    const result = this.outbox.enqueue(validateUsageEvent(event));
    return result;
  }

  async flushUsage() {
    return this.outbox.flush((events) => this.syncClient.postUsageBatch(this.familyId, events));
  }

  _assertUnlocked() {
    if (this.locked) throw new Error('family vault is locked');
  }
}

let _defaultRuntime = null;

function getDefaultRuntime(options = {}) {
  if (!_defaultRuntime) {
    let syncClient = options.syncClient;
    if (!syncClient && process.env.KHY_FAMILY_VAULT_SYNC_URL) {
      const { FamilyVaultSyncClient } = require('./familyVaultSyncClient');
      syncClient = new FamilyVaultSyncClient({
        baseUrl: process.env.KHY_FAMILY_VAULT_SYNC_URL,
        token: process.env.KHY_FAMILY_VAULT_TOKEN || '',
      });
    }
    _defaultRuntime = new FamilyVaultRuntime({ ...options, syncClient });
    if (syncClient && !syncClient.deviceId) {
      syncClient.deviceId = _defaultRuntime.store.getDeviceId();
    }
  }
  return _defaultRuntime;
}

module.exports = { FamilyVaultRuntime, getDefaultRuntime };
