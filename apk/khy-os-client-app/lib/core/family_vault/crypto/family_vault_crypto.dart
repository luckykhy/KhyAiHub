import 'dart:convert';
import 'dart:math' as math;
import 'dart:typed_data';

import 'package:pointycastle/block/aes.dart';
import 'package:pointycastle/block/modes/gcm.dart';
import 'package:pointycastle/key_derivators/scrypt.dart';
import 'package:pointycastle/pointycastle.dart';

/// Wire constants mirrored from core/runtime/node/backend/src/services/familyVaultProtocol.js.
const int familyVaultProtocolVersion = 1;
const String familyVaultAlgorithm = 'AES-256-GCM';
const String familyVaultKdf = 'scrypt';
const int familyVaultKeyBytes = 32;
const int familyVaultSaltBytes = 16;
const int familyVaultIvBytes = 12;
const int familyVaultTagBytes = 16;
const int familyVaultMaxCiphertextBytes = 1024 * 1024;

const Map<String, int> defaultFamilyVaultKdfParams = {
  'N': 16384,
  'r': 8,
  'p': 1,
  'keylen': 32,
};

enum FamilyVaultErrorCode {
  unknownVersion,
  unsupportedAlgorithm,
  unsupportedKdf,
  invalidKdfParams,
  invalidEnvelope,
  invalidSchema,
  invalidPlaintext,
  invalidPassphrase,
  invalidRecoveryCode,
  invalidMasterKey,
  contextMismatch,
  authFailed,
  secretFieldForbidden,
}

/// Secret-free exception type. Never put ciphertext, plaintext, passphrases or
/// recovery codes in [message] or [details].
class FamilyVaultException implements Exception {
  final FamilyVaultErrorCode code;
  final String message;
  final String? field;

  const FamilyVaultException(this.code, this.message, [this.field]);

  @override
  String toString() => 'FamilyVaultException(${code.name}): $message';
}

Never _fail(FamilyVaultErrorCode code, String message, [String? field]) {
  throw FamilyVaultException(code, message, field);
}

Uint8List _copy(Uint8List source) => Uint8List.fromList(source);

/// Best-effort zeroization. Dart does not guarantee that every copy made by a
/// VM or plugin is collected, so callers must still avoid persisting secrets.
void zeroBytes(Uint8List bytes) {
  if (bytes.isNotEmpty) bytes.fillRange(0, bytes.length, 0);
}

Map<String, int> validateKdfParams(Object? value) {
  if (value is! Map) {
    _fail(FamilyVaultErrorCode.invalidKdfParams, 'kdfParams must be an object', 'kdfParams');
  }
  final Map<String, int?> params;
  try {
    params = Map<String, int?>.from(value);
  } catch (_) {
    _fail(FamilyVaultErrorCode.invalidKdfParams, 'kdfParams must contain integer fields', 'kdfParams');
  }
  const required = ['N', 'r', 'p', 'keylen'];
  if (params.length != required.length || required.any((k) => params[k] == null)) {
    _fail(FamilyVaultErrorCode.invalidKdfParams, 'kdfParams has invalid fields', 'kdfParams');
  }
  final n = params['N']!;
  final r = params['r']!;
  final p = params['p']!;
  final keylen = params['keylen']!;
  final powerOfTwo = n > 0 && (n & (n - 1)) == 0;
  final memory = 128 * r * (n + p + 2);
  if (n < 1024 || n > 65536 || !powerOfTwo || r < 1 || r > 16 || p < 1 || p > 8 || keylen != 32 || memory > 128 * 1024 * 1024) {
    _fail(FamilyVaultErrorCode.invalidKdfParams, 'kdfParams exceed protocol limits', 'kdfParams');
  }
  return {for (final key in required) key: params[key]!};
}

