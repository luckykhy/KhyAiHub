// F-06 permission-center test: the notification-listener access row shows an
// explicit 未授权/已授权 state and jumps to the system「通知使用权」settings.
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/ui/screens/permission_center_screen.dart';

const _channel = MethodChannel('com.khyos.khy_os_client/device');

class _Spy {
  bool notificationListener = false;
  bool screenCaptureReady = true;
  final List<String> methods = <String>[];
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  late _Spy spy;

  setUp(() {
    spy = _Spy();
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(_channel, (MethodCall call) async {
      spy.methods.add(call.method);
      switch (call.method) {
        case 'bridgeStatus':
          return <String, Object?>{
            'online': true,
            'port': 8896,
            'tokenMasked': '***',
            'tokenPersisted': true,
            'uiReady': true,
            'toolCount': 60,
            'overlayRunning': false,
            'overlayGranted': true,
            'allFiles': true,
            'pcReachable': true,
            'link': 'wss',
            'linkAuth': 'ok',
          };
        case 'checkPermissions':
          return <String, Object?>{
            'notifications': true,
            'overlay': true,
            'accessibility': true,
            'accessibilityEnabled': true,
            'notificationListener': spy.notificationListener,
          };
        case 'isScreenCaptureReady':
          return <String, Object?>{'ready': spy.screenCaptureReady};
        case 'elevationStatus':
          return <String, Object?>{
            'installed': true,
            'running': true,
            'online': false,
            'reason': '未授权',
          };
        case 'batteryStatus':
          return <String, Object?>{
            'manufacturer': 'stepx',
            'isIgnoringBatteryOptimizations': true,
            'isBackgroundRestricted': false,
            'autostartState': 'unknown',
            'restrictedSettingsLikely': false,
            'lastCheckAt': 1700000000000,
            'hasActionable': false,
          };
        case 'batteryGuideSteps':
          return <Map<Object?, Object?>>[];
        case 'requestNotificationListener':
          spy.notificationListener = true;
          return <String, Object?>{'requested': true};
        default:
          return null;
      }
    });
  });

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(_channel, null);
  });

  Future<void> pumpCenter(WidgetTester tester) async {
    tester.view.physicalSize = const Size(1200, 2670);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    await tester.pumpWidget(const MaterialApp(home: PermissionCenterScreen()));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
  }

  testWidgets('shows 通知使用权 row as 未授权 and jumps to system settings', (tester) async {
    await pumpCenter(tester);

    expect(find.text('通知使用权'), findsOneWidget);
    expect(
      find.textContaining('未授权：把手机通知镜像到电脑'),
      findsOneWidget,
    );
    expect(find.textContaining('5/6 已就绪'), findsOneWidget);
    expect(find.textContaining('通知使用权'), findsWidgets);

    final action = find.byKey(const Key('perm-notificationListener-action'));
    expect(action, findsOneWidget);
    await tester.tap(action);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));

    expect(spy.methods, contains('requestNotificationListener'));
    // Returning from the settings grant rechecks permissions.
    expect(spy.methods.where((m) => m == 'checkPermissions').length, greaterThan(1));
    expect(find.text('通知使用权：已授权'), findsNothing);
    expect(find.text('已授权'), findsOneWidget);
  });

  testWidgets('shows 已授权 when listener access is granted', (tester) async {
    spy.notificationListener = true;
    await pumpCenter(tester);

    expect(find.text('通知使用权'), findsOneWidget);
    expect(find.text('已授权'), findsOneWidget);
    expect(find.byKey(const Key('perm-notificationListener-action')), findsNothing);
    expect(find.textContaining('6/6 已就绪'), findsOneWidget);
  });
}
