import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/gateway/key_pool.dart';

void main() {
  test('family key references persist without secret and resolve only when unlocked', () async {
    final writes = <String>[];
    var unlocked = false;
    final pool = KeyPool(
      read: () async => null,
      write: (value) async => writes.add(value),
      resolveFamilyKey: (familyKeyId) async => unlocked ? 'resolved-secret' : null,
    );
    await pool.addFamilyKeyReference('provider-a', familyKeyId: 'family-key-1', label: 'family');
    final selection = pool.pick('provider-a')!;
    expect(selection.key, isEmpty);
    expect(selection.familyKeyId, 'family-key-1');
    expect(pool.statusFor('provider-a').single.keyPreview, contains('family-key-1'));
    await expectLater(pool.resolveSelection(selection), throwsA(isA<KeyPoolException>()));

    unlocked = true;
    final resolved = await pool.resolveSelection(selection);
    expect(resolved.key, 'resolved-secret');

    final persisted = writes.single;
    expect(persisted, contains('family-key-1'));
    expect(persisted, isNot(contains('resolved-secret')));
    expect((jsonDecode(persisted) as Map)['provider-a'].single['key'], '');
  });

  test('the same family key id is independent across providers', () async {
    final pool = KeyPool(read: () async => null, write: (_) async {});
    await pool.addFamilyKeyReference('provider-a', familyKeyId: 'shared-family-id');
    await pool.addFamilyKeyReference('provider-b', familyKeyId: 'shared-family-id');

    final a = pool.pick('provider-a')!;
    final b = pool.pick('provider-b')!;
    expect(a.keyId, isNot(b.keyId));
    expect(pool.entriesFor('provider-a'), hasLength(1));
    expect(pool.entriesFor('provider-b'), hasLength(1));

    pool.markFailure(a.keyId, 429);
    expect(pool.statusFor('provider-a').single.status, KeyStatus.cooldown);
    expect(pool.statusFor('provider-b').single.status, KeyStatus.active);
    expect(pool.hasAvailableKeys('provider-b'), true);

    await pool.removeKey('provider-a', a.keyId);
    expect(pool.entriesFor('provider-a'), isEmpty);
    expect(pool.entriesFor('provider-b').single.familyKeyId, 'shared-family-id');
    expect(pool.pick('provider-b')!.keyId, b.keyId);
  });

  test('family lookup ids survive a storage round trip without changing JSON', () async {
    final writes = <String>[];
    final pool = KeyPool(read: () async => null, write: (v) async => writes.add(v));
    await pool.addFamilyKeyReference('provider-a', familyKeyId: 'shared-family-id');
    await pool.addFamilyKeyReference('provider-b', familyKeyId: 'shared-family-id');
    final aId = pool.pick('provider-a')!.keyId;
    final bId = pool.pick('provider-b')!.keyId;

    final decoded = jsonDecode(writes.last) as Map<String, dynamic>;
    expect(decoded.keys, unorderedEquals(['provider-a', 'provider-b']));
    for (final entries in decoded.values) {
      expect(entries.single.containsKey('keyId'), false);
      expect(entries.single['familyKeyId'], 'shared-family-id');
    }

    final restored = KeyPool(read: () async => writes.last, write: (_) async {});
    await restored.load();
    expect(restored.pick('provider-a')!.keyId, aId);
    expect(restored.pick('provider-b')!.keyId, bId);
  });

  test('legacy plaintext pool entries remain compatible', () async {
    final pool = KeyPool(read: () async => null, write: (_) async {});
    await pool.addKey('provider-a', key: 'legacy-secret');
    final selection = await pool.pickResolved('provider-a');
    expect(selection?.key, 'legacy-secret');
    expect(selection?.familyKeyId, isNull);
  });
}