Uint8List decodeFamilyVaultBase64(Object? value, String field, {int? expectedBytes, int? maxBytes}) {
  if (value is! String || value.length < 4 || value.length > (maxBytes ?? expectedBytes ?? 4096) * 2) {
    _fail(FamilyVaultErrorCode.invalidEnvelope, 'Invalid base64 field', field);
  }
  final Uint8List bytes;
  try {
    bytes = base64.decode(value);
  } on FormatException {
    _fail(FamilyVaultErrorCode.invalidEnvelope, 'Invalid base64 field', field);
  }
  if (base64.encode(bytes) != value) {
    _fail(FamilyVaultErrorCode.invalidEnvelope, 'Base64 field is not canonical', field);
  }
  if (expectedBytes != null && bytes.length != expectedBytes) {
    _fail(FamilyVaultErrorCode.invalidEnvelope, 'Unexpected decoded length', field);
  }
  if (maxBytes != null && (bytes.isEmpty || bytes.length > maxBytes)) {
    _fail(FamilyVaultErrorCode.invalidEnvelope, 'Decoded field is out of bounds', field);
  }
  return bytes;
}

Uint8List _deriveKek(Uint8List secret, Uint8List salt, Map<String, int> params) {
  final scrypt = Scrypt()
    ..init(ScryptParameters(
      params['N']!,
      params['r']!,
      params['p']!,
      params['keylen']!,
      salt,
    ));
  final out = Uint8List(params['keylen']!);
  scrypt.deriveKey(secret, 0, out, 0);
  return out;
}

Uint8List _aesGcmEncrypt(Uint8List key, Uint8List iv, Uint8List plaintext, Uint8List aad) {
  final cipher = GCMBlockCipher(AESEngine());
  cipher.init(true, AEADParameters(KeyParameter(key), 128, iv, aad));
  return _copy(cipher.process(plaintext));
}

Uint8List _aesGcmDecrypt(Uint8List key, Uint8List iv, Uint8List tag, Uint8List ciphertext, Uint8List aad) {
  try {
    final cipher = GCMBlockCipher(AESEngine());
    cipher.init(false, AEADParameters(KeyParameter(key), 128, iv, aad));
    final sealed = Uint8List(ciphertext.length + tag.length)
      ..setRange(0, ciphertext.length, ciphertext)
      ..setRange(ciphertext.length, ciphertext.length + tag.length, tag);
    return _copy(cipher.process(sealed));
  } on ArgumentError {
    _fail(FamilyVaultErrorCode.authFailed, 'Vault authentication failed');
  } on InvalidCipherTextException {
    _fail(FamilyVaultErrorCode.authFailed, 'Vault authentication failed');
  }
}

String recordAad({
  required String familyId,
  required String kind,
  required String recordId,
  required int revision,
  required int keyVersion,
  required String purpose,
}) {
  if (purpose != 'dek' && purpose != 'data') {
    _fail(FamilyVaultErrorCode.invalidSchema, 'Invalid AAD purpose', 'purpose');
  }
  return 'khy-family-vault-record:v1:$purpose:${jsonEncode([familyId, kind, recordId, revision, keyVersion])}';
}

String wrapAad(String familyId, String purpose) {
  if (purpose != 'passphrase' && purpose != 'recovery') {
    _fail(FamilyVaultErrorCode.invalidSchema, 'Invalid wrap purpose', 'purpose');
  }
  return 'khy-family-vault-$purpose:v1:$familyId';
}

/// Deterministic JSON encoding used by Node's canonicalJson: object keys are
/// sorted recursively; arrays retain order; no insignificant whitespace.
String canonicalFamilyVaultJson(Object? value) {
  final seen = <Object>{};
  String encode(Object? node, String path) {
    if (node == null) return 'null';
    if (node is String || node is bool) return jsonEncode(node);
    if (node is num) {
      if (!node.isFinite) _fail(FamilyVaultErrorCode.invalidPlaintext, 'Non-finite number', path);
      return jsonEncode(node);
    }
    if (node is List) {
      if (seen.add(node)) {
        seen.add(node);
        try {
          final items = <String>[];
          for (var i = 0; i < node.length; i++) {
            if (node[i] == null && !_hasListIndex(node, i)) {
              _fail(FamilyVaultErrorCode.invalidPlaintext, 'Sparse array', '$path[$i]');
            }
            items.add(encode(node[i], '$path[$i]'));
          }
          return '[${items.join(',')}]';
        } finally {
          seen.remove(node);
        }
      }
      _fail(FamilyVaultErrorCode.invalidPlaintext, 'Cyclic value', path);
    }
    if (node is Map) {
      if (seen.contains(node)) _fail(FamilyVaultErrorCode.invalidPlaintext, 'Cyclic value', path);
      seen.add(node);
      try {
        final entries = <String>[];
        final keys = node.keys.map((k) => k.toString()).toList()..sort();
        for (final key in keys) {
          entries.add('${jsonEncode(key)}:${encode(node[key], '$path.$key')}');
        }
        return '{${entries.join(',')}}';
      } finally {
        seen.remove(node);
      }
    }
    _fail(FamilyVaultErrorCode.invalidPlaintext, 'Unsupported JSON value', path);
  }

  return encode(value, 'plaintext');
}

