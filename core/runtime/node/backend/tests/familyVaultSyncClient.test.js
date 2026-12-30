'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { FamilyVaultSyncClient } = require('../src/services/familyVaultSyncClient');

function response(status, data) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(data),
  };
}

test('registerDevice sends the device id required by family authorization', async () => {
  let captured;
  const client = new FamilyVaultSyncClient({
    baseUrl: 'https://sync.example',
    deviceId: 'device-1',
    fetchImpl: async (url, options) => {
      captured = { url, options };
      return response(201, { id: 'device-1' });
    },
  });
  await client.registerDevice('f1', 'device-1', 'Laptop');
  assert.equal(captured.url, 'https://sync.example/api/family-vault/vaults/f1/devices');
  assert.equal(captured.options.headers['X-Khy-Device-Id'], 'device-1');
  assert.deepEqual(JSON.parse(captured.options.body), { name: 'Laptop' });
});

test('createVault sends the locally generated wrap and unwraps data responses', async () => {
  let captured;
  const wrap = { v: 1, familyId: 'f1', passphrase: { ct: 'p' }, recovery: { ct: 'r' } };
  const client = new FamilyVaultSyncClient({
    baseUrl: 'https://sync.example',
    fetchImpl: async (url, options) => {
      captured = { url, options };
      return response(201, { success: true, data: { vault: { id: 'f1' }, recoveryCode: 'code' } });
    },
  });
  const result = await client.createVault({ name: 'Family', timezone: 'Asia/Shanghai', wrap });
  assert.equal(captured.url, 'https://sync.example/api/family-vault/vaults');
  assert.deepEqual(JSON.parse(captured.options.body), { name: 'Family', timezone: 'Asia/Shanghai', wrap });
  assert.equal(result.vault.id, 'f1');
});

test('bootstrap and changes use encoded family id and revision', async () => {
  const calls = [];
  const client = new FamilyVaultSyncClient({
    baseUrl: 'https://sync.example/',
    token: 'token',
    deviceId: 'device-1',
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return response(200, { revision: 3 });
    },
  });
  await client.bootstrap('family/1', { sinceRevision: 2 });
  await client.changes('family/1', 3);
  assert.equal(calls[0].url, 'https://sync.example/api/family-vault/families/family%2F1/bootstrap?sinceRevision=2');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer token');
  assert.equal(calls[0].options.headers['X-Khy-Device-Id'], 'device-1');
  assert.equal(calls[1].url, 'https://sync.example/api/family-vault/families/family%2F1/changes?afterRevision=3');
});

test('putRecord sends If-Match and ciphertext body', async () => {
  let captured;
  const client = new FamilyVaultSyncClient({
    baseUrl: 'https://sync.example',
    fetchImpl: async (url, options) => {
      captured = { url, options };
      return response(200, { revision: 4 });
    },
  });
  await client.putRecord('f1', 'profile', 'p1', { envelope: { ct: 'ciphertext' } }, 3);
  assert.equal(captured.options.method, 'PUT');
  assert.equal(captured.options.headers['If-Match'], '"f1:3"');
  assert.deepEqual(JSON.parse(captured.options.body), { envelope: { ct: 'ciphertext' } });
});

test('usage batch and profile today use the agreed endpoints', async () => {
  const urls = [];
  const client = new FamilyVaultSyncClient({
    baseUrl: 'https://sync.example',
    fetchImpl: async (url) => {
      urls.push(url);
      return response(200, {});
    },
  });
  await client.postUsageBatch('f1', [{ eventId: 'e1' }]);
  await client.profileToday('f1', 'p1');
  assert.equal(urls[0], 'https://sync.example/api/family-usage/events:batch');
  assert.equal(urls[1], 'https://sync.example/api/family-usage/profiles/p1/today?familyId=f1');
});

test('trusted node status and heartbeat carry only non-secret metadata', async () => {
  const calls = [];
  const client = new FamilyVaultSyncClient({
    baseUrl: 'https://sync.example',
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return response(200, {});
    },
  });
  await client.deviceStatus('f1', 'd1');
  await client.heartbeat('f1', 'd1', { locked: false, executorReady: true });
  assert.equal(calls[0].url, 'https://sync.example/api/family-vault/devices/d1/status?familyId=f1');
  assert.equal(calls[1].url, 'https://sync.example/api/family-vault/devices/d1/heartbeat?familyId=f1');
  assert.deepEqual(JSON.parse(calls[1].options.body), {
    familyId: 'f1',
    locked: false,
    executorReady: true,
  });
});

test('API errors retain status and response data', async () => {
  const client = new FamilyVaultSyncClient({
    baseUrl: 'https://sync.example',
    fetchImpl: async () => response(409, { revision: 9 }),
  });
  await assert.rejects(() => client.bootstrap('f1'), (error) => {
    assert.equal(error.status, 409);
    assert.equal(error.data.revision, 9);
    return true;
  });
});
