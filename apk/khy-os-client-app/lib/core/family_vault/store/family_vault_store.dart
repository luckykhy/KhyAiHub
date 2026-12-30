import 'dart:convert';
import 'dart:math' as math;

import 'package:crypto/crypto.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';

import '../crypto/family_vault_crypto.dart';
import '../models/family_vault_models.dart';

const String familyVaultStorageKey = 'khy_family_vault_cache_v1';

class FamilyVaultStore {
  final Future<String?> Function() _read;
  final Future<void> Function(String) _write;

  Map<String, dynamic>? _wrap;
  final Map<String, FamilyVaultCiphertextRecord> _records = {};
  int _revision = 0;
  String _deviceId = '';
  String _recoveryCodeVerifier = '';

  FamilyVaultStore({
    Future<String?> Function()? read,
    Future<void> Function(String)? write,
  })  : _read = read ?? _secureRead,
        _write = write ?? _secureWrite;

  static const _storage = FlutterSecureStorage();

  static Future<String?> _secureRead() => _storage.read(key: familyVaultStorageKey);

  static Future<void> _secureWrite(String value) => _storage.write(key: familyVaultStorageKey, value: value);

  Future<void> load() async {
    final String? raw;
    try {
      raw = await _read();
    } catch (_) {
      return;
    }
    if (raw == null || raw.trim().isEmpty) return;
    try {
      final decoded = jsonDecode(raw);
      if (decoded is! Map || decoded['v'] != 1) return;
      final rawWrap = decoded['wrap'];
      _wrap = rawWrap is Map ? validateVaultWrap(Map<String, dynamic>.from(rawWrap)) : null;
      _revision = (decoded['revision'] as num?)?.toInt() ?? 0;
      _deviceId = decoded['deviceId']?.toString() ?? '';
      _recoveryCodeVerifier = decoded['recoveryCodeVerifier']?.toString() ?? '';
      final rawRecords = decoded['records'];
      _records.clear();
      if (rawRecords is Map) {
        for (final entry in rawRecords.entries) {
          if (entry.value is! Map) continue;
          final record = FamilyVaultCiphertextRecord.fromJson(Map<String, dynamic>.from(entry.value as Map));
          if (record.envelope != null) validateRecordEnvelope(record.envelope);
          _records['${record.kind}:${record.recordId}'] = record;
          if (record.changeRevision > _revision) _revision = record.changeRevision;
        }
      }
    } catch (_) {
      // A corrupt cache must not prevent the app from opening. The user can
      // recover from the server's ciphertext snapshot or recreate the vault.
      _wrap = null;
      _records.clear();
      _revision = 0;
    }
  }

  Map<String, dynamic>? get wrap => _wrap == null ? null : Map<String, dynamic>.from(_wrap!);

  String get familyId => _wrap?['familyId']?.toString() ?? '';

  int get revision => _revision;

  String get deviceId => _deviceId;

  String get recoveryCodeVerifier => _recoveryCodeVerifier;

  Future<void> setRecoveryCodeVerifier(String recoveryCode) async {
    _recoveryCodeVerifier = sha256.convert(utf8.encode(recoveryCode)).toString();
    await _persist();
  }

  void ensureDeviceId() {
    if (_deviceId.isEmpty) {
      _deviceId = _uuid();
    }
  }

  Future<void> setWrap(Map<String, dynamic> value) async {
    final validated = validateVaultWrap(value);
    _wrap = validated;
    await _persist();
  }

  List<FamilyVaultCiphertextRecord> listRecords({String? kind}) {
    final values = _records.values.where((record) => kind == null || record.kind == kind);
    return values.toList(growable: false)..sort((a, b) => a.recordId.compareTo(b.recordId));
  }

  FamilyVaultCiphertextRecord? getRecord(String kind, String recordId) => _records['$kind:$recordId'];

  Future<bool> putRecord(FamilyVaultCiphertextRecord record) async {
    if (record.kind != 'profile' && record.kind != 'key') {
      throw const FamilyVaultException(FamilyVaultErrorCode.invalidSchema, 'Invalid record kind', 'kind');
    }
    if (record.envelope != null) {
      final envelope = validateRecordEnvelope(record.envelope);
      if (envelope['familyId'] != familyId || envelope['kind'] != record.kind || envelope['recordId'] != record.recordId ||
          envelope['revision'] != record.revision || envelope['keyVersion'] != record.keyVersion) {
        throw const FamilyVaultException(FamilyVaultErrorCode.contextMismatch, 'Record metadata does not match its envelope', 'record');
      }
      record = FamilyVaultCiphertextRecord(
        kind: record.kind,
        recordId: record.recordId,
        revision: record.revision,
        changeRevision: record.changeRevision,
        keyVersion: record.keyVersion,
        deleted: record.deleted,
        envelope: envelope,
        updatedAt: record.updatedAt,
      );
    } else if (!record.deleted) {
      throw const FamilyVaultException(FamilyVaultErrorCode.invalidEnvelope, 'Live records require an envelope', 'envelope');
    }
    final key = '${record.kind}:${record.recordId}';
    final previous = _records[key];
    if (previous != null && previous.revision > record.revision) return false;
    _records[key] = record;
    if (record.changeRevision > _revision) _revision = record.changeRevision;
    await _persist();
    return true;
  }

  Future<void> replaceFromRemote(Map<String, dynamic> snapshot) async {
    if (snapshot['v'] != 1 || snapshot['records'] is! Map) return;
    final nextWrap = snapshot['wrap'];
    final validatedWrap = nextWrap is Map ? validateVaultWrap(Map<String, dynamic>.from(nextWrap)) : null;
    final snapshotFamilyId = snapshot['familyId']?.toString() ?? '';
    if (validatedWrap != null && snapshotFamilyId.isNotEmpty && validatedWrap['familyId'] != snapshotFamilyId) {
      throw const FamilyVaultException(FamilyVaultErrorCode.contextMismatch, 'Remote snapshot familyId mismatch', 'snapshot.familyId');
    }
    final nextRecords = <String, FamilyVaultCiphertextRecord>{};
    for (final value in (snapshot['records'] as Map).values) {
      if (value is! Map) continue;
      final record = FamilyVaultCiphertextRecord.fromJson(Map<String, dynamic>.from(value));
      if (record.envelope != null) validateRecordEnvelope(record.envelope);
      nextRecords['${record.kind}:${record.recordId}'] = record;
    }
    _wrap = validatedWrap;
    _records
      ..clear()
      ..addAll(nextRecords);
    _revision = (snapshot['revision'] as num?)?.toInt() ?? 0;
    await _persist();
  }

  Map<String, dynamic> snapshot() => {
        'v': 1,
        'familyId': familyId,
        'revision': _revision,
        'deviceId': _deviceId,
        'recoveryCodeVerifier': _recoveryCodeVerifier,
        'wrap': _wrap,
        'records': {for (final entry in _records.entries) entry.key: entry.value.toJson()},
      };

  Future<void> _persist() async {
    await _write(jsonEncode(snapshot()));
  }
}

String _uuid() {
  final random = math.Random.secure();
  final bytes = List<int>.generate(16, (_) => random.nextInt(256));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  final hex = bytes.map((value) => value.toRadixString(16).padLeft(2, '0')).join();
  return '${hex.substring(0, 8)}-${hex.substring(8, 12)}-${hex.substring(12, 16)}-${hex.substring(16, 20)}-${hex.substring(20)}';
}
