'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const contracts = require('@khy/core/contracts');
const serviceModule = require('../../src/services/unifiedUpdateService');

const REPO_ROOT = path.resolve(__dirname, '../../../../../..');
const FIXTURE_PATH = path.join(
  REPO_ROOT,
  'delivery', 'channel', 'mobile', 'khy-os-client-app',
  'test', 'fixtures', 'update_manifest_vectors.json'
);
const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));

const lowDevice = fixture.rolloutVectors.find((v) => v.name === 'low-bucket-included').deviceId;
const highDevice = fixture.rolloutVectors.find((v) => v.name === 'high-bucket-excluded').deviceId;
const NOW = fixture.nowMs;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function service(overrides = {}) {
  return serviceModule.createUnifiedUpdateService({
    env: {},
    publicKey: fixture.publicKeyPem,
    now: () => NOW,
    fetchManifest: async () => fixture.manifests.valid,
    ...overrides,
  });
}

test('shared contract exports and unified manifest constants', () => {
  assert.equal(contracts.UPDATE_MANIFEST_VERSION, 1);
  assert.equal(serviceModule.UPDATE_MANIFEST_VERSION, 1);
  assert.deepEqual(contracts.UPDATE_MANIFEST_PLATFORMS, ['windows', 'android']);
  assert.deepEqual(contracts.UPDATE_MANIFEST_CHANNELS, ['stable', 'preview', 'dev']);
  assert.equal(contracts.UPDATE_MANIFEST_SIGN_ALGORITHM, 'Ed25519');
  const required = ['parseUpdateManifest', 'updateManifestSigningPayload', 'verifyUpdateManifestSignature',
    'rolloutBucket', 'isRolloutEligible', 'compareSemver', 'shouldOfferUpdate'];
  for (const name of required) assert.equal(typeof contracts[name], 'function', `missing ${name}`);
  assert.equal(contracts.UPDATE_MANIFEST_SCHEMA.schemaVersion, 1);
  assert.ok(contracts.UPDATE_MANIFEST_SCHEMA.required.includes('assets'));
  assert.ok(contracts.UPDATE_MANIFEST_SCHEMA.required.includes('signature'));
  assert.ok(contracts.UPDATE_MANIFEST_SCHEMA.optional.includes('minVersion'));
});

test('parseUpdateManifest normalizes valid manifest and rejects malformed shapes', () => {
  const parsed = contracts.parseUpdateManifest(fixture.manifests.valid);
  assert.equal(parsed.ok, true, parsed.errors.join('; '));
  assert.equal(parsed.manifest.schema, 1);
  assert.equal(parsed.manifest.channel, 'stable');
  assert.equal(parsed.manifest.mandatory, false);
  assert.equal(parsed.manifest.assets.length, 2);
  assert.equal(parsed.manifest.assets[0].sha256, 'a'.repeat(64));

  // JSON string input is accepted too.
  assert.equal(contracts.parseUpdateManifest(JSON.stringify(fixture.manifests.valid)).ok, true);

  // Uppercase sha256 is normalized to lowercase.
  const upper = clone(fixture.manifests.valid);
  upper.assets[0].sha256 = 'A'.repeat(64);
  const upperParsed = contracts.parseUpdateManifest(upper);
  assert.equal(upperParsed.ok, true);
  assert.equal(upperParsed.manifest.assets[0].sha256, 'a'.repeat(64));

  const badCases = [
    ['wrong schema', (m) => { m.schema = 2; }],
    ['bad version', (m) => { m.version = 'v1.2'; }],
    ['bad channel', (m) => { m.channel = 'nightly'; }],
    ['bad releasedAt', (m) => { m.releasedAt = 'not-a-date'; }],
    ['bad platform', (m) => { m.assets[0].platform = 'ios'; }],
    ['http asset url', (m) => { m.assets[0].url = 'http://downloads.example.invalid/a.exe'; }],
    ['bad sha256', (m) => { m.assets[0].sha256 = 'abc'; }],
    ['zero size', (m) => { m.assets[0].size = 0; }],
    ['rollout percent too high', (m) => { m.rollout.percent = 101; }],
    ['rollout salt missing', (m) => { m.rollout.salt = ''; }],
    ['missing signature', (m) => { m.signature = ''; }],
    ['unknown field', (m) => { m.extra = 'unsigned'; }],
  ];
  for (const [name, mutate] of badCases) {
    const raw = clone(fixture.manifests.valid);
    mutate(raw);
    const result = contracts.parseUpdateManifest(raw);
    assert.equal(result.ok, false, `${name} should be rejected`);
    assert.ok(result.errors.length > 0, `${name} should explain failure`);
  }
  assert.equal(contracts.parseUpdateManifest('{not json').ok, false);
  assert.equal(contracts.parseUpdateManifest(null).ok, false);
});

