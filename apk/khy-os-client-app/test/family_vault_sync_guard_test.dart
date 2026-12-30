import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/family_vault/sync/family_vault_sync_client.dart';

void main() {
  test('sync client rejects plaintext secret fields before network I/O', () async {
    final client = FamilyVaultSyncClient(baseUrl: 'http://invalid.test');
    await expectLater(
      client.putRecord('family-a', 'key', 'key-a', {'secret': 'must-not-send'}, 1),
      throwsA(isA<FamilyVaultRemoteException>()),
    );
    await expectLater(
      client.postUsageBatch('family-a', [{'apiKey': 'must-not-send'}]),
      throwsA(isA<FamilyVaultRemoteException>()),
    );
  });
}