bool _hasListIndex(List<dynamic> list, int index) {
  // Dart List has no sparse-array representation. A null slot is therefore a
  // legitimate JSON null, matching the values produced by jsonDecode/jsonEncode.
  return index >= 0 && index < list.length;
}

Uint8List encodeFamilyVaultPlaintext(Object? plaintext) {
  final bytes = Uint8List.fromList(utf8.encode(canonicalFamilyVaultJson(plaintext)));
  if (bytes.isEmpty || bytes.length > familyVaultMaxCiphertextBytes) {
    _fail(FamilyVaultErrorCode.invalidPlaintext, 'Plaintext size is out of bounds');
  }
  return bytes;
}

Object? decodeFamilyVaultPlaintext(Uint8List bytes) {
  try {
    return jsonDecode(utf8.decode(bytes));
  } on FormatException {
    _fail(FamilyVaultErrorCode.invalidPlaintext, 'Decrypted record is not valid JSON');
  }
}

Map<String, dynamic> createFamilyVault({required String passphrase, String? recoveryCode}) {
  _validatePassphrase(passphrase);
  final code = recoveryCode ?? createRecoveryCode();
  _validateRecoveryCode(code);
  final familyId = _uuidV4();
  final masterKey = _randomBytes(familyVaultKeyBytes);
  try {
    final passphraseWrap = _wrapMasterKey(masterKey, familyId, passphrase, 'passphrase');
    final recoveryWrap = _wrapMasterKey(masterKey, familyId, code, 'recovery');
    return {
      'familyId': familyId,
      'masterKey': masterKey,
      'recoveryCode': code,
      'wrap': {'v': 1, 'familyId': familyId, 'passphrase': passphraseWrap, 'recovery': recoveryWrap},
    };
  } catch (_) {
    zeroBytes(masterKey);
    rethrow;
  }
}

Map<String, dynamic> validateVaultWrap(Object? value) {
  if (value is! Map) _fail(FamilyVaultErrorCode.invalidEnvelope, 'Vault wrap must be an object', 'wrap');
  final map = value;
  if (map['v'] != 1) _fail(FamilyVaultErrorCode.unknownVersion, 'Unsupported vault version', 'wrap.v');
  final familyId = map['familyId'];
  if (familyId is! String || familyId.isEmpty || familyId.length > 128) {
    _fail(FamilyVaultErrorCode.invalidEnvelope, 'Invalid familyId', 'wrap.familyId');
  }
  final passphrase = validateMasterWrap(map['passphrase'], 'wrap.passphrase');
  final recovery = validateMasterWrap(map['recovery'], 'wrap.recovery');
  if (passphrase['familyId'] != familyId || recovery['familyId'] != familyId) {
    _fail(FamilyVaultErrorCode.contextMismatch, 'Vault familyId mismatch', 'wrap');
  }
  return {'v': 1, 'familyId': familyId, 'passphrase': passphrase, 'recovery': recovery};
}