test('canonical signing payload matches shared fixture and is key-order stable', () => {
  assert.equal(contracts.updateManifestSigningPayload(fixture.manifests.valid), fixture.signingPayload);
  const reordered = {
    keyId: fixture.manifests.valid.keyId,
    signature: fixture.manifests.valid.signature,
    rollout: { salt: fixture.manifests.valid.rollout.salt, percent: fixture.manifests.valid.rollout.percent },
    assets: fixture.manifests.valid.assets.map((asset) => ({
      size: asset.size,
      url: asset.url,
      sha256: asset.sha256,
      arch: asset.arch,
      platform: asset.platform,
    })),
    mandatory: false,
    minVersion: fixture.manifests.valid.minVersion,
    notes: fixture.manifests.valid.notes,
    releasedAt: fixture.manifests.valid.releasedAt,
    channel: fixture.manifests.valid.channel,
    version: fixture.manifests.valid.version,
    schema: 1,
  };
  assert.equal(contracts.updateManifestSigningPayload(reordered), fixture.signingPayload);
  assert.throws(() => contracts.updateManifestSigningPayload({ schema: 1 }), /invalid update manifest/);
});

test('Ed25519 signature accepts hex/base64 and fails closed on tamper or wrong key', () => {
  const valid = fixture.manifests.valid;
  assert.equal(contracts.verifyUpdateManifestSignature(valid, fixture.publicKeyPem), true);
  assert.equal(contracts.verifyUpdateManifestSignature(
    { ...valid, signature: fixture.signatureBase64 }, fixture.publicKeyPem
  ), true);
  // The fixture also carries a base64-signed manifest.
  assert.equal(contracts.verifyUpdateManifestSignature(fixture.manifests.mandatory, fixture.publicKeyPem), true);

  assert.equal(contracts.verifyUpdateManifestSignature(valid, fixture.otherPublicKeyPem), false);
  assert.equal(contracts.verifyUpdateManifestSignature(valid, ''), false);
  assert.equal(contracts.verifyUpdateManifestSignature(valid, 'not a pem'), false);
  assert.equal(contracts.verifyUpdateManifestSignature(valid, fixture.publicKeyRawBase64), false);
  assert.equal(contracts.verifyUpdateManifestSignature({ ...valid, signature: 'zz' }, fixture.publicKeyPem), false);
  assert.equal(contracts.verifyUpdateManifestSignature({ ...valid, signature: 'a'.repeat(126) }, fixture.publicKeyPem), false);

  const tamperNotes = clone(valid);
  tamperNotes.notes += ' tampered';
  assert.equal(contracts.verifyUpdateManifestSignature(tamperNotes, fixture.publicKeyPem), false);

  const tamperVersion = clone(valid);
  tamperVersion.version = '9.9.9';
  assert.equal(contracts.verifyUpdateManifestSignature(tamperVersion, fixture.publicKeyPem), false);

  const tamperAsset = clone(valid);
  tamperAsset.assets[0].sha256 = 'f'.repeat(64);
  assert.equal(contracts.verifyUpdateManifestSignature(tamperAsset, fixture.publicKeyPem), false);

  const tamperRollout = clone(valid);
  tamperRollout.rollout.percent = 1;
  assert.equal(contracts.verifyUpdateManifestSignature(tamperRollout, fixture.publicKeyPem), false);

  const detailed = contracts.verifyUpdateManifestSignatureDetailed(tamperNotes, fixture.publicKeyPem);
  assert.equal(detailed.verified, false);
  assert.equal(detailed.reason, 'signature_invalid');
});

