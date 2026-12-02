'use strict';

const os = require('os');
const path = require('path');
const fs = require('fs');

const TMP_DB = path.join(os.tmpdir(), `khy-family-vault-routes-${process.pid}.db`);
process.env.DB_TYPE = 'sqlite';
process.env.SQLITE_DB_PATH = TMP_DB;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-family-vault';
process.env.NODE_ENV = 'test';

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { sequelize, User, FamilyVault } = require('@khy/shared/models');
const { createFamilyVault, rotateRecovery, recoverFamilyVault } = require('../../backend/src/services/familyVaultCrypto');
const router = require('../src/routes/familyVault');

let app;
let alice;
let bob;
let carol;
let family;
let recoveryCode;
let aliceDevice;
let bobDevice;

function tokenFor(userId) {
  return jwt.sign({ userId }, process.env.JWT_SECRET, { expiresIn: '1h' });
}

const auth = (user) => ['Authorization', `Bearer ${tokenFor(user.id)}`];
const device = (id) => ['X-Khy-Device-Id', id];

async function createVault(user, body = {}) {
  const res = await request(app)
    .post('/api/family-vault/vaults')
    .set(...auth(user))
    .send({ name: 'Test family', timezone: 'UTC', ...body });
  expect(res.status).toBe(201);
  return res.body.data;
}

async function joinDevice(user, familyId, code, name) {
  const res = await request(app)
    .post(`/api/family-vault/vaults/${familyId}/devices/join`)
    .set(...auth(user))
    .send({ recoveryCode: code, deviceName: name });
  expect(res.status).toBe(201);
  return res.body.data.device;
}

function recordPayload(recordId, ciphertext) {
  return {
    recordId,
    ciphertext,
    nonce: 'test-nonce',
    authTag: 'test-tag',
    algorithm: 'AES-256-GCM',
    metadata: { opaque: true },
  };
}

beforeAll(async () => {
  await sequelize.sync({ force: true });
  alice = await User.create({ username: 'vault-alice', email: 'vault-alice@test.local', password: 'pw-alice-123' });
  bob = await User.create({ username: 'vault-bob', email: 'vault-bob@test.local', password: 'pw-bob-123' });
  carol = await User.create({ username: 'vault-carol', email: 'vault-carol@test.local', password: 'pw-carol-123' });

  app = express();
  app.use(express.json());
  app.use('/api/family-vault', router);

  const created = await createVault(alice);
  family = created.vault;
  recoveryCode = created.recoveryCode;
  aliceDevice = await joinDevice(alice, family.id, recoveryCode, 'alice-phone');
  bobDevice = await joinDevice(bob, family.id, recoveryCode, 'bob-phone');
});

afterAll(async () => {
  await sequelize.close();
  try { fs.unlinkSync(TMP_DB); } catch { /* ignore */ }
});

