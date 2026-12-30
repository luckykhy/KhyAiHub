'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { FamilyVaultStore } = require('../src/services/familyVaultStore');

function withStore(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-family-vault-'));
  const filePath = path.join(dir, 'vault.json');
  try {
    return run(new FamilyVaultStore({ filePath }), filePath, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const envelope = {
  v: 1,
  alg: 'AES-256-GCM',
  kdf: 'scrypt',
  salt: 'salt',
  wrappedDek: { iv: 'iv', tag: 'tag', ct: 'ct' },
  iv: 'iv',
  tag: 'tag',
  ct: 'ciphertext',
};

test('store persists ciphertext records and device-local active profile', () => {
  withStore((store, filePath) => {
    store.setWrap({ v: 1, familyId: 'family-1', passphrase: envelope, recovery: envelope });
    store.putRecord({ kind: 'profile', recordId: 'p1', revision: 1, envelope });
    store.setActiveProfileId('p1');
    const reloaded = new FamilyVaultStore({ filePath });
    assert.equal(reloaded.getActiveProfileId(), 'p1');
    assert.equal(reloaded.getRecord('profile', 'p1').envelope.ct, 'ciphertext');
    assert.equal(reloaded.getDeviceId(), store.getDeviceId());
    assert.equal(fs.readFileSync(filePath, 'utf8').includes('ciphertext'), true);
  });
});

test('store rejects plaintext record fields', () => {
  withStore((store) => {
    assert.throws(
      () => store.putRecord({ kind: 'key', recordId: 'k1', revision: 1, envelope, secret: 'nope' }),
      /ciphertext-only/
    );
  });
});

test('first creation remains compatible when the cache does not exist', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-family-vault-'));
  const filePath = path.join(dir, 'vault.json');
  try {
    const store = new FamilyVaultStore({ filePath });
    assert.equal(store.all().v, 1);
    assert.deepEqual(store.all().records, {});
    assert.equal(JSON.parse(fs.readFileSync(filePath, 'utf8')).deviceId, store.getDeviceId());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('corrupt and unsupported caches fail closed without replacing the original', () => {
  for (const contents of [
    '{"v":1,"records":',
    JSON.stringify({ v: 2, records: {} }),
    JSON.stringify({ v: 1, records: [] }),
    JSON.stringify({ v: 1, records: null }),
    'null',
  ]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-family-vault-'));
    const filePath = path.join(dir, 'vault.json');
    try {
      fs.writeFileSync(filePath, contents);
      assert.throws(
        () => new FamilyVaultStore({ filePath }),
        (err) => err.code === 'FAMILY_VAULT_CACHE_UNREADABLE'
          && /left untouched/.test(err.message) && /restore/.test(err.message)
          && err.message.includes(`backup: ${filePath}.corrupt-`)
      );
      assert.equal(fs.readFileSync(filePath, 'utf8'), contents);
      const backups = fs.readdirSync(dir).filter((name) => name.startsWith('vault.json.corrupt-'));
      assert.equal(backups.length, 1);
      assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), contents);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('older record revision cannot overwrite newer ciphertext', () => {
  withStore((store) => {
    store.putRecord({ kind: 'profile', recordId: 'p1', revision: 2, envelope });
    const changed = store.putRecord({
      kind: 'profile',
      recordId: 'p1',
      revision: 1,
      envelope: { ...envelope, ct: 'old' },
    });
    assert.equal(changed, false);
    assert.equal(store.getRecord('profile', 'p1').envelope.ct, 'ciphertext');
  });
});

test('remote replacement preserves device id and local active profile', () => {
  withStore((store) => {
    store.setActiveProfileId('local-profile');
    const deviceId = store.getDeviceId();
    store.replaceFromRemote({
      v: 1,
      familyId: 'family-2',
      revision: 4,
      wrap: { v: 1, familyId: 'family-2' },
      records: {
        'profile:p2': { kind: 'profile', recordId: 'p2', revision: 4, envelope },
      },
    });
    assert.equal(store.getDeviceId(), deviceId);
    assert.equal(store.getActiveProfileId(), 'local-profile');
    assert.equal(store.listRecords('profile')[0].recordId, 'p2');
  });
});
