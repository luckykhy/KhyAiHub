import 'dart:convert';
import 'dart:typed_data';

import 'package:uuid/uuid.dart';

import '../../config/app_config.dart';
import '../crypto/family_vault_crypto.dart';
import '../models/family_vault_models.dart';
import '../store/family_vault_store.dart';
import '../sync/family_vault_sync_client.dart';

class FamilyStandaloneCredential {
  final String profileId;
  final String keyId;
  final String provider;
  final String endpoint;
  final String model;
  final String _secret;

  FamilyStandaloneCredential({
    required this.profileId,
    required this.keyId,
    required this.provider,
    required this.endpoint,
    required this.model,
    required String secret,
  }) : _secret = secret;

  String get secret => _secret;

  @override
  String toString() => 'FamilyStandaloneCredential(profileId: $profileId, keyId: $keyId)';
}

/// The only component that holds decrypted family material. Persistence is
/// delegated to the ciphertext-only store; locking clears every mutable secret.
class FamilyVaultRuntime {
  final FamilyVaultStore store;
  FamilyVaultSyncClient? syncClient;
  RemoteVaultGate? remoteGate;
  final Future<String> Function() _loadActiveProfileId;
  final Future<void> Function(String) _saveActiveProfileId;

  Uint8List? _masterKey;
  final Map<String, FamilyProfile> _profiles = {};
  final Map<String, FamilyKeyRecord> _keys = {};
  final Map<String, FamilyVaultCiphertextRecord> _pendingRecords = {};

  FamilyVaultRuntime({
    required this.store,
    this.syncClient,
    this.remoteGate,
    Future<String> Function()? loadActiveProfileId,
    Future<void> Function(String)? saveActiveProfileId,
  })  : _loadActiveProfileId = loadActiveProfileId ?? _defaultLoadActiveProfileId,
        _saveActiveProfileId = saveActiveProfileId ?? _defaultSaveActiveProfileId;

  static final FamilyVaultRuntime instance = FamilyVaultRuntime(store: FamilyVaultStore());

  bool _initialized = false;

  /// Bind the currently paired backend. The gate remains fail-closed until a
  /// probe and trusted device id are both present.
  void configureRemote({
    FamilyVaultSyncClient? client,
    RemoteVaultGate? gate,
  }) {
    syncClient = client;
    remoteGate = gate;
  }

  Future<void> initialize() async {
    if (_initialized) return;
    await store.load();
    store.ensureDeviceId();
    await _reloadActiveProfileId();
    _initialized = true;
  }

  bool get locked => _masterKey == null;

  String get familyId => store.familyId;

  String get activeProfileId => _activeProfileId;
  String _activeProfileId = '';

  Future<FamilyVaultStatus> status() async {
    await initialize();
    return FamilyVaultStatus(
      configured: store.wrap != null,
      locked: locked,
      familyId: familyId,
      revision: store.revision,
      activeProfileId: _activeProfileId,
      profileCount: _profiles.length,
      pendingRecords: _pendingRecords.length,
    );
  }

  Future<Map<String, dynamic>> create({required String passphrase}) async {
    await initialize();
    if (store.wrap != null) throw const FamilyVaultException(FamilyVaultErrorCode.invalidSchema, '家庭保险库已存在');
    final created = createFamilyVault(passphrase: passphrase);
    final masterKey = created['masterKey'] as Uint8List;
    try {
      await store.setWrap(Map<String, dynamic>.from(created['wrap'] as Map));
      await store.setRecoveryCodeVerifier(created['recoveryCode'] as String);
      await _activate(masterKey, created['familyId'] as String);
      return {
        'familyId': created['familyId'],
        'recoveryCode': created['recoveryCode'],
        'status': (await status()).toJson(),
      };
    } finally {
      zeroBytes(masterKey);
    }
  }

  Future<FamilyVaultStatus> unlock({required String passphrase}) async {
    await initialize();
    final wrap = store.wrap;
    if (wrap == null) throw const FamilyVaultException(FamilyVaultErrorCode.invalidSchema, '家庭保险库尚未创建');
    final unlocked = unwrapFamilyVault(wrap: wrap, passphrase: passphrase);
    final key = unlocked['masterKey'] as Uint8List;
    try {
      await _activate(key, unlocked['familyId'] as String);
      return await status();
    } finally {
      zeroBytes(key);
    }
  }

