import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/family_vault/crypto/family_vault_crypto.dart';
import 'package:khy_os_client/core/family_vault/models/family_vault_models.dart';
import 'package:khy_os_client/core/family_vault/profile/family_vault_runtime.dart';
import 'package:khy_os_client/core/family_vault/store/family_vault_store.dart';
import 'package:khy_os_client/core/family_vault/sync/family_vault_sync_client.dart';

class _MemoryStore {
  String? raw;
  String activeProfileId = '';
}

class _FakeProbe implements RemoteVaultStatusProbe {
  TrustedNodeVaultStatus status;
  _FakeProbe(this.status);

  @override
  Future<TrustedNodeVaultStatus> probe(String deviceId) async => status;
}

Future<FamilyVaultRuntime> _unlockedRuntime(_MemoryStore memory, {RemoteVaultGate? gate}) async {
  final runtime = FamilyVaultRuntime(
    store: FamilyVaultStore(read: () async => memory.raw, write: (value) async { memory.raw = value; }),
    loadActiveProfileId: () async => memory.activeProfileId,
    saveActiveProfileId: (value) async { memory.activeProfileId = value; },
    remoteGate: gate,
  );
  await runtime.create(passphrase: 'correct horse battery staple');
  return runtime;
}

void main() {
  test('profile activation is device-local and survives lock/unlock', () async {
    final memory = _MemoryStore();
    final runtime = await _unlockedRuntime(memory);
    final first = FamilyProfile(profileId: 'profile-a', displayName: 'Ada');
    final second = FamilyProfile(profileId: 'profile-b', displayName: 'Bob');
    await runtime.saveProfile(first);
    await runtime.saveProfile(second);
    await runtime.setActiveProfile('profile-b');

    expect(runtime.activeProfileId, 'profile-b');
    expect(runtime.listProfiles().map((profile) => profile.profileId), containsAll(['profile-a', 'profile-b']));
    expect(memory.raw, isNot(contains('activeProfileId')));

    await runtime.lock();
    expect(runtime.locked, true);
    expect(runtime.listProfiles, throwsA(isA<FamilyVaultException>()));

    await runtime.unlock(passphrase: 'correct horse battery staple');
    expect(runtime.activeProfileId, 'profile-b');
    expect(runtime.getProfile('profile-b')?.displayName, 'Bob');

    final restored = FamilyVaultRuntime(
      store: FamilyVaultStore(read: () async => memory.raw, write: (value) async { memory.raw = value; }),
      loadActiveProfileId: () async => memory.activeProfileId,
      saveActiveProfileId: (value) async { memory.activeProfileId = value; },
    );
    await restored.unlock(passphrase: 'correct horse battery staple');
    expect(restored.activeProfileId, 'profile-b');
    expect(restored.getProfile('profile-b')?.displayName, 'Bob');
  });

  test('standalone resolves only the active profile binding and redacts secrets', () async {
    final memory = _MemoryStore();
    final runtime = await _unlockedRuntime(memory);
    const secret = 'sk-family-secret-do-not-log';
    final key = FamilyKeyRecord(
      keyId: 'key-a',
      provider: 'provider-a',
      endpoint: 'https://api.example.com/v1',
      secret: FamilyKeySecret(secret),
    );
    await runtime.saveKey(key);
    await runtime.saveProfile(FamilyProfile(
      profileId: 'profile-a',
      displayName: 'Ada',
      provider: 'provider-a',
      endpoint: 'https://api.example.com/v1',
      defaultModel: 'model-a',
      keyBindings: const [FamilyKeyBinding(bindingId: 'binding-a', keyId: 'key-a')],
    ));
    await runtime.setActiveProfile('profile-a');

    final credential = await runtime.resolveStandaloneCredential();
    expect(credential.secret, secret);
    expect(credential.profileId, 'profile-a');
    expect(credential.toString(), isNot(contains(secret)));
    expect(key.toString(), isNot(contains(secret)));
    expect(key.secret.toString(), isNot(contains(secret)));
    expect(runtime.listKeys().single, isNot(contains('secret')));
    expect(memory.raw, isNot(contains(secret)));
    expect(memory.raw, contains('wrappedDek'));
  });

  test('switching profiles changes the resolved family key', () async {
    final memory = _MemoryStore();
    final runtime = await _unlockedRuntime(memory);
    await runtime.saveKey(FamilyKeyRecord(keyId: 'key-a', secret: FamilyKeySecret('secret-a')));
    await runtime.saveKey(FamilyKeyRecord(keyId: 'key-b', secret: FamilyKeySecret('secret-b')));
    await runtime.saveProfile(FamilyProfile(
      profileId: 'profile-a',
      displayName: 'Ada',
      keyBindings: const [FamilyKeyBinding(bindingId: 'binding-a', keyId: 'key-a')],
    ));
    await runtime.saveProfile(FamilyProfile(
      profileId: 'profile-b',
      displayName: 'Bob',
      keyBindings: const [FamilyKeyBinding(bindingId: 'binding-b', keyId: 'key-b')],
    ));
    await runtime.setActiveProfile('profile-a');
    expect((await runtime.resolveStandaloneCredential()).secret, 'secret-a');
    await runtime.setActiveProfile('profile-b');
    expect((await runtime.resolveStandaloneCredential()).secret, 'secret-b');
  });

  test('budget thresholds are warn-only', () {
    const budget = FamilyDailyBudget(totalTokens: 100, costMicroUsd: 1000, requestCount: 2);
    expect(const FamilyBudgetUsage(totalTokens: 79, costMicroUsd: 799, requestCount: 1).warnings(budget), isEmpty);
    final warnings = const FamilyBudgetUsage(totalTokens: 80, costMicroUsd: 800, requestCount: 2).warnings(budget);
    expect(warnings.map((warning) => warning.kind), [
      FamilyBudgetWarningKind.tokens,
      FamilyBudgetWarningKind.cost,
      FamilyBudgetWarningKind.requests,
    ]);
    // There is deliberately no enforce()/deny path: reaching a ceiling only
    // produces warnings for the caller to surface.
  });

  test('budget json uses the Node-compatible daily shape', () {
    const budget = FamilyDailyBudget(totalTokens: 100, costMicroUsd: 1000, requestCount: 2);
    expect(budget.toJson(), {
      'daily': {'tokens': 100, 'costMicroUsd': 1000, 'requests': 2},
      'warnRatio': 0.8,
    });
    final restored = FamilyDailyBudget.fromJson(budget.toJson());
    expect(restored.totalTokens, 100);
    expect(restored.requestCount, 2);
  });

  test('remote gate rejects offline, locked and unpaired nodes', () async {
    final trusted = _FakeProbe(const TrustedNodeVaultStatus(
      deviceId: 'node-a',
      online: true,
      locked: false,
      executorReady: true,
      lastSeenAt: 1,
    ));
    final gate = RemoteVaultGate(probe: trusted, isTrustedDevice: (id) => id == 'node-a');
    await expectLater(gate.assertReady('node-a'), completes);
    await expectLater(
      gate.assertReady('node-b'),
      throwsA(isA<RemoteVaultReadyException>().having((e) => e.reason, 'reason', RemoteVaultDenyReason.unpaired)),
    );

    trusted.status = const TrustedNodeVaultStatus(
      deviceId: 'node-a',
      online: false,
      locked: false,
      executorReady: true,
      lastSeenAt: 1,
    );
    await expectLater(
      gate.assertReady('node-a'),
      throwsA(isA<RemoteVaultReadyException>().having((e) => e.reason, 'reason', RemoteVaultDenyReason.offline)),
    );

    trusted.status = const TrustedNodeVaultStatus(
      deviceId: 'node-a',
      online: true,
      locked: true,
      executorReady: true,
      lastSeenAt: 1,
    );
    await expectLater(
      gate.assertReady('node-a'),
      throwsA(isA<RemoteVaultReadyException>().having((e) => e.reason, 'reason', RemoteVaultDenyReason.locked)),
    );
  });

  test('remote gate fails closed when no probe is configured', () async {
    final gate = RemoteVaultGate(probe: null, isTrustedDevice: (_) => true);
    await expectLater(
      gate.assertReady('node-a'),
      throwsA(isA<RemoteVaultReadyException>().having((e) => e.reason, 'reason', RemoteVaultDenyReason.missingProbe)),
    );
  });

  test('ciphertext-only store never contains the profile/key plaintext', () async {
    final memory = _MemoryStore();
    final runtime = await _unlockedRuntime(memory);
    await runtime.saveProfile(const FamilyProfile(profileId: 'profile-a', displayName: 'Ada'));
    final key = FamilyKeyRecord(
      keyId: 'key-a',
      secret: FamilyKeySecret('sk-family-secret-do-not-log'),
    );
    await runtime.saveKey(key);
    final decoded = jsonDecode(memory.raw!) as Map<String, dynamic>;
    expect(decoded['wrap'], isNotNull);
    expect(memory.raw, contains('wrappedDek'));
    expect(memory.raw, isNot(contains('sk-family-secret-do-not-log')));
    expect(memory.raw, isNot(contains('correct horse battery staple')));
    await runtime.lock();
    expect(key.secret.bytes.every((byte) => byte == 0), true);
  });
}
