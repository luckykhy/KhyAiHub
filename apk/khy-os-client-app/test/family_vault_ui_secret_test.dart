import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/family_vault/models/family_vault_models.dart';
import 'package:khy_os_client/core/family_vault/profile/family_vault_runtime.dart';
import 'package:khy_os_client/core/family_vault/store/family_vault_store.dart';
import 'package:khy_os_client/ui/screens/family_vault_screen.dart';

void main() {
  testWidgets('family vault UI never renders a stored Key secret', (tester) async {
    String? stored;
    var activeProfileId = '';
    final runtime = FamilyVaultRuntime(
      store: FamilyVaultStore(read: () async => stored, write: (value) async { stored = value; }),
      loadActiveProfileId: () async => activeProfileId,
      saveActiveProfileId: (value) async { activeProfileId = value; },
    );
    await runtime.create(passphrase: 'test passphrase');
    const secret = 'sk-ui-secret-must-not-appear';
    await runtime.saveKey(FamilyKeyRecord(
      keyId: 'key-ui',
      label: 'Family key',
      provider: 'provider-a',
      secret: FamilyKeySecret(secret),
    ));
    await runtime.saveProfile(FamilyProfile(
      profileId: 'profile-ui',
      displayName: 'Ada',
      keyBindings: const [FamilyKeyBinding(bindingId: 'binding-ui', keyId: 'key-ui')],
    ));
    await runtime.setActiveProfile('profile-ui');

    await tester.pumpWidget(MaterialApp(home: FamilyVaultScreen(runtime: runtime)));
    await tester.pumpAndSettle();

    expect(find.text('Ada'), findsOneWidget);
    expect(find.text('Family key'), findsOneWidget);
    expect(find.textContaining('Secret 已加密保存'), findsOneWidget);
    expect(find.text(secret), findsNothing);
    expect(find.textContaining(secret), findsNothing);
    expect(stored, isNot(contains(secret)));
  });
}
