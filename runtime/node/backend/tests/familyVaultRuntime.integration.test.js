'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { FamilyVaultRuntime } = require('../src/services/familyVaultRuntime');
const { FamilyVaultStore } = require('../src/services/familyVaultStore');

test('sync pushes pending ciphertext with per-record revisions and never sends plaintext', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-family-sync-'));
  const store = new FamilyVaultStore({ filePath: path.join(dir, 'vault.json') });
  const sent = [];
  let changeRevision = 0;
  const syncClient = {
    bootstrap: async () => ({
      vault: { id: 'family-1' },
      revision: 0,
      wrap: store.getWrap(),
      records: [],
    }),
    putRecord: async (familyId, kind, recordId, record, expectedRevision) => {
      sent.push({ familyId, kind, recordId, record, expectedRevision });
      changeRevision += 1;
      return { ...record, changeRevision };
    },
    createVault: async () => ({ vault: { id: 'family-1' } }),
    heartbeat: async () => ({ online: true }),
  };
  const runtime = new FamilyVaultRuntime({
    store,
    syncClient,
    outbox: { enqueue: () => ({ inserted: true }), pending: () => [] },
  });
  try {
    runtime.create({ passphrase: 'family passphrase' });
    // The fake cloud uses the locally generated family id.
    syncClient.bootstrap = async () => ({
      vault: { id: runtime.familyId },
      revision: 0,
      wrap: store.getWrap(),
      records: [],
    });
    runtime.saveProfile({ profileId: 'owner', displayName: 'Owner', keyBindings: [] });
    await runtime.sync();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].expectedRevision, 0);
    assert.equal(sent[0].record.revision, 1);
    assert.equal(JSON.stringify(sent[0]).includes('Owner'), false);
    assert.equal(runtime.status().pendingRecords, 0);
  } finally {
    runtime.lock();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a new device joins with the recovery code and rotates to its own passphrase', async () => {
  const sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-family-source-'));
  const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-family-target-'));
  const source = new FamilyVaultRuntime({
    store: new FamilyVaultStore({ filePath: path.join(sourceDir, 'vault.json') }),
    outbox: { enqueue: () => ({ inserted: true }), pending: () => [] },
  });
  const created = source.create({ passphrase: 'source passphrase' });
  let updatedWrap = null;
  const target = new FamilyVaultRuntime({
    store: new FamilyVaultStore({ filePath: path.join(targetDir, 'vault.json') }),
    outbox: { enqueue: () => ({ inserted: true }), pending: () => [] },
    syncClient: {
      joinDevice: async () => ({ device: { id: 'device-target' } }),
      bootstrap: async () => ({
        vault: { id: created.familyId },
        revision: 0,
        wrap: source.store.getWrap(),
        records: [],
      }),
      updateVault: async (_familyId, patch) => { updatedWrap = patch.wrap; return patch; },
      heartbeat: async () => ({ online: true }),
    },
  });
  try {
    const joined = await target.joinCloud({
      familyId: created.familyId,
      recoveryCode: created.recoveryCode,
      passphrase: 'target passphrase',
    });
    assert.equal(joined.familyId, created.familyId);
    assert.equal(target.locked, false);
    assert.ok(updatedWrap);
    target.lock();
    target.unlock({ passphrase: 'target passphrase' });
    assert.equal(target.locked, false);
    assert.throws(() => target.unlock({ passphrase: 'source passphrase' }), /authentication failed/i);
  } finally {
    source.lock();
    target.lock();
    fs.rmSync(sourceDir, { recursive: true, force: true });
    fs.rmSync(targetDir, { recursive: true, force: true });
  }
});

test('real crypto runtime round-trips a profile and key without plaintext at rest', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-family-real-crypto-'));
  const filePath = path.join(dir, 'vault.json');
  const store = new FamilyVaultStore({ filePath });
  const runtime = new FamilyVaultRuntime({
    store,
    outbox: { enqueue: () => ({ inserted: true }) },
  });
  try {
    const created = runtime.create({ passphrase: 'family passphrase' });
    assert.ok(created.recoveryCode.length >= 32);
    runtime.saveProfile({
      profileId: 'owner',
      displayName: 'Owner',
      provider: 'opencode',
      endpoint: 'https://opencode.ai/zen/v1',
      defaultModel: 'model-free',
      timezone: 'Asia/Shanghai',
      keyBindings: [{ bindingId: 'b1', keyId: 'k1', provider: 'opencode', priority: 1, enabled: true }],
      budget: { daily: { costMicroUsd: 1_000_000, tokens: 1000, requests: 10 } },
    });
    runtime.saveKey({ keyId: 'k1', provider: 'opencode', secret: 'secret-value' });
    runtime.setActiveProfile('owner');
    assert.equal(runtime.resolveCredentials().key.secret, 'secret-value');

    const raw = fs.readFileSync(filePath, 'utf8');
    assert.equal(raw.includes('secret-value'), false);
    assert.equal(raw.includes('family passphrase'), false);

    runtime.lock();
    runtime.unlock({ passphrase: 'family passphrase' });
    assert.equal(runtime.getProfile('owner').displayName, 'Owner');
    assert.equal(runtime.resolveCredentials().key.secret, 'secret-value');
  } finally {
    runtime.lock();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
