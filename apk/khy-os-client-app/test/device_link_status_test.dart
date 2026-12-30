// F-01 status plumbing: native bridgeStatus → BridgeStatus, plus the new
// DeviceControl target writers and the Dart status snapshot fields.
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/bridge_link.dart';
import 'package:khy_os_client/core/services/bridge_link_tls.dart';
import 'package:khy_os_client/core/services/device_control.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const channel = MethodChannel('com.khyos.khy_os_client/device');

  void installMock(Future<Object?> Function(MethodCall call) handler) {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, handler);
  }

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, null);
  });

  group('BridgeStatus link fields', () {
    test('parses link/auth/lastPong/fingerprint/pending fields from native map', () async {
      installMock((call) async {
        if (call.method != 'bridgeStatus') return <Object?>{};
        return <String, Object?>{
          'online': true,
          'port': 8896,
          'link': 'wss',
          'linkAuth': 'ok',
          'authCode': '',
          'lastPongMs': 1766500000000,
          'lastPongAgeMs': 4200,
          'reconnectCount': 3,
          'certPinSha256': kPcLinkCertSha256,
          'certFp': kPcLinkCertSha256,
          'linkPinMatch': true,
          'linkTicketPending': false,
          'linkEndpoint': 'wss://192.168.1.9:8792',
          'linkSource': 'discovery',
        };
      });
      final st = await DeviceControl.bridgeStatus();
      expect(st.link, 'wss');
      expect(st.linkAuth, 'ok');
      expect(st.lastPongMs, 1766500000000);
      expect(st.lastPongAgeMs, 4200);
      expect(st.reconnectCount, 3);
      expect(st.certPinSha256, kPcLinkCertSha256);
      expect(st.certFp, kPcLinkCertSha256);
      expect(st.linkPinMatch, isTrue);
      expect(st.linkTicketPending, isFalse);
      expect(st.linkEndpoint, 'wss://192.168.1.9:8792');
      expect(st.linkSource, 'discovery');
    });

    test('keeps unknown pin match null and defaults when native omits fields', () async {
      installMock((call) async => <String, Object?>{'online': true, 'port': 8896});
      final st = await DeviceControl.bridgeStatus();
      expect(st.linkPinMatch, isNull);
      expect(st.lastPongAgeMs, -1);
      expect(st.link, '');
      expect(st.linkTicketPending, isFalse);
      expect(st.linkSource, '');
    });

    test('a rejected auth surfaces authCode instead of pretending online', () async {
      installMock((call) async => <String, Object?>{
            'online': true,
            'port': 8896,
            'link': 'file',
            'linkAuth': 'rejected',
            'authCode': 'device_not_enrolled',
          });
      final st = await DeviceControl.bridgeStatus();
      expect(st.link, 'file');
      expect(st.linkAuth, 'rejected');
      expect(st.authCode, 'device_not_enrolled');
    });
  });

  group('DeviceControl link target calls', () {
    test('bridgeLinkSetTarget forwards endpoint/ticket/fingerprint and parses ok', () async {
      MethodCall? seen;
      installMock((call) async {
        seen = call;
        return <String, Object?>{'ok': true, 'ticketPending': true};
      });
      final ok = await DeviceControl.bridgeLinkSetTarget(
        endpoint: 'wss://192.168.1.9:8792',
        ticket: 'ticket-abc',
        certFingerprint: kPcLinkCertSha256,
        source: 'discovery',
      );
      expect(ok, isTrue);
      expect(seen?.method, 'bridgeLinkSetTarget');
      expect(seen?.arguments['endpoint'], 'wss://192.168.1.9:8792');
      expect(seen?.arguments['ticket'], 'ticket-abc');
      expect(seen?.arguments['certFingerprint'], kPcLinkCertSha256);
      expect(seen?.arguments['source'], 'discovery');
    });

    test('bridgeLinkSetTarget reports failure when native rejects or throws', () async {
      installMock((call) async => <String, Object?>{'ok': false, 'code': 'invalid_endpoint'});
      expect(
        await DeviceControl.bridgeLinkSetTarget(endpoint: 'http://h:8792'),
        isFalse,
      );
      installMock((call) async => throw PlatformException(code: 'gone'));
      expect(
        await DeviceControl.bridgeLinkSetTarget(endpoint: 'wss://h:8792'),
        isFalse,
      );
    });

    test('bridgeLinkClearTarget parses ok', () async {
      installMock((call) async => <String, Object?>{'ok': true});
      expect(await DeviceControl.bridgeLinkClearTarget(), isTrue);
    });
  });

  group('BridgeLink.status snapshot', () {
    test('stores link/auth/pong/fingerprint fields like the native report', () {
      final s = ValueNotifierLike();
      s.set(
        connected: true,
        reconnectCount: 1,
        lastPongMs: 123,
        authState: 'ok',
        authCode: '',
        link: 'wss',
        endpoint: 'wss://h:8792',
        certPinSha256: kPcLinkCertSha256,
        certFp: kPcLinkCertSha256,
        pinMatch: true,
      );
      expect(s.link, 'wss');
      expect(s.authState, 'ok');
      expect(s.lastPongMs, 123);
      expect(s.certPinSha256, kPcLinkCertSha256);
      expect(s.certFp, kPcLinkCertSha256);
      expect(s.pinMatch, isTrue);
      expect(s.endpoint, 'wss://h:8792');
    });

    test('pinMatch defaults to null (unknown is not a match)', () {
      final s = ValueNotifierLike();
      expect(s.pinMatch, isNull);
      expect(s.link, 'file');
    });
  });
}