Map<String, dynamic> validateMasterWrap(Object? value, String path) {
  if (value is! Map) _fail(FamilyVaultErrorCode.invalidEnvelope, 'Master wrap must be an object', path);
  const required = ['v', 'alg', 'kdf', 'kdfParams', 'salt', 'familyId', 'iv', 'tag', 'wrappedMasterKey'];
  if (value.length != required.length || required.any((key) => !value.containsKey(key))) {
    _fail(FamilyVaultErrorCode.invalidEnvelope, 'Master wrap fields are invalid', path);
  }
  if (value['v'] != 1) _fail(FamilyVaultErrorCode.unknownVersion, 'Unsupported wrap version', '$path.v');
  if (value['alg'] != familyVaultAlgorithm) {
    _fail(FamilyVaultErrorCode.unsupportedAlgorithm, 'Unsupported algorithm', '$path.alg');
  }
  if (value['kdf'] != familyVaultKdf) {
    _fail(FamilyVaultErrorCode.unsupportedKdf, 'Unsupported KDF', '$path.kdf');
  }
  final params = validateKdfParams(value['kdfParams']);
  decodeFamilyVaultBase64(value['salt'], '$path.salt', expectedBytes: familyVaultSaltBytes);
  decodeFamilyVaultBase64(value['iv'], '$path.iv', expectedBytes: familyVaultIvBytes);
  decodeFamilyVaultBase64(value['tag'], '$path.tag', expectedBytes: familyVaultTagBytes);
  decodeFamilyVaultBase64(value['wrappedMasterKey'], '$path.wrappedMasterKey', expectedBytes: familyVaultKeyBytes);
  return {
    'v': 1,
    'alg': familyVaultAlgorithm,
    'kdf': familyVaultKdf,
    'kdfParams': params,
    'salt': value['salt'],
    'familyId': value['familyId'],
    'iv': value['iv'],
    'tag': value['tag'],
    'wrappedMasterKey': value['wrappedMasterKey'],
  };
}

Map<String, dynamic> validateRecordEnvelope(Object? value) {
  if (value is! Map) _fail(FamilyVaultErrorCode.invalidEnvelope, 'Record envelope must be an object', 'envelope');
  const required = [
    'v', 'alg', 'kdf', 'kdfParams', 'salt', 'familyId', 'kind', 'recordId',
    'revision', 'keyVersion', 'wrapIv', 'wrapTag', 'wrappedDek', 'iv', 'tag', 'ct'
  ];
  if (value.length != required.length || required.any((key) => !value.containsKey(key))) {
    _fail(FamilyVaultErrorCode.invalidEnvelope, 'Record envelope fields are invalid', 'envelope');
  }
  if (value['v'] != 1) _fail(FamilyVaultErrorCode.unknownVersion, 'Unsupported envelope version', 'envelope.v');
  if (value['alg'] != familyVaultAlgorithm) {
    _fail(FamilyVaultErrorCode.unsupportedAlgorithm, 'Unsupported algorithm', 'envelope.alg');
  }
  if (value['kdf'] != familyVaultKdf) {
    _fail(FamilyVaultErrorCode.unsupportedKdf, 'Unsupported KDF', 'envelope.kdf');
  }
  final params = validateKdfParams(value['kdfParams']);
  final context = validateRecordContextFromEnvelope(Map<String, dynamic>.from(value));
  decodeFamilyVaultBase64(value['salt'], 'envelope.salt', expectedBytes: familyVaultSaltBytes);
  decodeFamilyVaultBase64(value['wrapIv'], 'envelope.wrapIv', expectedBytes: familyVaultIvBytes);
  decodeFamilyVaultBase64(value['wrapTag'], 'envelope.wrapTag', expectedBytes: familyVaultTagBytes);
  decodeFamilyVaultBase64(value['wrappedDek'], 'envelope.wrappedDek', expectedBytes: familyVaultKeyBytes);
  decodeFamilyVaultBase64(value['iv'], 'envelope.iv', expectedBytes: familyVaultIvBytes);
  decodeFamilyVaultBase64(value['tag'], 'envelope.tag', expectedBytes: familyVaultTagBytes);
  decodeFamilyVaultBase64(value['ct'], 'envelope.ct', maxBytes: familyVaultMaxCiphertextBytes);
  return {
    'v': 1,
    'alg': familyVaultAlgorithm,
    'kdf': familyVaultKdf,
    'kdfParams': params,
    'salt': value['salt'],
    ...context,
    'wrapIv': value['wrapIv'],
    'wrapTag': value['wrapTag'],
    'wrappedDek': value['wrappedDek'],
    'iv': value['iv'],
    'tag': value['tag'],
    'ct': value['ct'],
  };
}

