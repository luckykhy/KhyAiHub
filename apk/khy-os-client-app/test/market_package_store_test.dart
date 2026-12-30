import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart' as crypto;
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:khy_os_client/core/market/market_package_store.dart';
import 'package:path/path.dart' as p;

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const vfsChannel = MethodChannel('com.khyos.khy_os_client/vfs');
  const deviceChannel = MethodChannel('com.khyos.khy_os_client/device');

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(vfsChannel, null);
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(deviceChannel, null);
  });

  Map<String, dynamic> skillEntry(String hash, int size) => <String, dynamic>{
    'marketId': 'com.example.skill',
    'name': 'Example Skill',
    'type': 'skill',
    'sourceId': 'custom-one',
    'packageUrl': 'https://example.com/skill.zip',
    'sha256': hash,
    'size': size,
    'raw': <String, dynamic>{'skills': <String>[]},
  };

  test('skill install verifies hash, records ledger and uninstalls', () async {
    final root = await Directory.systemTemp.createTemp('market-package-test-');
    addTearDown(() => root.delete(recursive: true));
    final bytes = utf8.encode('package-bytes');
    final hash = crypto.sha256.convert(bytes).toString();
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(vfsChannel, (call) async {
          if (call.method == 'archiveExtract') {
            final target = call.arguments['targetDir'] as String;
            await File(p.join(target, 'SKILL.md'))
                .writeAsString('---\nname: example-skill\n---\n');
            return <String, dynamic>{
              'ok': true,
              'extracted': <String>[p.join(target, 'SKILL.md')],
              'message': 'ok',
            };
          }
          return <String, dynamic>{'ok': false};
        });
    final store = MarketPackageStore.forTesting(
      resolveRoot: () async => root,
      checkDns: false,
      client: MockClient((request) async => http.Response.bytes(bytes, 200)),
    );
    final result = await store.install(skillEntry(hash, bytes.length));
    expect(result.ok, true, reason: result.message);
    expect(await store.installedIds(), contains('com.example.skill'));
    final removed = await store.uninstall(skillEntry(hash, bytes.length));
    expect(removed.ok, true);
    expect(await store.installedIds(), isEmpty);
  });

  test('hash mismatch never records an installation', () async {
    final root = await Directory.systemTemp.createTemp('market-package-test-');
    addTearDown(() => root.delete(recursive: true));
    final bytes = utf8.encode('tampered');
    final store = MarketPackageStore.forTesting(
      resolveRoot: () async => root,
      checkDns: false,
      client: MockClient((request) async => http.Response.bytes(bytes, 200)),
    );
    final result = await store.install(skillEntry('d' * 64, bytes.length));
    expect(result.ok, false);
    expect(result.message, contains('SHA-256'));
    expect(await store.installedIds(), isEmpty);
  });

  test('failed native plugin load removes the active directory', () async {
    final root = await Directory.systemTemp.createTemp('market-package-test-');
    addTearDown(() => root.delete(recursive: true));
    final bytes = utf8.encode('plugin-package');
    final hash = crypto.sha256.convert(bytes).toString();
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(vfsChannel, (call) async {
          final target = call.arguments['targetDir'] as String;
          await File(p.join(target, 'plugin.json')).writeAsString('{}');
          await File(p.join(target, 'index.js'))
              .writeAsString('globalThis.khyPlugin = {};');
          return <String, dynamic>{
            'ok': true,
            'extracted': <String>[target],
            'message': 'ok',
          };
        });
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(
          deviceChannel,
          (call) async => <String, dynamic>{
            'ok': false,
            'message': 'deliberate load failure',
          },
        );
    final store = MarketPackageStore.forTesting(
      resolveRoot: () async => root,
      checkDns: false,
      client: MockClient((request) async => http.Response.bytes(bytes, 200)),
    );
    final result = await store.install(<String, dynamic>{
      'marketId': 'com.example.plugin',
      'name': 'Plugin',
      'type': 'plugin',
      'sourceId': 'custom-one',
      'packageUrl': 'https://example.com/plugin.zip',
      'sha256': hash,
      'size': bytes.length,
      'raw': <String, dynamic>{},
    });
    expect(result.ok, false);
    expect(result.message, contains('deliberate load failure'));
    expect(
      Directory(p.join(root.path, 'plugins', 'com.example.plugin'))
          .existsSync(),
      false,
    );
    expect(await store.installedIds(), isEmpty);
  });

  test('verified package cache avoids a second download', () async {
    final root = await Directory.systemTemp.createTemp('market-package-test-');
    addTearDown(() => root.delete(recursive: true));
    final bytes = utf8.encode('cached-package');
    final hash = crypto.sha256.convert(bytes).toString();
    var requests = 0;
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(vfsChannel, (call) async {
          final target = call.arguments['targetDir'] as String;
          await File(p.join(target, 'SKILL.md'))
              .writeAsString('---\nname: cached-skill\n---\n');
          return <String, dynamic>{
            'ok': true,
            'extracted': <String>[target],
            'message': 'ok',
          };
        });
    final store = MarketPackageStore.forTesting(
      resolveRoot: () async => root,
      checkDns: false,
      client: MockClient((request) async {
        requests += 1;
        return http.Response.bytes(bytes, 200);
      }),
    );
    for (final id in ['com.example.one', 'com.example.two']) {
      final result = await store.install(<String, dynamic>{
        'marketId': id,
        'name': id,
        'type': 'skill',
        'sourceId': 'custom-one',
        'packageUrl': 'https://example.com/shared.zip',
        'sha256': hash,
        'size': bytes.length,
        'raw': <String, dynamic>{'skills': <String>[]},
      });
      expect(result.ok, true, reason: result.message);
    }
    expect(requests, 1);
  });
}
