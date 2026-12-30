'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { FamilyVaultRuntime } = require('../src/services/familyVaultRuntime');
const { FamilyVaultStore } = require('../src/services/familyVaultStore');

const fakeCrypto = {
  createFamilyVault: ({ recoveryCode }) => ({
    familyId: 'family-1',
    masterKey: Buffer.alloc(32, 7),
    recoveryCode: recoveryCode || 'RECOVERY-1',
    wrap: { v: 1, familyId: 'family-1', passphrase: { ct: 'wrap' }, recovery: { ct: 'recovery' } },
  }),
  unlockFamilyVault: () => ({ familyId: 'family-1', masterKey: Buffer.alloc(32, 7) }),
  recoverFamilyVault: () => ({
    familyId: 'family-1',
    masterKey: Buffer.alloc(32, 7),
    newWrap: { v: 1, familyId: 'family-1', passphrase: { ct: 'wrap2' }, recovery: { ct: 'recovery2' } },
    newRecoveryCode: 'RECOVERY-2',
  }),
  sealRecord: ({ plaintext }) => ({ ct: Buffer.from(JSON.stringify(plaintext)).toString('base64') }),
  openRecord: ({ envelope }) => JSON.parse(Buffer.from(envelope.ct, 'base64').toString('utf8')),
};

function withRuntime(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-family-runtime-'));
  const store = new FamilyVaultStore({ filePath: path.join(dir, 'vault.json') });
  const events = [];
  const runtime = new FamilyVaultRuntime({
    store,
    crypto: fakeCrypto,
    outbox: { enqueue: (event) => events.push(event) },
  });
  try {
    return run(runtime, store, events, dir);
  } finally {
    runtime.lock();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('create, save, resolve and lock keep plaintext out of the store', () => {
  withRuntime((runtime, store) => {
    runtime.create({ passphrase: 'correct horse' });
    runtime.saveProfile({
      profileId: 'dad',
      displayName: 'Dad',
      provider: 'opencode',
      defaultModel: 'model-a',
      keyBindings: [{ bindingId: 'b1', keyId: 'key-dad', priority: 1, enabled: true }],
      budget: { daily: { tokens: 1000, requests: 10 } },
    });
    runtime.saveKey({ keyId: 'key-dad', provider: 'opencode', secret: 'secret-dad' });
    runtime.setActiveProfile('dad');
    const resolved = runtime.resolveCredentials();
    assert.equal(resolved.key.secret, 'secret-dad');
    assert.equal(runtime.listProfiles()[0].displayName, 'Dad');
    assert.equal(fs.readFileSync(store.filePath, 'utf8').includes('secret-dad'), false);
    runtime.lock();
    assert.equal(runtime.locked, true);
    assert.throws(() => runtime.listProfiles(), /locked/);
  });
});

test('unlock reloads ciphertext records and recovery rotates the wrap', () => {
  withRuntime((runtime, store) => {
    runtime.create({ passphrase: 'passphrase' });
    runtime.saveProfile({ profileId: 'mom', displayName: 'Mom', keyBindings: [] });
    runtime.lock();
    runtime.unlock({ passphrase: 'passphrase' });
    assert.equal(runtime.getProfile('mom').displayName, 'Mom');
    const recovered = runtime.recover({ recoveryCode: 'RECOVERY-1' });
    assert.equal(recovered.recoveryCode, 'RECOVERY-2');
    assert.equal(store.getWrap().passphrase.ct, 'wrap2');
  });
});

test('usage events are queued with their profile identity', async () => {
  await withRuntime((runtime, _store, events) => {
    runtime.create({ passphrase: 'passphrase' });
    runtime.recordUsage({
      eventId: 'e1',
      familyId: 'family-1',
      profileId: 'dad',
      deviceId: 'device-1',
      requestId: 'request-1',
      occurredAt: Date.now(),
      inputTokens: 1,
      outputTokens: 1,
      totalTokens: 2,
      costMicroUsd: 0,
      requestCount: 1,
    });
    assert.equal(events.length, 1);
    assert.equal(events[0].profileId, 'dad');
  });
});
