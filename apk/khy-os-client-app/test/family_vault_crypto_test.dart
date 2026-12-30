import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/family_vault/crypto/family_vault_crypto.dart';

Uint8List _hex(String value) => Uint8List.fromList([
      for (var i = 0; i < value.length; i += 2)
        int.parse(value.substring(i, i + 2), radix: 16),
    ]);

void main() {
  group('family vault Node interoperability vector', () {
    test('decrypts the fixed Node envelope and re-seals byte-for-byte', () {
      final envelope = <String, dynamic>{
        'v': 1,
        'alg': 'AES-256-GCM',
        'kdf': 'scrypt',
        'kdfParams': {'N': 16384, 'r': 8, 'p': 1, 'keylen': 32},
        'salt': 'AAECAwQFBgcICQoLDA0ODw==',
        'familyId': 'family-vector-001',
        'kind': 'profile',
        'recordId': 'profile-001',
        'revision': 7,
        'keyVersion': 2,
        'wrapIv': 'EBESExQVFhcYGRob',
        'wrapTag': 'R4T+/DIrWLthYBH6XIBkmA==',
        'wrappedDek': 'uBH+eEdVNSMQYHSuqLNL3lWuQWDOxYZysIhtV3/Y6mY=',
        'iv': 'ICEiIyQlJicoKSor',
        'tag': '0RkJPbOGMtxqREityx2YfA==',
        'ct': 'j08bzr3hEqR2a4HToH37Gxj86Gvf76FjTXXiJR5XeB3NtUfu',
      };
      final masterKey = _hex('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f');
      final plaintext = openFamilyVaultRecord(
        masterKey: masterKey,
        familyId: 'family-vector-001',
        kind: 'profile',
        recordId: 'profile-001',
        revision: 7,
        keyVersion: 2,
        envelope: envelope,
      );
      expect(plaintext, {'displayName': 'Ada', 'role': 'owner'});
      expect(canonicalFamilyVaultJson(plaintext), '{"displayName":"Ada","role":"owner"}');

      final resealed = sealFamilyVaultRecord(
        masterKey: masterKey,
        familyId: 'family-vector-001',
        kind: 'profile',
        recordId: 'profile-001',
        revision: 7,
        keyVersion: 2,
        plaintext: plaintext,
        salt: _hex('000102030405060708090a0b0c0d0e0f'),
        dek: _hex('303132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f'),
        wrapIv: _hex('101112131415161718191a1b'),
        iv: _hex('202122232425262728292a2b'),
      );
      expect(resealed, envelope);
    });

    test('AAD is exactly the Node record prefix and JSON tuple', () {
      expect(
        recordAad(
          familyId: 'family-vector-001',
          kind: 'profile',
          recordId: 'profile-001',
          revision: 7,
          keyVersion: 2,
          purpose: 'dek',
        ),
        'khy-family-vault-record:v1:dek:["family-vector-001","profile","profile-001",7,2]',
      );
      expect(
        recordAad(
          familyId: 'family-vector-001',
          kind: 'profile',
          recordId: 'profile-001',
          revision: 7,
          keyVersion: 2,
          purpose: 'data',
        ),
        'khy-family-vault-record:v1:data:["family-vector-001","profile","profile-001",7,2]',
      );
    });
  });

  group('envelope round-trip and failures', () {
    test('round-trips nested canonical JSON', () {
      final masterKey = _hex('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f');
      final envelope = sealFamilyVaultRecord(
        masterKey: masterKey,
        familyId: 'family-1',
        kind: 'profile',
        recordId: 'profile-1',
        revision: 3,
        keyVersion: 1,
        plaintext: {'z': [1, true, null], 'a': {'displayName': 'Ada'}},
      );
      final opened = openFamilyVaultRecord(
        masterKey: masterKey,
        familyId: 'family-1',
        kind: 'profile',
        recordId: 'profile-1',
        revision: 3,
        keyVersion: 1,
        envelope: envelope,
      );
      expect(opened, {'z': [1, true, null], 'a': {'displayName': 'Ada'}});
    });

    test('wrong passphrase fails authentication', () {
      final created = createFamilyVault(passphrase: 'correct horse battery staple');
      expect(
        () => unwrapFamilyVault(wrap: created['wrap'], passphrase: 'wrong passphrase'),
        throwsA(isA<FamilyVaultException>().having((e) => e.code, 'code', FamilyVaultErrorCode.authFailed)),
      );
      zeroBytes(created['masterKey'] as Uint8List);
    });

    test('changed AAD context fails authentication or context validation', () {
      final masterKey = _hex('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f');
      final envelope = sealFamilyVaultRecord(
        masterKey: masterKey,
        familyId: 'family-1',
        kind: 'profile',
        recordId: 'profile-1',
        revision: 3,
        keyVersion: 1,
        plaintext: {'displayName': 'Ada'},
      );
      expect(
        () => openFamilyVaultRecord(
          masterKey: masterKey,
          familyId: 'family-1',
          kind: 'profile',
          recordId: 'profile-1',
          revision: 4,
          keyVersion: 1,
          envelope: envelope,
        ),
        throwsA(isA<FamilyVaultException>().having((e) => e.code, 'code', FamilyVaultErrorCode.contextMismatch)),
      );
      final tampered = Map<String, dynamic>.from(envelope);
      tampered['tag'] = base64.encode(Uint8List(16));
      expect(
        () => openFamilyVaultRecord(
          masterKey: masterKey,
          familyId: 'family-1',
          kind: 'profile',
          recordId: 'profile-1',
          revision: 3,
          keyVersion: 1,
          envelope: tampered,
        ),
        throwsA(isA<FamilyVaultException>().having((e) => e.code, 'code', FamilyVaultErrorCode.authFailed)),
      );
    });

    test('recovery rotates the recovery code and unlocks the same master key', () {
      final created = createFamilyVault(passphrase: 'passphrase', recoveryCode: 'r' * 32);
      final original = created['masterKey'] as Uint8List;
      final recovered = recoverFamilyVault(wrap: created['wrap'], recoveryCode: 'r' * 32);
      expect(recovered['masterKey'], original);
      expect(recovered['newRecoveryCode'], isNot('r' * 32));
      zeroBytes(original);
      zeroBytes(recovered['masterKey'] as Uint8List);
    });
  });
}