  Future<Map<String, dynamic>> recover({required String recoveryCode}) async {
    await initialize();
    final wrap = store.wrap;
    if (wrap == null) throw const FamilyVaultException(FamilyVaultErrorCode.invalidSchema, '家庭保险库尚未创建');
    final recovered = recoverFamilyVault(wrap: wrap, recoveryCode: recoveryCode);
    final key = recovered['masterKey'] as Uint8List;
    try {
      await store.setWrap(Map<String, dynamic>.from(recovered['newWrap'] as Map));
      await store.setRecoveryCodeVerifier(recovered['newRecoveryCode'] as String);
      if (syncClient != null) {
        await syncClient!.updateVault(familyId, {
          'wrap': store.wrap,
          'recoveryCodeVerifier': store.recoveryCodeVerifier,
        });
      }
      await _activate(key, recovered['familyId'] as String);
      return {
        'familyId': recovered['familyId'],
        'newRecoveryCode': recovered['newRecoveryCode'],
        'status': (await status()).toJson(),
      };
    } finally {
      zeroBytes(key);
    }
  }

  Future<Map<String, dynamic>> registerCloud({String name = 'Family Vault', String timezone = 'Asia/Shanghai'}) async {
    final client = syncClient;
    if (client == null) throw const FamilyVaultException(FamilyVaultErrorCode.invalidSchema, '家庭保险库同步未配置');
    if (store.wrap == null) throw const FamilyVaultException(FamilyVaultErrorCode.invalidSchema, '家庭保险库尚未创建');
    return client.createVault(
      name: name,
      timezone: timezone,
      wrap: Map<String, dynamic>.from(store.wrap!),
      recoveryCodeVerifier: store.recoveryCodeVerifier,
    );
  }

  Future<Map<String, dynamic>> joinCloud({
    required String familyId,
    required String recoveryCode,
    String? passphrase,
    String deviceName = 'New device',
  }) async {
    final client = syncClient;
    if (client == null) throw const FamilyVaultException(FamilyVaultErrorCode.invalidSchema, '家庭保险库同步未配置');
    await client.joinDevice(familyId, recoveryCode, deviceName);
    final bootstrap = await client.bootstrap(familyId, sinceRevision: 0);
    final wrap = bootstrap['wrap'];
    if (wrap is! Map) throw const FamilyVaultException(FamilyVaultErrorCode.invalidEnvelope, '家庭保险库 wrap 缺失');
    final recovered = recoverFamilyVault(wrap: wrap, recoveryCode: recoveryCode);
    final masterKey = recovered['masterKey'] as Uint8List;
    var newWrap = Map<String, dynamic>.from(recovered['newWrap'] as Map);
    try {
      if (passphrase != null && passphrase.isNotEmpty) {
        newWrap = Map<String, dynamic>.from(rotateFamilyVaultPassphrase(
          wrap: newWrap,
          masterKey: masterKey,
          newPassphrase: passphrase,
        )['newWrap'] as Map);
      }
      final rawRecords = bootstrap['records'];
      final records = rawRecords is List
          ? <String, dynamic>{for (final item in rawRecords.whereType<Map>()) '${item['kind']}:${item['recordId']}': item}
          : rawRecords is Map ? Map<String, dynamic>.from(rawRecords) : <String, dynamic>{};
      await store.replaceFromRemote({
        'v': 1,
        'familyId': familyId,
        'revision': (bootstrap['revision'] as num?)?.toInt() ?? 0,
        'wrap': newWrap,
        'records': records,
      });
      await store.setRecoveryCodeVerifier(recovered['newRecoveryCode'] as String);
      await client.updateVault(familyId, {
        'wrap': newWrap,
        'recoveryCodeVerifier': store.recoveryCodeVerifier,
      });
      await _activate(masterKey, familyId);
      return {
        'familyId': familyId,
        'recoveryCode': recovered['newRecoveryCode'],
        'status': (await status()).toJson(),
      };
    } finally {
      zeroBytes(masterKey);
    }
  }

  Future<void> _activate(Uint8List masterKey, String familyId) {
    _profiles.clear();
    _keys.clear();
    for (final record in store.listRecords()) {
      if (record.deleted || record.envelope == null) continue;
      final plaintext = openFamilyVaultRecord(
        masterKey: masterKey,
        familyId: familyId,
        kind: record.kind,
        recordId: record.recordId,
        revision: record.revision,
        keyVersion: record.keyVersion,
        envelope: record.envelope,
      );
      if (record.kind == 'profile' && plaintext is Map) {
        _profiles[record.recordId] = FamilyProfile.fromJson(Map<String, dynamic>.from(plaintext));
      } else if (record.kind == 'key' && plaintext is Map) {
        final key = FamilyKeyRecord.fromJson(Map<String, dynamic>.from(plaintext));
        _keys[record.recordId] = key;
      }
    }
    final previousKey = _masterKey;
    _masterKey = Uint8List.fromList(masterKey);
    if (previousKey != null) zeroBytes(previousKey);
    return _reloadActiveProfileId();
  }

