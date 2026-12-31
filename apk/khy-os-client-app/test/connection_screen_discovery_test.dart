// F-02 connection screen: LAN discovery list, tap-to-save pending target,
// scan/paste one-time ticket path, and rejection paths.
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/gateway/khyos_api.dart';
import 'package:khy_os_client/core/gateway/pairing.dart';
import 'package:khy_os_client/core/services/bridge_link_tls.dart';
import 'package:khy_os_client/core/services/device_link_protocol.dart';
import 'package:khy_os_client/core/services/lan_discovery.dart';
import 'package:khy_os_client/ui/screens/connection_screen.dart';

const String _publicKey =
    'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEsQ2nzi4Z8UKVZWfWF+dzyNst6o0EHIgGFLNQggARGnlyN0MUG7s7FAL9UOE304MTb5Ikq1uU0DA0GMhwj/BVXA==';
const String _deviceId = 'd8e32686bbefd39f';

String _announcementJson() => jsonEncode(<String, dynamic>{
  'type': 'khy:discovery:announce',
  'protocol': 1,
  'apiBaseUrl': 'http://192.168.1.9:3000',
  'deviceLinkUrl': 'wss://192.168.1.9:8792',
  'wssPort': 8792,
  'certFingerprint': kPcLinkCertSha256,
  'publicKey': _publicKey,
  'deviceId': _deviceId,
  'deviceName': 'DESKTOP-KHY',
});

DiscoveredPc _discovered() => LanDiscoveryAnnouncement.parse(
  _announcementJson(),
  fromIp: '192.168.1.9',
  nowMs: 1000,
);

class _FakeApi extends KhyOsApi {
  bool verifyCalled = false;
  String? verifiedAddress;
  KhyOsConnection? savedConnection;

  @override
  Future<KhyOsConnection?> loadConnection() async => savedConnection;

  @override
  Future<void> saveConnection(KhyOsConnection conn) async {
    savedConnection = conn;
  }

  @override
  Future<List<String>> loadRememberedEndpoints() async => const <String>[];

  @override
  Future<bool> probeEndpoint(
    String apiBaseUrl, {
    Duration timeout = const Duration(seconds: 3),
  }) async => false;

  @override
  Future<void> verifyAndSave(String apiBaseUrl, {String? deviceId}) async {
    verifyCalled = true;
    verifiedAddress = apiBaseUrl;
    savedConnection = KhyOsConnection(
      apiBaseUrl: apiBaseUrl,
      deviceId: deviceId ?? '',
    );
  }
}

class _FakeDiscovery extends LanDiscoveryService {
  _FakeDiscovery(this._devices);

  final List<DiscoveredPc> _devices;
  bool started = false;
  bool stopped = false;

  @override
  List<DiscoveredPc> get devices => _devices;

  @override
  bool get running => started;

  @override
  Future<bool> start() async {
    started = true;
    return true;
  }

  @override
  Future<void> stop() async {
    stopped = true;
  }

  @override
  void addListener(void Function() listener) {}

  @override
  void removeListener(void Function() listener) {}
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const deviceChannel = MethodChannel('com.khyos.khy_os_client/device');

  late List<MethodCall> calls;