describe('family vault routes', () => {
  test('requires login and never returns the recovery verifier', async () => {
    const unauth = await request(app).get(`/api/family-vault/vaults/${family.id}`);
    expect(unauth.status).toBe(401);

    const read = await request(app)
      .get(`/api/family-vault/vaults/${family.id}`)
      .set(...auth(alice))
      .set(...device(aliceDevice.id));
    expect(read.status).toBe(200);
    expect(read.body.data).not.toHaveProperty('recoveryCodeVerifier');
    expect(read.body.data).not.toHaveProperty('recoveryCode');
  });

  test('enforces tenant isolation and active membership', async () => {
    const outsider = await request(app)
      .get(`/api/family-vault/vaults/${family.id}/records`)
      .set(...auth(carol))
      .set(...device(aliceDevice.id));
    expect(outsider.status).toBe(403);

    const noDevice = await request(app)
      .get(`/api/family-vault/vaults/${family.id}/records`)
      .set(...auth(alice));
    expect(noDevice.status).toBe(400);
  });

  test('reports trusted device status only after a real heartbeat', async () => {
    const registered = await request(app)
      .post(`/api/family-vault/vaults/${family.id}/devices`)
      .set(...auth(alice))
      .set(...device(aliceDevice.id))
      .send({ deviceName: 'status-probe' });
    expect(registered.status).toBe(201);
    const targetId = registered.body.data.id;

    const before = await request(app)
      .get(`/api/family-vault/devices/${targetId}/status`)
      .set(...auth(alice))
      .set(...device(aliceDevice.id));
    expect(before.status).toBe(200);
    expect(before.body.data).toMatchObject({ deviceId: targetId, online: false, locked: false, executorReady: false });

    const heartbeat = await request(app)
      .post(`/api/family-vault/devices/${targetId}/heartbeat`)
      .set(...auth(alice))
      .set(...device(targetId))
      .send({ locked: true, executorReady: true });
    expect(heartbeat.status).toBe(200);
    expect(heartbeat.body.data).toMatchObject({ deviceId: targetId, online: true, locked: true, executorReady: true });

    const crossDevice = await request(app)
      .post(`/api/family-vault/devices/${bobDevice.id}/heartbeat`)
      .set(...auth(alice))
      .set(...device(aliceDevice.id))
      .send({ locked: false, executorReady: true });
    expect(crossDevice.status).toBe(403);
  });

  test('rejects secret/apiKey/plaintext and unknown ciphertext fields', async () => {
    for (const extra of [{ secret: 'x' }, { apiKey: 'x' }, { plaintext: 'x' }, { unexpected: 'x' }]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await request(app)
        .post(`/api/family-vault/vaults/${family.id}/records`)
        .set(...auth(alice))
        .set(...device(aliceDevice.id))
        .send({ ...recordPayload(`rejected-${Object.keys(extra)[0]}`, 'cipher'), ...extra });
      // eslint-disable-next-line no-await-in-loop
      expect(res.status).toBe(400);
    }
  });

  test('CAS conflicts return current ciphertext and delete creates a tombstone', async () => {
    const created = await request(app)
      .post(`/api/family-vault/vaults/${family.id}/records`)
      .set(...auth(alice))
      .set(...device(aliceDevice.id))
      .send(recordPayload('record-cas', 'cipher-v1'));
    expect(created.status).toBe(201);
    expect(created.body.data.revision).toBe(1);

    const missingMatch = await request(app)
      .put(`/api/family-vault/vaults/${family.id}/records/record-cas`)
      .set(...auth(alice))
      .set(...device(aliceDevice.id))
      .send(recordPayload('ignored', 'cipher-v2'));
    expect(missingMatch.status).toBe(428);

    const stale = await request(app)
      .put(`/api/family-vault/vaults/${family.id}/records/record-cas`)
      .set('If-Match', '0')
      .set(...auth(alice))
      .set(...device(aliceDevice.id))
      .send(recordPayload('ignored', 'cipher-v2'));
    expect(stale.status).toBe(400);

    const updated = await request(app)
      .put(`/api/family-vault/vaults/${family.id}/records/record-cas`)
      .set('If-Match', '1')
      .set(...auth(alice))
      .set(...device(aliceDevice.id))
      .send({
        ciphertext: 'cipher-v2', nonce: 'nonce-v2', authTag: 'tag-v2', algorithm: 'AES-256-GCM', metadata: {},
      });
    expect(updated.status).toBe(200);
    expect(updated.body.data.revision).toBe(2);

    const conflict = await request(app)
      .put(`/api/family-vault/vaults/${family.id}/records/record-cas`)
      .set('If-Match', '1')
      .set(...auth(alice))
      .set(...device(aliceDevice.id))
      .send({
        ciphertext: 'cipher-v3', nonce: 'nonce-v3', authTag: 'tag-v3', algorithm: 'AES-256-GCM', metadata: {},
      });
    expect(conflict.status).toBe(409);
    expect(conflict.body.details.current.ciphertext).toBe('cipher-v2');
    expect(conflict.body.details.current.revision).toBe(2);

    const tombstone = await request(app)
      .delete(`/api/family-vault/vaults/${family.id}/records/record-cas`)
      .set('If-Match', '2')
      .set(...auth(alice))
      .set(...device(aliceDevice.id));
    expect(tombstone.status).toBe(200);
    expect(tombstone.body.data.deleted).toBe(true);
    expect(tombstone.body.data.ciphertext).toBeNull();
    expect(tombstone.body.data.revision).toBe(3);

    const changes = await request(app)
      .get(`/api/family-vault/vaults/${family.id}/changes?since=2`)
      .set(...auth(alice))
      .set(...device(aliceDevice.id));
    expect(changes.status).toBe(200);
    expect(changes.body.data).toHaveLength(1);
    expect(changes.body.data[0]).toMatchObject({ recordId: 'record-cas', revision: 3, deleted: true });
    expect(changes.body.data[0]).not.toHaveProperty('ciphertext');
  });

  test('revoked devices and revoked members lose access', async () => {
    const revokedDevice = await request(app)
      .delete(`/api/family-vault/vaults/${family.id}/devices/${bobDevice.id}`)
      .set(...auth(alice))
      .set(...device(aliceDevice.id));
    expect(revokedDevice.status).toBe(200);

    const bobRead = await request(app)
      .get(`/api/family-vault/vaults/${family.id}/records`)
      .set(...auth(bob))
      .set(...device(bobDevice.id));
    expect(bobRead.status).toBe(403);

    const addCarol = await request(app)
      .post(`/api/family-vault/vaults/${family.id}/members`)
      .set(...auth(alice))
      .set(...device(aliceDevice.id))
      .send({ userId: carol.id });
    expect(addCarol.status).toBe(201);
    const carolDevice = await joinDevice(carol, family.id, recoveryCode, 'carol-phone');

    const revokeCarol = await request(app)
      .delete(`/api/family-vault/vaults/${family.id}/members/${addCarol.body.data.id}`)
      .set(...auth(alice))
      .set(...device(aliceDevice.id));
    expect(revokeCarol.status).toBe(200);

    const carolRead = await request(app)
      .get(`/api/family-vault/vaults/${family.id}/records`)
      .set(...auth(carol))
      .set(...device(carolDevice.id));
    expect(carolRead.status).toBe(403);
  });

  test('supports the CLI bootstrap and scoped If-Match record contract', async () => {
    const created = await request(app)
      .put(`/api/family-vault/families/${family.id}/records/note/alias-record`)
      .set('If-Match', `"${family.id}:0"`)
      .set(...auth(alice))
      .set(...device(aliceDevice.id))
      .send({
        ciphertext: 'alias-cipher', nonce: 'alias-nonce', authTag: 'alias-tag',
        algorithm: 'AES-256-GCM', metadata: { opaque: 'yes' },
      });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ kind: 'note', recordId: 'alias-record', revision: 1 });

    const bootstrap = await request(app)
      .get(`/api/family-vault/families/${family.id}/bootstrap?sinceRevision=0`)
      .set(...auth(alice))
      .set(...device(aliceDevice.id));
    expect(bootstrap.status).toBe(200);
    expect(bootstrap.body.data.vault.id).toBe(family.id);
    expect(bootstrap.body.data.records).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'note', recordId: 'alias-record', revision: 1 }),
    ]));
    expect(bootstrap.body.data.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'note', recordId: 'alias-record', revision: 1 }),
    ]));
  });

  test('persists client-generated wrap and honors wrap.familyId', async () => {
    const familyId = '11111111-1111-4111-8111-111111111111';
    const wrap = {
      familyId,
      passphrase: { iv: 'wrap-iv-a', tag: 'wrap-tag-a', alg: 'AES-256-GCM', data: 'opaque-a' },
      recovery: { iv: 'wrap-iv-b', tag: 'wrap-tag-b', alg: 'AES-256-GCM', data: 'opaque-b' },
    };
    const created = await request(app)
      .post('/api/family-vault/vaults')
      .set(...auth(carol))
      .send({ name: 'Wrapped family', timezone: 'UTC', wrap });
    expect(created.status).toBe(201);
    expect(created.body.data.vault.id).toBe(familyId);
    expect(created.body.data.vault.wrap).toEqual(wrap);
    expect(created.body.data).not.toHaveProperty('recoveryCode');

    const duplicate = await request(app)
      .post('/api/family-vault/vaults')
      .set(...auth(carol))
      .send({ name: 'Duplicate', wrap });
    expect(duplicate.status).toBe(409);

    const forbidden = await request(app)
      .post('/api/family-vault/vaults')
      .set(...auth(carol))
      .send({ name: 'Forbidden wrap', wrap: { ...wrap, secret: 'not-allowed' } });
    expect(forbidden.status).toBe(400);

    const joined = await request(app)
      .post(`/api/family-vault/vaults/${familyId}/devices/join`)
      .set(...auth(carol))
      .send({ recoveryCode: 'local-recovery-code', deviceName: 'wrapped-device' });
    expect(joined.status).toBe(403);
  });

  test('maps compatible envelope writes and restores envelope on reads', async () => {
    const envelope = { iv: 'env-iv', tag: 'env-tag', alg: 'AES-256-GCM', data: 'opaque-cipher' };
    const created = await request(app)
      .put(`/api/family-vault/families/${family.id}/records/note/envelope-record`)
      .set('If-Match', `"${family.id}:0"`)
      .set(...auth(alice))
      .set(...device(aliceDevice.id))
      .send({
        recordId: 'envelope-record', envelope, revision: 1, keyVersion: 'kv-1',
        updatedAt: '2026-01-01T00:00:00.000Z', deleted: false,
      });
    expect(created.status).toBe(201);
    expect(created.body.data.ciphertext).toBe(JSON.stringify(envelope));
    expect(created.body.data).toMatchObject({
      nonce: envelope.iv, authTag: envelope.tag, algorithm: envelope.alg,
      metadata: { revision: 1, keyVersion: 'kv-1', deleted: false }, envelope,
    });

    const updated = await request(app)
      .put(`/api/family-vault/families/${family.id}/records/note/envelope-record`)
      .set('If-Match', `"${family.id}:1"`)
      .set(...auth(alice))
      .set(...device(aliceDevice.id))
      .send({
        recordId: 'envelope-record', envelope, revision: 2, keyVersion: 'kv-2',
        updatedAt: '2026-01-02T00:00:00.000Z', deleted: true,
      });
    expect(updated.status).toBe(200);
    expect(updated.body.data.revision).toBe(2);
    expect(updated.body.data.deleted).toBe(true);
    expect(updated.body.data.envelope).toEqual(envelope);

    const tombstone = await request(app)
      .put(`/api/family-vault/families/${family.id}/records/note/envelope-record`)
      .set('If-Match', `"${family.id}:2"`)
      .set(...auth(alice))
      .set(...device(aliceDevice.id))
      .send({
        recordId: 'envelope-record', envelope: null, revision: 3, keyVersion: 'kv-2',
        updatedAt: '2026-01-03T00:00:00.000Z', deleted: true,
      });
    expect(tombstone.status).toBe(200);
    expect(tombstone.body.data.ciphertext).toBeNull();
    expect(tombstone.body.data.deleted).toBe(true);

    const bootstrap = await request(app)
      .get(`/api/family-vault/families/${family.id}/bootstrap?sinceRevision=0`)
      .set(...auth(alice))
      .set(...device(aliceDevice.id));
    expect(bootstrap.body.data.records).toEqual(expect.arrayContaining([
      expect.objectContaining({ recordId: 'envelope-record', deleted: true, ciphertext: null }),
    ]));
  });

  test('only the owner may replace wrap or recovery verifier', async () => {
    const created = await createVault(alice);
    const ownerDevice = await joinDevice(alice, created.vault.id, created.recoveryCode, 'owner-device');
    const memberDevice = await joinDevice(bob, created.vault.id, created.recoveryCode, 'member-device');
    const before = await FamilyVault.findByPk(created.vault.id);
    const verifier = 'a'.repeat(64);
    for (const body of [{ wrap: { familyId: created.vault.id } }, { recoveryCodeVerifier: verifier }]) {
      // eslint-disable-next-line no-await-in-loop
      const rejected = await request(app)
        .patch(`/api/family-vault/vaults/${created.vault.id}`)
        .set(...auth(bob))
        .set(...device(memberDevice.id))
        .send(body);
      // eslint-disable-next-line no-await-in-loop
      expect(rejected.status).toBe(403);
    }
    const unchanged = await FamilyVault.findByPk(created.vault.id);
    expect(unchanged.wrap).toEqual(before.wrap);
    expect(unchanged.recoveryCodeVerifier).toBe(before.recoveryCodeVerifier);

    const renamed = await request(app)
      .patch(`/api/family-vault/vaults/${created.vault.id}`)
      .set(...auth(bob))
      .set(...device(memberDevice.id))
      .send({ name: 'Member rename' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.data.name).toBe('Member rename');
    expect(ownerDevice.id).not.toBe(memberDevice.id);
  });

  test('recovery rotation atomically replaces verifier and decryptable wrap', async () => {
    const material = createFamilyVault({ passphrase: 'rotation-passphrase', recoveryCode: 'o'.repeat(43) });
    const verifier = (code) => require('crypto').createHash('sha256').update(code).digest('hex');
    const created = await createVault(alice, {
      wrap: material.wrap,
      recoveryCodeVerifier: verifier(material.recoveryCode),
    });
    const familyId = created.vault.id;
    const ownerDevice = await joinDevice(alice, familyId, material.recoveryCode, 'rotation-owner');
    await joinDevice(bob, familyId, material.recoveryCode, 'rotation-member');

    const rejected = await request(app)
      .post(`/api/family-vault/vaults/${familyId}/recovery-codes/rotate`)
      .set(...auth(alice))
      .set(...device(ownerDevice.id))
      .send({});
    expect(rejected.status).toBe(400);
    expect((await FamilyVault.findByPk(familyId)).wrap).toEqual(material.wrap);

    const nextCode = 'n'.repeat(43);
    const rotated = rotateRecovery({
      wrap: material.wrap,
      masterKey: material.masterKey,
      currentRecoveryCode: material.recoveryCode,
      newRecoveryCode: nextCode,
    });
    const nextVerifier = verifier(nextCode);
    const before = await FamilyVault.findByPk(familyId);
    const updateSpy = jest.spyOn(FamilyVault.prototype, 'update').mockRejectedValueOnce(new Error('write failed'));
    const failed = await request(app)
      .post(`/api/family-vault/vaults/${familyId}/recovery-codes/rotate`)
      .set(...auth(alice))
      .set(...device(ownerDevice.id))
      .send({ wrap: rotated.newWrap, recoveryCodeVerifier: nextVerifier });
    updateSpy.mockRestore();
    expect(failed.status).toBe(500);
    const afterFailure = await FamilyVault.findByPk(familyId);
    expect(afterFailure.wrap).toEqual(before.wrap);
    expect(afterFailure.recoveryCodeVerifier).toBe(before.recoveryCodeVerifier);

    const nonOwner = await request(app)
      .post(`/api/family-vault/vaults/${familyId}/recovery-codes/rotate`)
      .set(...auth(bob))
      .set(...device((await joinDevice(bob, familyId, material.recoveryCode, 'rotation-member-2')).id))
      .send({ wrap: rotated.newWrap, recoveryCodeVerifier: nextVerifier });
    expect(nonOwner.status).toBe(403);

    const success = await request(app)
      .post(`/api/family-vault/vaults/${familyId}/recovery-codes/rotate`)
      .set(...auth(alice))
      .set(...device(ownerDevice.id))
      .send({ wrap: rotated.newWrap, recoveryCodeVerifier: nextVerifier });
    expect(success.status).toBe(200);
    const persisted = await FamilyVault.findByPk(familyId);
    expect(persisted.wrap).toEqual(rotated.newWrap);
    expect(persisted.recoveryCodeVerifier).toBe(nextVerifier);
    const recovered = recoverFamilyVault({ wrap: persisted.wrap, recoveryCode: nextCode });
    expect(recovered.masterKey).toEqual(material.masterKey);

    const oldCode = await request(app)
      .post(`/api/family-vault/vaults/${familyId}/devices/join`)
      .set(...auth(bob))
      .send({ recoveryCode: material.recoveryCode, deviceName: 'old-code' });
    expect(oldCode.status).toBe(403);
    const newCode = await request(app)
      .post(`/api/family-vault/vaults/${familyId}/devices/join`)
      .set(...auth(bob))
      .send({ recoveryCode: nextCode, deviceName: 'new-code' });
    expect(newCode.status).toBe(201);
  });

  test('updates wrap and returns it from get/bootstrap', async () => {
    const wrap = { familyId: family.id, recovery: { iv: 'iv', tag: 'tag', alg: 'AES-256-GCM', data: 'opaque' } };
    const updated = await request(app)
      .patch(`/api/family-vault/vaults/${family.id}`)
      .set(...auth(alice))
      .set(...device(aliceDevice.id))
      .send({ wrap });
    expect(updated.status).toBe(200);
    expect(updated.body.data.wrap).toEqual(wrap);

    const read = await request(app)
      .get(`/api/family-vault/vaults/${family.id}`)
      .set(...auth(alice))
      .set(...device(aliceDevice.id));
    expect(read.body.data.wrap).toEqual(wrap);

    const bootstrap = await request(app)
      .get(`/api/family-vault/families/${family.id}/bootstrap`)
      .set(...auth(alice))
      .set(...device(aliceDevice.id));
    expect(bootstrap.body.data.wrap).toEqual(wrap);
  });
});