  Future<void> lock() async {
    final key = _masterKey;
    if (key != null) zeroBytes(key);
    _masterKey = null;
    for (final record in _keys.values) {
      record.secret.clear();
    }
    _profiles.clear();
    _keys.clear();
  }

  List<FamilyProfile> listProfiles() {
    _assertUnlocked();
    return _profiles.values.toList(growable: false)..sort((a, b) => a.displayName.compareTo(b.displayName));
  }

  FamilyProfile? getProfile(String profileId) {
    _assertUnlocked();
    return _profiles[profileId];
  }

  Future<FamilyProfile> saveProfile(FamilyProfile profile) async {
    _assertUnlocked();
    final previous = store.getRecord('profile', profile.profileId);
    final revision = (previous?.revision ?? 0) + 1;
    final changeRevision = store.revision + 1;
    final envelope = sealFamilyVaultRecord(
      masterKey: _masterKey!,
      familyId: familyId,
      kind: 'profile',
      recordId: profile.profileId,
      revision: revision,
      keyVersion: 1,
      plaintext: profile.toJson(),
    );
    final record = FamilyVaultCiphertextRecord(
      kind: 'profile',
      recordId: profile.profileId,
      revision: revision,
      changeRevision: changeRevision,
      keyVersion: 1,
      envelope: envelope,
      updatedAt: DateTime.now().millisecondsSinceEpoch,
    );
    await store.putRecord(record);
    _profiles[profile.profileId] = profile;
    _pendingRecords['profile:${profile.profileId}'] = record;
    return profile;
  }

  Future<FamilyKeyRecord> saveKey(FamilyKeyRecord key) async {
    _assertUnlocked();
    final previous = store.getRecord('key', key.keyId);
    final revision = (previous?.revision ?? 0) + 1;
    final changeRevision = store.revision + 1;
    final envelope = sealFamilyVaultRecord(
      masterKey: _masterKey!,
      familyId: familyId,
      kind: 'key',
      recordId: key.keyId,
      revision: revision,
      keyVersion: 1,
      plaintext: key.toJson(),
    );
    final record = FamilyVaultCiphertextRecord(
      kind: 'key',
      recordId: key.keyId,
      revision: revision,
      changeRevision: changeRevision,
      keyVersion: 1,
      envelope: envelope,
      updatedAt: DateTime.now().millisecondsSinceEpoch,
    );
    await store.putRecord(record);
    _keys[key.keyId] = key;
    _pendingRecords['key:${key.keyId}'] = record;
    return key;
  }

  List<Map<String, dynamic>> listKeys() {
    _assertUnlocked();
    return _keys.values.map((key) => key.toPublicJson()).toList(growable: false)
      ..sort((a, b) => '${a['keyId']}'.compareTo('${b['keyId']}'));
  }

  Future<void> setActiveProfile(String profileId) async {
    _assertUnlocked();
    if (!_profiles.containsKey(profileId)) {
      throw const FamilyVaultException(FamilyVaultErrorCode.invalidSchema, '未知的家庭 Profile', 'profileId');
    }
    await _saveActiveProfileId(profileId);
    _activeProfileId = profileId;
  }

  Future<FamilyStandaloneCredential> resolveStandaloneCredential({String? profileId}) async {
    _assertUnlocked();
    final id = profileId ?? _activeProfileId;
    final profile = _profiles[id];
    if (profile == null) throw const FamilyVaultException(FamilyVaultErrorCode.invalidSchema, '未激活家庭 Profile', 'profileId');
    final bindings = profile.keyBindings.where((binding) => binding.enabled).toList()
      ..sort((a, b) => b.priority.compareTo(a.priority));
    for (final binding in bindings) {
      final key = _keys[binding.keyId];
      if (key == null) continue;
      return FamilyStandaloneCredential(
        profileId: profile.profileId,
        keyId: key.keyId,
        provider: key.provider.isNotEmpty ? key.provider : profile.provider,
        endpoint: key.endpoint.isNotEmpty ? key.endpoint : profile.endpoint,
        model: profile.defaultModel,
        secret: key.secret.asString(),
      );
    }
    throw const FamilyVaultException(FamilyVaultErrorCode.invalidSchema, '家庭 Profile 没有可用 Key', 'keyBindings');
  }

  Future<TrustedNodeVaultStatus> assertRemoteNodeReady(String deviceId) async {
    final gate = remoteGate;
    if (gate == null) {
      throw const RemoteVaultReadyException(RemoteVaultDenyReason.missingProbe, '可信节点未连接');
    }
    return gate.assertReady(deviceId);
  }

