// F-03 HTTPS preflight: only the pinned DER sha256 is trusted.
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/pc_remote_policy.dart';
import 'package:khy_os_client/ui/screens/pc_remote_screen.dart';

class _RealHttpOverrides extends HttpOverrides {}

Future<T> _withRealHttp<T>(Future<T> Function() body) {
  // flutter_test installs a global HttpOverrides that fakes every request with
  // 400. A plain HttpOverrides subclass inherits the real createHttpClient
  // implementation; run the body inside its zone so loopback TLS is reachable.
  return HttpOverrides.runWithHttpOverrides<Future<T>>(
    () => body(),
    _RealHttpOverrides(),
  );
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('runPcRemotePreflight accepts the pinned certificate and rejects a wrong pin',
      () async {
    await _withRealHttp(() async {
      final context = SecurityContext()
        ..useCertificateChain(
          'test/fixtures/pc_remote_pin_test.p12',
          password: 'khyos-test',
        )
        ..usePrivateKey(
          'test/fixtures/pc_remote_pin_test.p12',
          password: 'khyos-test',
        );
      final server = await HttpServer.bindSecure(
        InternetAddress.loopbackIPv4,
        0,
        context,
      );
      addTearDown(() async {
        await server.close(force: true);
      });
      server.listen((request) async {
        if (request.uri.path == '/r/health') {
          request.response
            ..statusCode = 200
            ..write('{"ok":true}');
        } else {
          request.response.statusCode = 404;
        }
        await request.response.close();
      });

      final target = PcRemotePolicy.parse(
        'https://127.0.0.1:${server.port}/r#p=ABCD1234',
      );

      // Wrong pin: handshake must fail closed and report the observed DER hash.
      final wrong = await runPcRemotePreflight(target, '00' * 32);
      expect(wrong.ok, isFalse);
      expect(wrong.pinMismatch, isTrue);
      expect(wrong.observedFingerprint, isNotNull);
      expect(wrong.observedFingerprint, hasLength(64));
      expect(wrong.message, contains('HTTPS 证书'));

      // Same observed fingerprint as the pin: self-signed cert accepted, health OK.
      final right = await runPcRemotePreflight(target, wrong.observedFingerprint);
      expect(right.ok, isTrue, reason: right.message);
    });
  });

  test('runPcRemotePreflight reports offline when nothing listens', () async {
    await _withRealHttp(() async {
      // Bind then close to get a port that is almost certainly refused.
      final probe = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      final port = probe.port;
      await probe.close(force: true);

      final target = PcRemotePolicy.parse('https://127.0.0.1:$port/r#p=ABCD1234');
      final result = await runPcRemotePreflight(target, '00' * 32);
      expect(result.ok, isFalse);
      expect(result.offline, isTrue);
      expect(result.message, contains('电脑远控离线'));
    });
  });

  test('runPcRemotePreflight refuses cleartext http targets before any probe', () async {
    const target = PcRemoteTarget(
      scheme: 'http',
      host: '192.168.1.9',
      port: 9413,
      origin: 'http://192.168.1.9:9413',
      pairCode: 'ABCD1234',
    );
    final result = await runPcRemotePreflight(target, '00' * 32);
    expect(result.ok, isFalse);
    expect(result.offline, isFalse);
    expect(result.message, contains('HTTPS'));
    expect(result.message, contains('明文'));
  });
}