test('compareSemver shared vectors and invalid fallback', () => {
  for (const vector of fixture.semverVectors) {
    assert.equal(
      contracts.compareSemver(vector.a, vector.b),
      vector.expected,
      `${vector.a} vs ${vector.b}`
    );
  }
  assert.equal(contracts.compareSemver('not-a-version', '1.0.0'), -1);
  assert.equal(contracts.compareSemver('not-a-version', 'not-a-version'), 0);
});

test('rollout deterministic hash and percent boundaries match shared vectors', () => {
  for (const vector of fixture.rolloutVectors) {
    const bucket = contracts.rolloutBucket(vector.deviceId, { salt: vector.salt });
    assert.ok(bucket !== null, `${vector.name}: bucket should exist`);
    assert.ok(Math.abs(bucket - vector.bucket) < 1e-9, `${vector.name}: bucket ${bucket} vs ${vector.bucket}`);
    assert.equal(
      contracts.isRolloutEligible(vector.deviceId, { salt: vector.salt, percent: vector.percent }),
      vector.eligible,
      vector.name
    );
  }
  const rollout = { salt: 'rollout-salt-2026', percent: 50 };
  assert.equal(contracts.isRolloutEligible(lowDevice, rollout), true);
  assert.equal(contracts.isRolloutEligible(highDevice, rollout), false);
  assert.equal(contracts.isRolloutEligible(lowDevice, rollout), true, 'deterministic across calls');
  const exact = contracts.rolloutBucket(lowDevice, rollout);
  assert.equal(contracts.isRolloutEligible(lowDevice, { ...rollout, percent: exact }), false);
  assert.equal(contracts.isRolloutEligible(lowDevice, { ...rollout, percent: exact + 0.000001 }), true);
  assert.equal(contracts.isRolloutEligible(lowDevice, { ...rollout, percent: 0 }), false);
  assert.equal(contracts.isRolloutEligible(highDevice, { ...rollout, percent: 100 }), true);
  assert.equal(contracts.isRolloutEligible('', { ...rollout, percent: 100 }), false);
  assert.equal(contracts.isRolloutEligible(lowDevice, { ...rollout, percent: 101 }), false);
  assert.equal(contracts.isRolloutEligible(lowDevice, { ...rollout, salt: '' }), false);
});

test('shouldOfferUpdate shared decision vectors (channel, minVersion, rollout, mandatory)', () => {
  for (const vector of fixture.decisionVectors) {
    const decision = contracts.shouldOfferUpdate({
      manifest: fixture.manifests[vector.manifestKey],
      currentVersion: vector.currentVersion,
      deviceId: vector.deviceId,
      channel: vector.channel,
      nowMs: vector.nowMs,
    });
    for (const field of ['offer', 'reason', 'mandatory', 'rolloutEligible', 'manualConfirmationRequired']) {
      assert.equal(decision[field], vector[field], `${vector.name}.${field}`);
    }
  }
  const invalid = contracts.shouldOfferUpdate({ manifest: { schema: 9 }, currentVersion: '1.0.0', deviceId: lowDevice, channel: 'stable' });
  assert.equal(invalid.offer, false);
  assert.equal(invalid.reason, 'invalid_manifest');
  assert.equal(invalid.manualConfirmationRequired, true);
});

test('service checkForUpdate: valid signed manifest yields offer with manual confirmation', async () => {
  const svc = service();
  const result = await svc.checkForUpdate({
    deviceId: lowDevice,
    currentVersion: '1.1.0',
    channel: 'stable',
    targetPlatform: 'windows',
  });
  assert.equal(result.ok, true);
  assert.equal(result.verified, true);
  assert.equal(result.available, true);
  assert.equal(result.reason, 'update_available');
  assert.equal(result.rolloutEligible, true);
  assert.equal(result.mandatory, false);
  assert.equal(result.manualConfirmationRequired, true);
  assert.equal(result.manifest.version, '1.2.0');
  assert.equal(result.asset.platform, 'windows');
});