  Future<FamilyVaultStatus> sync() async {
    _assertUnlocked();
    final client = syncClient;
    if (client == null) throw const FamilyVaultException(FamilyVaultErrorCode.invalidSchema, '家庭保险库同步未配置');
    final bootstrap = await client.bootstrap(familyId, sinceRevision: store.revision);
    final rawRecords = bootstrap['records'];
    final remoteRecords = rawRecords is List
        ? rawRecords.whereType<Map>().map((item) => FamilyVaultCiphertextRecord.fromJson(Map<String, dynamic>.from(item))).toList()
        : rawRecords is Map
            ? rawRecords.values.whereType<Map>().map((item) => FamilyVaultCiphertextRecord.fromJson(Map<String, dynamic>.from(item))).toList()
            : <FamilyVaultCiphertextRecord>[];
    final remoteMap = {for (final record in remoteRecords) '${record.kind}:${record.recordId}': record};
    final merged = <String, FamilyVaultCiphertextRecord>{...remoteMap};
    for (final record in store.listRecords()) {
      final key = '${record.kind}:${record.recordId}';
      final current = merged[key];
      if (current == null || record.revision >= current.revision) merged[key] = record;
    }
    for (final record in _pendingRecords.values) {
      final key = '${record.kind}:${record.recordId}';
      final current = merged[key];
      if (current == null || record.revision >= current.revision) merged[key] = record;
    }
    var revision = (bootstrap['revision'] as num?)?.toInt() ?? store.revision;
    for (final record in merged.values) {
      if (record.changeRevision > revision) revision = record.changeRevision;
    }
    await store.replaceFromRemote({
      'v': 1,
      'familyId': familyId,
      'revision': revision,
      'wrap': bootstrap['wrap'] ?? store.wrap,
      'records': {for (final entry in merged.entries) entry.key: entry.value.toJson()},
    });
    await _activate(_masterKey!, familyId);

    for (final record in _pendingRecords.values.toList()) {
      final key = '${record.kind}:${record.recordId}';
      final remoteRecord = remoteMap[key];
      if (remoteRecord != null && remoteRecord.revision == record.revision) {
        if (jsonEncode(remoteRecord.envelope) != jsonEncode(record.envelope)) {
          throw const FamilyVaultException(FamilyVaultErrorCode.contextMismatch, '家庭保险库版本冲突', 'revision');
        }
        _pendingRecords.remove(key);
        continue;
      }
      final saved = await client.putRecord(
        familyId,
        record.kind,
        record.recordId,
        record.toJson(),
        remoteRecord?.revision ?? 0,
      );
      final savedRecord = FamilyVaultCiphertextRecord.fromJson(saved);
      if (savedRecord.envelope != null) {
        await store.putRecord(savedRecord);
        _pendingRecords.remove(key);
      }
    }
    return status();
  }

  Future<FamilyBudgetUsage> todayUsage(String profileId) async {
    final client = syncClient;
    if (client == null) return const FamilyBudgetUsage();
    final data = await client.profileToday(familyId, profileId);
    final usage = data['usage'] is Map ? data['usage'] as Map : data;
    return FamilyBudgetUsage(
      totalTokens: (usage['totalTokens'] as num?)?.toInt() ?? 0,
      costMicroUsd: (usage['costMicroUsd'] as num?)?.toInt() ?? 0,
      requestCount: (usage['requestCount'] as num?)?.toInt() ?? 0,
    );
  }

  Future<void> flushUsage(List<Map<String, dynamic>> events) async {
    final client = syncClient;
    if (client == null) throw const FamilyVaultException(FamilyVaultErrorCode.invalidSchema, '家庭用量同步未配置');
    await client.postUsageBatch(familyId, events);
  }

  static String newProfileId() => 'profile_${const Uuid().v4()}';
  static String newKeyId() => 'key_${const Uuid().v4()}';
  static String newBindingId() => 'binding_${const Uuid().v4()}';

  Future<void> _reloadActiveProfileId() async {
    _activeProfileId = await _loadActiveProfileId();
    if (_activeProfileId.isNotEmpty && !locked && !_profiles.containsKey(_activeProfileId)) {
      _activeProfileId = '';
    }
  }

  void _assertUnlocked() {
    if (locked) throw const FamilyVaultException(FamilyVaultErrorCode.authFailed, '家庭保险库已锁定');
  }

  static Future<String> _defaultLoadActiveProfileId() async => (await AppConfig.load()).activeProfileId;
  static Future<void> _defaultSaveActiveProfileId(String value) => AppConfig.save(activeProfileId: value);
}
