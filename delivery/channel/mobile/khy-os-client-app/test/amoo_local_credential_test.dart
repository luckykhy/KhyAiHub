import 'dart:async';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/config/built_in_keys.dart';
import 'package:khy_os_client/core/gateway/zen_gate.dart';
import 'package:khy_os_client/core/services/amoo_local_credential.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  const channel = MethodChannel('com.khyos.khy_os_client/device');
  var calls = <MethodCall>[];

  void mock(Object? Function(MethodCall call) handler) {
    calls = <MethodCall>[];
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
          calls.add(call);
          return handler(call);
        });
  }

  setUp(() {
    AmooLocalCredential.instance.clearMemory();
    mock((call) {
      expect(call.method, 'getAmooLocalToken');
      return {'ok': true, 'token': 'runtime-test-token'};
    });
  });

  tearDown(() {
    AmooLocalCredential.instance.clearMemory();
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, null);
  });

  group('AmooLocalCredential', () {
    test('native token is loaded once and kept in memory only', () async {
      expect(await AmooLocalCredential.instance.token(), 'runtime-test-token');
      expect(await AmooLocalCredential.instance.token(), 'runtime-test-token');
      expect(calls, hasLength(1));
    });

    test(
      'exact Amoo URL resolves the runtime token when user key is empty',
      () async {
        expect(
          await AmooLocalCredential.instance.resolve(
            baseUrl: kAmooLocalBaseUrl,
            configuredKey: '',
          ),
          'runtime-test-token',
        );
        expect(calls, hasLength(1));
      },
    );

    test('user key wins and does not trigger native token loading', () async {
      expect(
        await AmooLocalCredential.instance.resolve(
          baseUrl: kAmooLocalBaseUrl,
          configuredKey: 'user-override',
        ),
        'user-override',
      );
      expect(calls, isEmpty);
    });

    test('lookalike URLs never receive the runtime token', () async {
      expect(
        await AmooLocalCredential.instance.resolve(
          baseUrl: 'http://127.0.0.1:8899/v1.evil',
          configuredKey: '',
        ),
        isEmpty,
      );
      expect(calls, isEmpty);
    });

    test(
      'clearMemory reloads from native without persisting anything',
      () async {
        await AmooLocalCredential.instance.token();
        AmooLocalCredential.instance.clearMemory();
        await AmooLocalCredential.instance.token();
        expect(calls, hasLength(2));
      },
    );

    test(
      'reload invalidates memory and performs one new native read',
      () async {
        await AmooLocalCredential.instance.token();
        expect(
          await AmooLocalCredential.instance.reload(),
          'runtime-test-token',
        );
        expect(calls, hasLength(2));
      },
    );

    test('concurrent reload calls share one native read', () async {
      var reads = 0;
      final gate = Completer<String?>();
      final credential = AmooLocalCredential(
        loader: () {
          reads += 1;
          return gate.future;
        },
      );
      final first = credential.reload();
      final second = credential.reload();
      gate.complete('single-flight-test-token');
      expect(await Future.wait([first, second]), [
        'single-flight-test-token',
        'single-flight-test-token',
      ]);
      expect(reads, 1);
    });

    test('reload leaves user-key resolution untouched', () async {
      expect(
        await AmooLocalCredential.instance.resolve(
          baseUrl: kAmooLocalBaseUrl,
          configuredKey: 'user-override',
        ),
        'user-override',
      );
      expect(calls, isEmpty);
    });

    test(
      'missing native credential fails without inventing a bearer',
      () async {
        final credential = AmooLocalCredential(loader: () async => null);
        await expectLater(credential.token(), throwsStateError);
      },
    );
  });

  group('OpenAI-compatible header seam', () {
    test('requestHeaders injects the token only for exact Amoo URL', () async {
      final headers = await ZenGate.requestHeaders(
        baseUrl: kAmooLocalBaseUrl,
        apiKey: '',
      );
      expect(headers['Authorization'], 'Bearer runtime-test-token');
      expect(calls, hasLength(1));
    });

    test('requestHeaders preserves user key precedence', () async {
      final headers = await ZenGate.requestHeaders(
        baseUrl: kAmooLocalBaseUrl,
        apiKey: 'user-override',
      );
      expect(headers['Authorization'], 'Bearer user-override');
      expect(calls, isEmpty);
    });

    test('requestHeaders does not load token for a lookalike URL', () async {
      final headers = await ZenGate.requestHeaders(
        baseUrl: 'http://127.0.0.1:8899/v1.evil',
        apiKey: '',
      );
      expect(headers['Authorization'], 'Bearer ');
      expect(calls, isEmpty);
    });
  });

  test(
    'native source keeps the loopback bearer dynamic and Keystore-backed',
    () {
      final server = File(
        'android/app/src/main/java/com/khyos/khy_os_client/bridge/AmooOpenAiServer.java',
      ).readAsStringSync();
      expect(server, isNot(contains('sk-real-token')));
      expect(server, contains('validateLocalToken'));

      final store = File(
        'android/app/src/main/java/com/khyos/khy_os_client/bridge/amoo/AmooAuthStore.java',
      ).readAsStringSync();
      expect(store, contains('AndroidKeyStore'));
      expect(store, contains('AES/GCM/NoPadding'));
      expect(store, contains('MessageDigest.isEqual'));
      expect(store, contains('captureCloudToken'));
    },
  );
}
