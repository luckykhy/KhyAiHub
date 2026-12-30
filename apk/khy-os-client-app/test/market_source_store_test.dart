import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/market/direct_market_models.dart';
import 'package:khy_os_client/core/market/market_source_store.dart';

class _FakeBundle extends CachingAssetBundle {
  @override
  Future<String> loadString(String key, {bool cache = true}) async => jsonEncode(<String, dynamic>{
        'schema': 'khy-market-sources/1',
        'sources': <Map<String, dynamic>>[
          <String, dynamic>{
            'id': 'builtin',
            'title': 'Builtin',
            'adapter': 'custom',
            'baseUrls': <String>['https://example.com/index.json'],
            'builtin': true,
            'trusted': true,
          },
        ],
      });

  @override
  Future<ByteData> load(String key) => throw UnimplementedError();
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const storageChannel = MethodChannel('plugins.it_nomads.com/flutter_secure_storage');

  setUp(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(storageChannel, (call) async {
      if (call.method == 'read') return null;
      if (call.method == 'containsKey') return false;
      return true;
    });
  });

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(storageChannel, null);
  });

  test('custom sources persist and builtins stay separate', () async {
    final dir = await Directory.systemTemp.createTemp('market-source-test-');
    addTearDown(() => dir.delete(recursive: true));
    final store = MarketSourceStore.forTesting(
      resolveRoot: () async => dir,
      bundle: _FakeBundle(),
    );
    final builtins = await store.builtins();
    expect(builtins.single.id, 'builtin');
    final custom = await store.addCustomSource('https://plugins.example.com/source.json', title: 'Mine');
    expect(custom.builtin, false);
    expect(custom.trusted, true);
    final reloaded = MarketSourceStore.forTesting(
      resolveRoot: () async => dir,
      bundle: _FakeBundle(),
    );
    expect((await reloaded.list()).map((source) => source.id), contains(custom.id));
    await reloaded.removeCustomSource(custom.id);
    expect((await reloaded.list()).any((source) => source.id == custom.id), false);
  });

  test('insecure custom source is rejected', () async {
    final dir = await Directory.systemTemp.createTemp('market-source-test-');
    addTearDown(() => dir.delete(recursive: true));
    final store = MarketSourceStore.forTesting(
      resolveRoot: () async => dir,
      bundle: _FakeBundle(),
    );
    await expectLater(
      store.addCustomSource('http://example.com/source.json'),
      throwsA(isA<DirectMarketException>()),
    );
  });
}