test('service checkForUpdate: tampered manifest and wrong key fail closed', async () => {
  const tampered = clone(fixture.manifests.valid);
  tampered.notes += ' tampered';
  const tamperedResult = await service({ fetchManifest: async () => tampered }).checkForUpdate({
    deviceId: lowDevice, currentVersion: '1.1.0', channel: 'stable',
  });
  assert.equal(tamperedResult.ok, false);
  assert.equal(tamperedResult.verified, false);
  assert.equal(tamperedResult.available, false);
  assert.match(tamperedResult.reason, /signature_invalid/);
  assert.equal(tamperedResult.manifest, undefined);
  assert.equal(tamperedResult.manualConfirmationRequired, true);

  const wrongKeyResult = await service({ publicKey: fixture.otherPublicKeyPem }).checkForUpdate({
    deviceId: lowDevice, currentVersion: '1.1.0', channel: 'stable',
  });
  assert.equal(wrongKeyResult.ok, false);
  assert.match(wrongKeyResult.reason, /signature_invalid/);
  assert.equal(wrongKeyResult.verified, false);
  assert.equal(wrongKeyResult.manualConfirmationRequired, true);

  const missingKey = await service({ publicKey: null }).checkForUpdate({
    deviceId: lowDevice, currentVersion: '1.1.0', channel: 'stable',
  });
  assert.equal(missingKey.ok, false);
  assert.equal(missingKey.reason, 'public_key_missing');
  assert.equal(missingKey.verified, false);
  assert.equal(missingKey.available, false);
  assert.equal(missingKey.manualConfirmationRequired, true);
});

test('service checkForUpdate: decision gates return verified manifest but no offer', async () => {
  const channelMismatch = await service().checkForUpdate({
    deviceId: lowDevice, currentVersion: '1.1.0', channel: 'preview',
  });
  assert.equal(channelMismatch.ok, true);
  assert.equal(channelMismatch.verified, true);
  assert.equal(channelMismatch.available, false);
  assert.equal(channelMismatch.reason, 'channel_mismatch');

  const minVersion = await service({ fetchManifest: async () => fixture.manifests.gated }).checkForUpdate({
    deviceId: lowDevice, currentVersion: '1.0.0', channel: 'stable',
  });
  assert.equal(minVersion.ok, true);
  assert.equal(minVersion.verified, true);
  assert.equal(minVersion.available, false);
  assert.equal(minVersion.reason, 'min_version_not_met');

  const excluded = await service({ fetchManifest: async () => fixture.manifests.gated }).checkForUpdate({
    deviceId: highDevice, currentVersion: '1.1.0', channel: 'stable',
  });
  assert.equal(excluded.ok, true);
  assert.equal(excluded.available, false);
  assert.equal(excluded.reason, 'rollout_excluded');
  assert.equal(excluded.rolloutEligible, false);

  const androidOnly = await service({ fetchManifest: async () => fixture.manifests.gated }).checkForUpdate({
    deviceId: lowDevice, currentVersion: '1.1.0', channel: 'stable', targetPlatform: 'windows',
  });
  assert.equal(androidOnly.ok, true);
  assert.equal(androidOnly.verified, true);
  assert.equal(androidOnly.available, false);
  assert.equal(androidOnly.reason, 'platform_asset_missing');

  const mandatory = await service({ fetchManifest: async () => fixture.manifests.mandatory }).checkForUpdate({
    deviceId: lowDevice, currentVersion: '1.1.0', channel: 'stable',
  });
  assert.equal(mandatory.ok, true);
  assert.equal(mandatory.available, true);
  assert.equal(mandatory.mandatory, true);
  assert.equal(mandatory.manualConfirmationRequired, true);
});