  void installDeviceMock({Map<String, Object?>? setTargetResult}) {
    calls = <MethodCall>[];
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(deviceChannel, (call) async {
          calls.add(call);
          if (call.method == 'bridgeLinkSetTarget') {
            return setTargetResult ??
                <String, Object?>{
                  'ok': true,
                  'ticketPending': false,
                  'source': 'discovery',
                };
          }
          return <String, Object?>{'ok': true};
        });
  }

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(deviceChannel, null);
  });

  Future<void> pumpFrames(WidgetTester tester) async {
    for (var i = 0; i < 6; i++) {
      await tester.pump(const Duration(milliseconds: 50));
    }
  }

  Future<void> pumpHome(
    WidgetTester tester, {
    required KhyOsApi api,
    required LanDiscoveryService discovery,
    VoidCallback? onConnected,
    bool pairingLinkOnly = false,
  }) async {
    tester.view.physicalSize = const Size(1080, 2400);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    await tester.pumpWidget(
      MaterialApp(
        home: ConnectionScreen(
          api: api,
          onConnected: onConnected ?? () {},
          discovery: discovery,
          pairingLinkOnly: pairingLinkOnly,
        ),
      ),
    );
    await pumpFrames(tester);
  }

  testWidgets(
    'pairingLinkOnly saves device-link target without backend HTTP verify',
    (tester) async {
      installDeviceMock();
      final api = _FakeApi();
      final discovery = _FakeDiscovery(<DiscoveredPc>[]);
      var connected = 0;
      await pumpHome(
        tester,
        api: api,
        discovery: discovery,
        onConnected: () => connected++,
        pairingLinkOnly: true,
      );

      final paste = jsonEncode(<String, dynamic>{
        'apiBaseUrl': 'http://192.168.1.9:3000',
        'deviceLinkUrl': 'wss://192.168.1.9:8792',
        'wssPort': 8792,
        'certFingerprint': kPcLinkCertSha256,
        'enrollTicket': 'a' * 32,
      });
      await tester.enterText(find.byType(TextField).first, paste);
      await tester.tap(find.text('Use Pairing Code'));
      await pumpFrames(tester);

      final targetCall = calls.firstWhere(
        (c) => c.method == 'bridgeLinkSetTarget',
      );
      final args = targetCall.arguments as Map;
      expect(args['endpoint'], 'wss://192.168.1.9:8792');
      expect(args['ticket'], 'a' * 32);
      expect(args['certFingerprint'], kPcLinkCertSha256);
      expect(api.verifyCalled, isFalse, reason: '快捷配对不应因电脑端 HTTP 后端不在线而失败');
      expect(find.textContaining('电脑端配对信息已保存'), findsOneWidget);
      expect(connected, 1);
    },
  );

  testWidgets(
    'pairing payload token is persisted for authenticated backend APIs',
    (tester) async {
      installDeviceMock();
      final api = _FakeApi();
      final discovery = _FakeDiscovery(<DiscoveredPc>[]);
      var connected = 0;
      await pumpHome(
        tester,
        api: api,
        discovery: discovery,
        onConnected: () => connected++,
      );

      final paste = jsonEncode(<String, dynamic>{
        'apiBaseUrl': 'http://192.168.1.9:3000',
        'accessToken': 'local-test-token',
      });
      await tester.enterText(find.byType(TextField).first, paste);
      await tester.tap(find.text('Use Pairing Code'));
      await pumpFrames(tester);

      expect(api.verifyCalled, isTrue);
      expect(api.savedConnection?.accessToken, 'local-test-token');
      expect(connected, 1);
    },
  );

  testWidgets(
    'lists discovered PCs and tap saves only the wss target + pending state',
    (tester) async {
      installDeviceMock();
      final api = _FakeApi();
      final discovery = _FakeDiscovery(<DiscoveredPc>[_discovered()]);
      var connected = 0;
      await pumpHome(
        tester,
        api: api,
        discovery: discovery,
        onConnected: () => connected++,
      );

      expect(discovery.started, isTrue);
      expect(find.text('DESKTOP-KHY'), findsOneWidget);
      expect(find.textContaining('wss://192.168.1.9:8792'), findsWidgets);

      await tester.tap(
        find.byKey(const Key('discovered-select-id:$_deviceId')),
      );
      await pumpFrames(tester);

      final targetCalls = calls
          .where((c) => c.method == 'bridgeLinkSetTarget')
          .toList();
      expect(targetCalls, hasLength(1));
      final args = targetCalls.single.arguments as Map;
      expect(args['endpoint'], 'wss://192.168.1.9:8792');
      expect(args['ticket'], '', reason: '发现只保存目标；票据必须来自扫码');
      expect(args['certFingerprint'], kPcLinkCertSha256);
      expect(args['source'], 'discovery');
      expect(
        find.byKey(const Key('discovery-pending-confirm')),
        findsOneWidget,
      );
      expect(find.textContaining('待登记'), findsWidgets);
      expect(connected, 0, reason: '发现点选不等于配对完成，不能跳进已连接');
      expect(api.verifyCalled, isFalse, reason: '不得把发现地址当 API 根直接连');
    },
  );

  testWidgets(
    'rejects a discovered PC whose fingerprint does not match the pin',
    (tester) async {
      installDeviceMock();
      final base = _discovered();
      final forged = DiscoveredPc(
        payload: PairingPayload(
          apiBaseUrl: base.apiBaseUrl,
          deviceId: base.payload.deviceId,
          deviceLinkUrl: base.endpoint,
          certFingerprint: '00' * 32,
          wssPort: base.payload.wssPort,
          publicKey: _publicKey,
          discoveryProtocol: DeviceLinkLimits.discoveryProtocol,
          deviceName: 'FORGED',
        ),
        raw: base.raw,
        lastSeenMs: base.lastSeenMs,
      );
      final discovery = _FakeDiscovery(<DiscoveredPc>[forged]);
      await pumpHome(tester, api: _FakeApi(), discovery: discovery);

      await tester.tap(find.byKey(Key('discovered-select-${base.key}')));
      await pumpFrames(tester);

      expect(calls.where((c) => c.method == 'bridgeLinkSetTarget'), isEmpty);
      expect(find.byKey(const Key('connection-error')), findsOneWidget);
      expect(find.textContaining('证书指纹与 App 内置 pin 不一致'), findsWidgets);
      expect(find.byKey(const Key('discovery-pending-confirm')), findsNothing);
    },
  );

  testWidgets(
    'normal scan with a valid ticket saves link target without backend HTTP verify',
    (tester) async {
      installDeviceMock();
      final api = _FakeApi();
      final discovery = _FakeDiscovery(const <DiscoveredPc>[]);
      var connected = 0;
      await pumpHome(
        tester,
        api: api,
        discovery: discovery,
        onConnected: () => connected++,
      );

      final ticket = 'a1' * 16; // 32 hex chars
      final payload = jsonEncode(<String, dynamic>{
        'apiBaseUrl': 'http://192.168.1.9:3000',
        'deviceLinkUrl': 'wss://192.168.1.9:8792',
        'certFingerprint': kPcLinkCertSha256,
        'enrollTicket': ticket,
      });
      await tester.enterText(find.byType(TextField).first, payload);
      await tester.tap(find.text('Use Pairing Code'));
      await pumpFrames(tester);

      final targetCalls = calls
          .where((c) => c.method == 'bridgeLinkSetTarget')
          .toList();
      expect(targetCalls, hasLength(1));
      final args = targetCalls.single.arguments as Map;
      expect(args['ticket'], ticket);
      expect(args['source'], 'qr');
      expect(args['certFingerprint'], kPcLinkCertSha256);
      expect(
        api.verifyCalled,
        isFalse,
        reason: 'link 载荷已保存 WSS 目标，不应再被 HTTP 后端可达性卡住',
      );
      expect(connected, 1);
    },
  );

  testWidgets('legacy API-only QR still verifies the HTTP backend', (
    tester,
  ) async {
    installDeviceMock();
    final api = _FakeApi();
    final discovery = _FakeDiscovery(const <DiscoveredPc>[]);
    var connected = 0;
    await pumpHome(
      tester,
      api: api,
      discovery: discovery,
      onConnected: () => connected++,
    );

    final payload = jsonEncode(<String, dynamic>{
      'apiBaseUrl': 'http://192.168.1.9:3000',
    });
    await tester.enterText(find.byType(TextField).first, payload);
    await tester.tap(find.text('Use Pairing Code'));
    await pumpFrames(tester);

    expect(calls.where((c) => c.method == 'bridgeLinkSetTarget'), isEmpty);
    expect(api.verifyCalled, isTrue);
    expect(api.verifiedAddress, 'http://192.168.1.9:3000');
    expect(connected, 1);
  });

  testWidgets(
    'rejects a malformed enrollment ticket before saving any target',
    (tester) async {
      installDeviceMock();
      final api = _FakeApi();
      final discovery = _FakeDiscovery(const <DiscoveredPc>[]);
      await pumpHome(tester, api: api, discovery: discovery);

      final payload = jsonEncode(<String, dynamic>{
        'apiBaseUrl': 'http://192.168.1.9:3000',
        'deviceLinkUrl': 'wss://192.168.1.9:8792',
        'certFingerprint': kPcLinkCertSha256,
        'enrollTicket': 'ticket-abc',
      });
      await tester.enterText(find.byType(TextField).first, payload);
      await tester.tap(find.text('Use Pairing Code'));
      await pumpFrames(tester);

      expect(calls.where((c) => c.method == 'bridgeLinkSetTarget'), isEmpty);
      expect(find.byKey(const Key('connection-error')), findsOneWidget);
      expect(find.textContaining('配对票据格式无效'), findsWidgets);
      expect(api.verifyCalled, isFalse);
    },
  );

  testWidgets('rejects a QR whose fingerprint does not match the pin', (
    tester,
  ) async {
    installDeviceMock();
    final api = _FakeApi();
    final discovery = _FakeDiscovery(const <DiscoveredPc>[]);
    await pumpHome(tester, api: api, discovery: discovery);

    final payload = jsonEncode(<String, dynamic>{
      'apiBaseUrl': 'http://192.168.1.9:3000',
      'deviceLinkUrl': 'wss://192.168.1.9:8792',
      'certFingerprint': '00' * 32,
      'enrollTicket': 'b2' * 16,
    });
    await tester.enterText(find.byType(TextField).first, payload);
    await tester.tap(find.text('Use Pairing Code'));
    await pumpFrames(tester);

    expect(calls.where((c) => c.method == 'bridgeLinkSetTarget'), isEmpty);
    expect(find.textContaining('证书指纹与 App 内置 pin 不一致'), findsWidgets);
    expect(api.verifyCalled, isFalse);
  });
}
