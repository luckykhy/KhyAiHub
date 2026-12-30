'use strict';

/**
 * Thin client for the ciphertext-only family vault sync API.
 *
 * The client never decrypts anything. It sends envelopes and opaque usage
 * metadata; plaintext keys remain inside the device vault runtime.
 */

const DEFAULT_TIMEOUT_MS = 15000;

function _joinUrl(baseUrl, pathname) {
  return `${String(baseUrl || '').replace(/\/+$/, '')}${pathname}`;
}

function _authHeaders(token) {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

function _unwrap(payload) {
  if (!payload || typeof payload !== 'object' || payload.data === undefined) return payload;
  if (payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)) {
    return {
      ...payload.data,
      ...(payload.acceptedEventIds === undefined ? {} : { acceptedEventIds: payload.acceptedEventIds }),
      ...(payload.duplicateEventIds === undefined ? {} : { duplicateEventIds: payload.duplicateEventIds }),
      ...(payload.rejected === undefined ? {} : { rejected: payload.rejected }),
    };
  }
  return payload.data;
}

async function _request(fetchImpl, url, options = {}) {
  const controller = new AbortController();
  const timeout = Math.max(1000, Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS);
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetchImpl(url, {
      ...options,
      headers: {
        ..._authHeaders(options.token),
        ...(options.deviceId ? { 'X-Khy-Device-Id': options.deviceId } : {}),
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers || {}),
      },
      signal: controller.signal,
    });
    const text = await response.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { raw: text };
      }
    }
    if (!response.ok) {
      const error = new Error(`family vault API ${response.status}: ${url}`);
      error.status = response.status;
      error.data = data;
      error.response = response;
      throw error;
    }
    return _unwrap(data);
  } finally {
    clearTimeout(timer);
  }
}

class FamilyVaultSyncClient {
  constructor(options = {}) {
    this.baseUrl = String(options.baseUrl || '').replace(/\/+$/, '');
    this.token = String(options.token || '');
    this.deviceId = String(options.deviceId || process.env.KHY_FAMILY_VAULT_DEVICE_ID || '');
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
    if (!this.baseUrl) throw new TypeError('family vault baseUrl is required');
    if (typeof this.fetchImpl !== 'function') throw new TypeError('fetch implementation is required');
  }

  createVault({ name, timezone, wrap, recoveryCodeVerifier } = {}) {
    return _request(this.fetchImpl, _joinUrl(this.baseUrl, '/api/family-vault/vaults'), {
      method: 'POST',
      token: this.token, deviceId: this.deviceId,
      timeoutMs: this.timeoutMs,
      body: JSON.stringify({ name, timezone, wrap, recoveryCodeVerifier }),
    });
  }

  updateVault(familyId, patch) {
    return _request(
      this.fetchImpl,
      _joinUrl(this.baseUrl, `/api/family-vault/vaults/${encodeURIComponent(familyId)}`),
      {
        method: 'PATCH',
        token: this.token, deviceId: this.deviceId,
        timeoutMs: this.timeoutMs,
        body: JSON.stringify(patch),
      }
    );
  }

  joinDevice(familyId, recoveryCode, deviceName = 'New device') {
    return _request(
      this.fetchImpl,
      _joinUrl(this.baseUrl, `/api/family-vault/vaults/${encodeURIComponent(familyId)}/devices/join`),
      {
        method: 'POST',
        token: this.token,
        timeoutMs: this.timeoutMs,
        body: JSON.stringify({ recoveryCode, deviceName }),
      }
    );
  }

  registerDevice(familyId, deviceId, name = 'Device') {
    return _request(
      this.fetchImpl,
      _joinUrl(this.baseUrl, `/api/family-vault/vaults/${encodeURIComponent(familyId)}/devices`),
      {
        method: 'POST',
        token: this.token, deviceId: this.deviceId,
        timeoutMs: this.timeoutMs,
        headers: { 'X-Khy-Device-Id': deviceId },
        body: JSON.stringify({ name }),
      }
    );
  }

  bootstrap(familyId, options = {}) {
    const query = options.sinceRevision === undefined ? '' : `?sinceRevision=${encodeURIComponent(options.sinceRevision)}`;
    return _request(this.fetchImpl, _joinUrl(this.baseUrl, `/api/family-vault/families/${encodeURIComponent(familyId)}/bootstrap${query}`), {
      method: 'GET',
      token: this.token, deviceId: this.deviceId,
      timeoutMs: this.timeoutMs,
    });
  }

  putRecord(familyId, kind, recordId, record, expectedRevision, options = {}) {
    return _request(
      this.fetchImpl,
      _joinUrl(
        this.baseUrl,
        `/api/family-vault/families/${encodeURIComponent(familyId)}/records/${encodeURIComponent(kind)}/${encodeURIComponent(recordId)}`
      ),
      {
        method: 'PUT',
        token: this.token, deviceId: this.deviceId,
        timeoutMs: this.timeoutMs,
        headers: { 'If-Match': `"${familyId}:${expectedRevision}"` },
        body: JSON.stringify(record),
      }
    );
  }

  changes(familyId, afterRevision, options = {}) {
    return _request(
      this.fetchImpl,
      _joinUrl(
        this.baseUrl,
        `/api/family-vault/families/${encodeURIComponent(familyId)}/changes?afterRevision=${encodeURIComponent(afterRevision)}`
      ),
      { method: 'GET', token: this.token, deviceId: this.deviceId, timeoutMs: this.timeoutMs }
    );
  }

  postUsageBatch(familyId, events, options = {}) {
    return _request(this.fetchImpl, _joinUrl(this.baseUrl, '/api/family-usage/events:batch'), {
      method: 'POST',
      token: this.token, deviceId: this.deviceId,
      timeoutMs: this.timeoutMs,
      body: JSON.stringify({ familyId, events }),
    });
  }

  deviceStatus(familyId, deviceId, options = {}) {
    return _request(
      this.fetchImpl,
      _joinUrl(
        this.baseUrl,
        `/api/family-vault/devices/${encodeURIComponent(deviceId)}/status?familyId=${encodeURIComponent(familyId)}`
      ),
      { method: 'GET', token: this.token, deviceId: this.deviceId, timeoutMs: this.timeoutMs }
    );
  }

  heartbeat(familyId, deviceId, status, options = {}) {
    return _request(
      this.fetchImpl,
      _joinUrl(
        this.baseUrl,
        `/api/family-vault/devices/${encodeURIComponent(deviceId)}/heartbeat?familyId=${encodeURIComponent(familyId)}`
      ),
      {
        method: 'POST',
        token: this.token, deviceId: this.deviceId,
        timeoutMs: this.timeoutMs,
        body: JSON.stringify({ familyId, locked: Boolean(status.locked), executorReady: Boolean(status.executorReady) }),
      }
    );
  }

  profileToday(familyId, profileId, options = {}) {
    return _request(
      this.fetchImpl,
      _joinUrl(
        this.baseUrl,
        `/api/family-usage/profiles/${encodeURIComponent(profileId)}/today?familyId=${encodeURIComponent(familyId)}`
      ),
      { method: 'GET', token: this.token, deviceId: this.deviceId, timeoutMs: this.timeoutMs }
    );
  }
}

module.exports = { FamilyVaultSyncClient };
