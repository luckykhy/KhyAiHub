import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:khy_os_client/core/market/direct_market_client.dart';
import 'package:khy_os_client/core/market/market_http.dart';
import 'package:khy_os_client/core/market/market_source_store.dart';

class _EmptyBundle extends CachingAssetBundle {
  @override
  Future<String> loadString(String key, {bool cache = true}) async =>
      jsonEncode(<String, dynamic>{
        'schema': 'khy-market-sources/1',
        'sources': <Object>[],
      });

  @override
  Future<ByteData> load(String key) => throw UnimplementedError();
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const storageChannel = MethodChannel(
    'plugins.it_nomads.com/flutter_secure_storage',
  );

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

  test(
    'catalog cache makes the second open fast and force bypasses it',
    () async {
      final root = await Directory.systemTemp.createTemp('market-cache-test-');
      addTearDown(() => root.delete(recursive: true));
      final sources = MarketSourceStore.forTesting(
        resolveRoot: () async => root,
        bundle: _EmptyBundle(),
      );
      await sources.addCustomSource('https://example.com/source.json');
      var requests = 0;
      final httpClient = MarketHttpClient(
        checkDns: false,
        client: MockClient((request) async {
          requests += 1;
          return http.Response(
            jsonEncode(<String, dynamic>{
              'schema': 'khy-market-source/v1',
              'entries': <Map<String, dynamic>>[
                <String, dynamic>{
                  'id': 'com.example.skill',
                  'name': 'Skill',
                  'kind': 'skill',
                  'packageUrl': 'https://example.com/skill.zip',
                  'sha256': 'a' * 64,
                  'size': 10,
                },
              ],
            }),
            200,
          );
        }),
      );
      final client = DirectMarketClient(
        sources: sources,
        http: httpClient,
        resolveRoot: () async => root,
      );
      expect((await client.load()).ecosystems, hasLength(1));
      expect(requests, 1);
      expect((await client.load()).ecosystems, hasLength(1));
      expect(requests, 1);
      expect((await client.load(force: true)).ecosystems, hasLength(1));
      expect(requests, 2);
      client.close();
    },
  );
}