Map<String, dynamic> validateRecordContextFromEnvelope(Map<String, dynamic> envelope) {
  final familyId = envelope['familyId'];
  final kind = envelope['kind'];
  final recordId = envelope['recordId'];
  final revision = envelope['revision'];
  final keyVersion = envelope['keyVersion'];
  if (familyId is! String || familyId.isEmpty || familyId.length > 128 ||
      (kind != 'profile' && kind != 'key') || recordId is! String || recordId.isEmpty || recordId.length > 128 ||
      revision is! int || revision < 0 || keyVersion is! int || keyVersion < 0) {
    _fail(FamilyVaultErrorCode.invalidEnvelope, 'Invalid record context', 'envelope');
  }
  return {
    'familyId': familyId,
    'kind': kind,
    'recordId': recordId,
    'revision': revision,
    'keyVersion': keyVersion,
  };
}

Map<String, dynamic> unwrapFamilyVault({required Object? wrap, required String passphrase}) {
  _validatePassphrase(passphrase);
  final validated = validateVaultWrap(wrap);
  final master = _unwrapMasterKey(validated['passphrase'] as Map<String, dynamic>, passphrase, 'passphrase', validated['familyId'] as String);
  return {'familyId': validated['familyId'], 'masterKey': master};
}

Map<String, dynamic> recoverFamilyVault({required Object? wrap, required String recoveryCode}) {
  _validateRecoveryCode(recoveryCode);
  final validated = validateVaultWrap(wrap);
  final familyId = validated['familyId'] as String;
  final masterKey = _unwrapMasterKey(validated['recovery'] as Map<String, dynamic>, recoveryCode, 'recovery', familyId);
  final newCode = createRecoveryCode();
  try {
    final newRecoveryWrap = _wrapMasterKey(masterKey, familyId, newCode, 'recovery');
    return {
      'familyId': familyId,
      'masterKey': masterKey,
      'newRecoveryCode': newCode,
      'newWrap': {'v': 1, 'familyId': familyId, 'passphrase': validated['passphrase'], 'recovery': newRecoveryWrap},
    };
  } catch (_) {
    zeroBytes(masterKey);
    rethrow;
  }
}

Map<String, dynamic> rotateFamilyVaultPassphrase({
  required Object? wrap,
  required Uint8List masterKey,
  required String newPassphrase,
}) {
  _validatePassphrase(newPassphrase);
  final validated = validateVaultWrap(wrap);
  final familyId = validated['familyId'] as String;
  final passphrase = _wrapMasterKey(masterKey, familyId, newPassphrase, 'passphrase');
  return {
    'familyId': familyId,
    'newWrap': {'v': 1, 'familyId': familyId, 'passphrase': passphrase, 'recovery': validated['recovery']},
  };
}

Map<String, dynamic> _wrapMasterKey(Uint8List masterKey, String familyId, String secret, String purpose) {
  final salt = _randomBytes(familyVaultSaltBytes);
  final iv = _randomBytes(familyVaultIvBytes);
  final secretBytes = Uint8List.fromList(utf8.encode(secret));
  final kek = _deriveKek(secretBytes, salt, defaultFamilyVaultKdfParams);
  try {
    final encrypted = _aesGcmEncrypt(kek, iv, masterKey, Uint8List.fromList(utf8.encode(wrapAad(familyId, purpose))));
    return {
      'v': 1,
      'alg': familyVaultAlgorithm,
      'kdf': familyVaultKdf,
      'kdfParams': Map<String, int>.from(defaultFamilyVaultKdfParams),
      'salt': base64.encode(salt),
      'familyId': familyId,
      'iv': base64.encode(iv),
      'tag': base64.encode(encrypted.sublist(encrypted.length - familyVaultTagBytes)),
      'wrappedMasterKey': base64.encode(encrypted.sublist(0, encrypted.length - familyVaultTagBytes)),
    };
  } finally {
    zeroBytes(secretBytes);
    zeroBytes(kek);
  }
}

