'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { mergeVaultRemote } = require('../src/services/familyVaultMerge');

const local = {
  v: 1,
  familyId: 'f1',
  revision: 3,
  wrap: { v: 1, familyId: 'f1' },
  deviceId: 'd1',
  activeProfileId: 'p1',
  records: {
    'profile:p1': { kind: 'profile', recordId: 'p1', revision: 2, changeRevision: 3, envelope: { ct: 'local' } },
  },
};

test('remote records merge without losing newer local pending records', () => {
  const merged = mergeVaultRemote({
    local,
    remote: {
      v: 1,
      familyId: 'f1',
      revision: 5,
      wrap: { v: 1, familyId: 'f1' },
      records: [
        { kind: 'profile', recordId: 'p1', revision: 1, changeRevision: 1, envelope: { ct: 'old' } },
        { kind: 'profile', recordId: 'p2', revision: 1, changeRevision: 5, envelope: { ct: 'remote' } },
      ],
    },
    pendingRecords: [
      { kind: 'profile', recordId: 'p1', revision: 4, changeRevision: 6, envelope: { ct: 'pending' } },
    ],
  });
  assert.equal(merged.records['profile:p1'].envelope.ct, 'pending');
  assert.equal(merged.records['profile:p2'].envelope.ct, 'remote');
  assert.equal(merged.revision, 6);
  assert.equal(merged.deviceId, 'd1');
  assert.equal(merged.activeProfileId, 'p1');
});

test('remote tombstone removes an older local record', () => {
  const merged = mergeVaultRemote({
    local,
    remote: {
      v: 1,
      familyId: 'f1',
      revision: 4,
      records: {
        'profile:p1': { kind: 'profile', recordId: 'p1', revision: 3, changeRevision: 4, deleted: true, envelope: null },
      },
    },
  });
  assert.equal(merged.records['profile:p1'].deleted, true);
});