test('service checkForUpdate: fetch failure and timeout fail soft', async () => {
  const failed = await service({
    fetchManifest: async () => { throw new Error('HTTP 503'); },
  }).checkForUpdate({ deviceId: lowDevice, currentVersion: '1.1.0', channel: 'stable' });
  assert.equal(failed.ok, false);
  assert.equal(failed.available, false);
  assert.equal(failed.reason, 'manifest_fetch_failed');
  assert.equal(failed.verified, false);
  assert.equal(failed.manualConfirmationRequired, true);
  assert.match(failed.detail, /HTTP 503/);

  const startedAt = Date.now();
  const timedOut = await service({
    timeoutMs: 25,
    fetchManifest: () => new Promise(() => {}),
  }).checkForUpdate({ deviceId: lowDevice, currentVersion: '1.1.0', channel: 'stable' });
  assert.ok(Date.now() - startedAt < 2000, 'bounded timeout should settle promptly');
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.available, false);
  assert.equal(timedOut.reason, 'manifest_fetch_timeout');
  assert.equal(timedOut.verified, false);
  assert.equal(timedOut.manualConfirmationRequired, true);

  const unconfigured = await serviceModule.createUnifiedUpdateService({
    env: {}, publicKey: fixture.publicKeyPem, now: () => NOW,
  }).checkForUpdate({ deviceId: lowDevice, currentVersion: '1.1.0', channel: 'stable' });
  assert.equal(unconfigured.ok, false);
  assert.equal(unconfigured.reason, 'manifest_source_not_configured');
  assert.equal(unconfigured.manualConfirmationRequired, true);

  assert.equal(serviceModule.clampTimeout(999999), contracts.LIMITS.UPDATE_CHECK_TIMEOUT_MS);
  assert.equal(serviceModule.MAX_TIMEOUT_MS, contracts.LIMITS.UPDATE_CHECK_TIMEOUT_MS);
  assert.ok(serviceModule.MAX_TIMEOUT_MS <= 15000);
});

test('service resolves and reads local KHY_UPDATE_MANIFEST_FILE', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-update-manifest-'));
  const filePath = path.join(dir, 'manifest.json');
  fs.writeFileSync(filePath, JSON.stringify(fixture.manifests.valid), 'utf8');
  try {
    const resolved = serviceModule.resolveUnifiedUpdateManifestPath({
      env: { KHY_UPDATE_MANIFEST_FILE: filePath },
    });
    assert.equal(path.isAbsolute(resolved), true);
    assert.equal(resolved, path.resolve(filePath));

    const svc = service({
      env: { KHY_UPDATE_MANIFEST_FILE: filePath },
      fetchManifest: async () => { throw new Error('local file should win over fetch'); },
    });
    assert.equal(svc.resolveManifestPath(), path.resolve(filePath));
    const result = await svc.checkForUpdate({
      deviceId: lowDevice, currentVersion: '1.1.0', channel: 'stable',
    });
    assert.equal(result.ok, true, result.detail);
    assert.equal(result.available, true);
    assert.equal(result.verified, true);
    assert.equal(result.manualConfirmationRequired, true);

    // Relative env path resolves against cwd, not a hardcoded location.
    const relative = serviceModule.resolveUnifiedUpdateManifestPath({
      cwd: dir, env: { KHY_UPDATE_MANIFEST_FILE: 'manifest.json' },
    });
    assert.equal(relative, path.resolve(dir, 'manifest.json'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const missing = await service({
    env: { KHY_UPDATE_MANIFEST_FILE: path.join(os.tmpdir(), 'khy-no-such-manifest.json') },
  }).checkForUpdate({ deviceId: lowDevice, currentVersion: '1.1.0', channel: 'stable' });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'manifest_read_failed');
  assert.equal(missing.verified, false);
  assert.equal(missing.manualConfirmationRequired, true);
});

test('service manual confirmation is always required across success and failure outcomes', async () => {
  const outcomes = [];
  outcomes.push(await service().checkForUpdate({ deviceId: lowDevice, currentVersion: '1.1.0', channel: 'stable' }));
  outcomes.push(await service().checkForUpdate({ deviceId: lowDevice, currentVersion: '1.2.0', channel: 'stable' }));
  outcomes.push(await service().checkForUpdate({ deviceId: lowDevice, currentVersion: '1.1.0', channel: 'preview' }));
  outcomes.push(await service({ fetchManifest: async () => ({}) }).checkForUpdate({ deviceId: lowDevice, currentVersion: '1.1.0', channel: 'stable' }));
  outcomes.push(await service({ fetchManifest: async () => fixture.manifests.mandatory }).checkForUpdate({
    deviceId: lowDevice, currentVersion: '1.1.0', channel: 'stable',
  }));
  for (const outcome of outcomes) {
    assert.equal(outcome.manualConfirmationRequired, true);
    assert.equal(Object.prototype.hasOwnProperty.call(outcome, 'applied'), false);
    assert.equal(typeof outcome.ok, 'boolean');
    assert.equal(typeof outcome.available, 'boolean');
    assert.equal(typeof outcome.verified, 'boolean');
  }
});