Uint8List _unwrapMasterKey(Map<String, dynamic> envelope, String secret, String purpose, String expectedFamilyId) {
  if (envelope['familyId'] != expectedFamilyId) {
    _fail(FamilyVaultErrorCode.contextMismatch, 'Wrap familyId mismatch', 'wrap');
  }
  final salt = decodeFamilyVaultBase64(envelope['salt'], 'wrap.salt', expectedBytes: familyVaultSaltBytes);
  final iv = decodeFamilyVaultBase64(envelope['iv'], 'wrap.iv', expectedBytes: familyVaultIvBytes);
  final tag = decodeFamilyVaultBase64(envelope['tag'], 'wrap.tag', expectedBytes: familyVaultTagBytes);
  final wrapped = decodeFamilyVaultBase64(envelope['wrappedMasterKey'], 'wrap.wrappedMasterKey', expectedBytes: familyVaultKeyBytes);
  final secretBytes = Uint8List.fromList(utf8.encode(secret));
  final kek = _deriveKek(secretBytes, salt, validateKdfParams(envelope['kdfParams']));
  try {
    return _aesGcmDecrypt(kek, iv, tag, wrapped, Uint8List.fromList(utf8.encode(wrapAad(expectedFamilyId, purpose))));
  } finally {
    zeroBytes(secretBytes);
    zeroBytes(kek);
  }
}

Map<String, dynamic> sealFamilyVaultRecord({
  required Uint8List masterKey,
  required String familyId,
  required String kind,
  required String recordId,
  required int revision,
  required int keyVersion,
  required Object? plaintext,
  Uint8List? salt,
  Uint8List? dek,
  Uint8List? wrapIv,
  Uint8List? iv,
}) {
  final context = validateRecordContextFromEnvelope({
    'familyId': familyId,
    'kind': kind,
    'recordId': recordId,
    'revision': revision,
    'keyVersion': keyVersion,
  });
  if (masterKey.length != familyVaultKeyBytes) _fail(FamilyVaultErrorCode.invalidMasterKey, 'masterKey must be 32 bytes');
  final actualSalt = salt ?? _randomBytes(familyVaultSaltBytes);
  final actualDek = dek ?? _randomBytes(familyVaultKeyBytes);
  final actualWrapIv = wrapIv ?? _randomBytes(familyVaultIvBytes);
  final actualIv = iv ?? _randomBytes(familyVaultIvBytes);
  if (actualSalt.length != familyVaultSaltBytes || actualDek.length != familyVaultKeyBytes ||
      actualWrapIv.length != familyVaultIvBytes || actualIv.length != familyVaultIvBytes) {
    _fail(FamilyVaultErrorCode.invalidEnvelope, 'Invalid record crypto material');
  }
  final plaintextBytes = encodeFamilyVaultPlaintext(plaintext);
  final recordKek = _deriveKek(masterKey, actualSalt, defaultFamilyVaultKdfParams);
  try {
    final dekAad = Uint8List.fromList(utf8.encode(recordAad(
      familyId: familyId, kind: kind, recordId: recordId, revision: revision,
      keyVersion: keyVersion, purpose: 'dek',
    )));
    final dataAad = Uint8List.fromList(utf8.encode(recordAad(
      familyId: familyId, kind: kind, recordId: recordId, revision: revision,
      keyVersion: keyVersion, purpose: 'data',
    )));
    final wrappedDek = _aesGcmEncrypt(recordKek, actualWrapIv, actualDek, dekAad);
    final encrypted = _aesGcmEncrypt(actualDek, actualIv, plaintextBytes, dataAad);
    return {
      'v': 1,
      'alg': familyVaultAlgorithm,
      'kdf': familyVaultKdf,
      'kdfParams': Map<String, int>.from(defaultFamilyVaultKdfParams),
      'salt': base64.encode(actualSalt),
      ...context,
      'wrapIv': base64.encode(actualWrapIv),
      'wrapTag': base64.encode(wrappedDek.sublist(wrappedDek.length - familyVaultTagBytes)),
      'wrappedDek': base64.encode(wrappedDek.sublist(0, wrappedDek.length - familyVaultTagBytes)),
      'iv': base64.encode(actualIv),
      'tag': base64.encode(encrypted.sublist(encrypted.length - familyVaultTagBytes)),
      'ct': base64.encode(encrypted.sublist(0, encrypted.length - familyVaultTagBytes)),
    };
  } finally {
    zeroBytes(recordKek);
    zeroBytes(plaintextBytes);
  }
}

