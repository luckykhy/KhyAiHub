'use strict';

function _recordMap(records) {
  if (Array.isArray(records)) {
    return new Map(records.map((record) => [`${record.kind}:${record.recordId}`, record]));
  }
  return new Map(Object.entries(records || {}));
}

function mergeVaultRemote({ local, remote, pendingRecords = [] } = {}) {
  if (!local || !remote || remote.v !== 1) throw new TypeError('invalid vault state');
  const localRecords = _recordMap(local.records);
  const remoteRecords = _recordMap(remote.records);
  const merged = new Map(remoteRecords);
  for (const [key, record] of localRecords) {
    const current = merged.get(key);
    if (!current || Number(record.revision || 0) >= Number(current.revision || 0)) {
      merged.set(key, record);
    }
  }
  for (const record of pendingRecords) {
    const key = `${record.kind}:${record.recordId}`;
    const current = merged.get(key);
    if (!current || Number(record.revision || 0) >= Number(current.revision || 0)) {
      merged.set(key, record);
    }
  }
  const records = Object.fromEntries(merged);
  const recordRevision = Math.max(0, ...[...merged.values()].map((record) => Number(record.changeRevision || record.revision || 0)));
  return {
    ...local,
    familyId: String(remote.familyId || local.familyId || ''),
    revision: Math.max(Number(local.revision || 0), Number(remote.revision || 0), recordRevision),
    wrap: remote.wrap || local.wrap,
    records,
    activeProfileId: local.activeProfileId || '',
    deviceId: local.deviceId,
  };
}

module.exports = { mergeVaultRemote };