Object? openFamilyVaultRecord({
  required Uint8List masterKey,
  required String familyId,
  required String kind,
  required String recordId,
  required int revision,
  required int keyVersion,
  required Object? envelope,
}) {
  final expected = validateRecordContextFromEnvelope({
    'familyId': familyId, 'kind': kind, 'recordId': recordId,
    'revision': revision, 'keyVersion': keyVersion,
  });
  final valid = validateRecordEnvelope(envelope);
  for (final entry in expected.entries) {
    if (valid[entry.key] != entry.value) {
      _fail(FamilyVaultErrorCode.contextMismatch, 'Envelope context does not match requested record', 'envelope.${entry.key}');
    }
  }
  if (masterKey.length != familyVaultKeyBytes) _fail(FamilyVaultErrorCode.invalidMasterKey, 'masterKey must be 32 bytes');
  final salt = decodeFamilyVaultBase64(valid['salt'], 'envelope.salt', expectedBytes: familyVaultSaltBytes);
  final recordKek = _deriveKek(masterKey, salt, valid['kdfParams'] as Map<String, int>);
  final dek = _aesGcmDecrypt(
    recordKek,
    decodeFamilyVaultBase64(valid['wrapIv'], 'envelope.wrapIv', expectedBytes: familyVaultIvBytes),
    decodeFamilyVaultBase64(valid['wrapTag'], 'envelope.wrapTag', expectedBytes: familyVaultTagBytes),
    decodeFamilyVaultBase64(valid['wrappedDek'], 'envelope.wrappedDek', expectedBytes: familyVaultKeyBytes),
    Uint8List.fromList(utf8.encode(recordAad(
      familyId: familyId, kind: kind, recordId: recordId, revision: revision,
      keyVersion: keyVersion, purpose: 'dek',
    ))),
  );
  try {
    final plaintext = _aesGcmDecrypt(
      dek,
      decodeFamilyVaultBase64(valid['iv'], 'envelope.iv', expectedBytes: familyVaultIvBytes),
      decodeFamilyVaultBase64(valid['tag'], 'envelope.tag', expectedBytes: familyVaultTagBytes),
      decodeFamilyVaultBase64(valid['ct'], 'envelope.ct', maxBytes: familyVaultMaxCiphertextBytes),
      Uint8List.fromList(utf8.encode(recordAad(
        familyId: familyId, kind: kind, recordId: recordId, revision: revision,
        keyVersion: keyVersion, purpose: 'data',
      ))),
    );
    try {
      return decodeFamilyVaultPlaintext(plaintext);
    } finally {
      zeroBytes(plaintext);
    }
  } finally {
    zeroBytes(recordKek);
    zeroBytes(dek);
  }
}

void _validatePassphrase(String value) {
  if (value.isEmpty || value.length > 1024) {
    _fail(FamilyVaultErrorCode.invalidPassphrase, 'Passphrase must be 1..1024 characters');
  }
}

void _validateRecoveryCode(String value) {
  if (value.length < 32 || value.length > 1024) {
    _fail(FamilyVaultErrorCode.invalidRecoveryCode, 'Recovery code must be 32..1024 characters');
  }
}

String createRecoveryCode() => base64Url.encode(_randomBytes(32)).replaceAll('=', '');

Uint8List _randomBytes(int length) {
  final random = math.Random.secure();
  return Uint8List.fromList(List<int>.generate(length, (_) => random.nextInt(256)));
}

String _uuidV4() {
  final bytes = _randomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  final hex = bytes.map((b) => b.toRadixString(16).padLeft(2, '0')).join();
  return '${hex.substring(0, 8)}-${hex.substring(8, 12)}-${hex.substring(12, 16)}-${hex.substring(16, 20)}-${hex.substring(20)}';
}
