import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/ui/widgets/amoo_keepalive_card.dart';

void main() {
  const keepaliveChannel = MethodChannel(
    'com.khyos.khy_os_client/amoo_keepalive',
  );
  const deviceChannel = MethodChannel('com.khyos.khy_os_client/device');

  TestWidgetsFlutterBinding.ensureInitialized();

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(keepaliveChannel, null);
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(deviceChannel, null);
  });

  testWidgets('默认开启并分开展示 listener 与 backend 健康', (tester) async {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(keepaliveChannel, (call) async {
          if (call.method == 'amooKeepaliveStatus') {
            return <String, Object?>{
              'enabled': true,
              'state': 'HEALTHY',
              'listener_healthy': true,
              'backend_healthy': false,
              'consecutive_failures': 2,
              'reconnect_count': 3,
              'active_requests': 1,
              'network_generation': 4,
              'thaw_alarm': true,
              'wake_lock': false,
              'error_code': 'agentbus_unreachable',
            };
          }
          return <String, Object?>{};
        });
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(deviceChannel, (call) async {
          if (call.method == 'batteryStatus') {
            return <String, Object?>{
              'isIgnoringBatteryOptimizations': true,
              'isBackgroundRestricted': false,
              'autostartState': 'allowed',
              'hasActionable': false,
            };
          }
          return <String, Object?>{};
        });

    await tester.pumpWidget(
      const MaterialApp(home: Scaffold(body: AmooKeepaliveCard())),
    );
    await tester.pumpAndSettle();

    expect(find.text('健康'), findsOneWidget);
    expect(find.text('HTTP listener'), findsOneWidget);
    expect(find.text('Amoo 后端'), findsOneWidget);
    expect(find.text('正常'), findsOneWidget);
    expect(find.text('异常'), findsOneWidget);
    expect(find.text('2 / 3'), findsOneWidget);
    expect(find.text('agentbus_unreachable'), findsOneWidget);
    expect(find.textContaining('尚未加入电池优化白名单'), findsNothing);
    expect(
      tester
          .widget<SwitchListTile>(
            find.byKey(const Key('amoo-keepalive-switch')),
          )
          .value,
      isTrue,
    );

    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('关闭保活只发送 opt-out，不触碰桥或 VPN', (tester) async {
    Object? arguments;
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(keepaliveChannel, (call) async {
          if (call.method == 'amooKeepaliveStatus') {
            return <String, Object?>{'enabled': true, 'state': 'HEALTHY'};
          }
          if (call.method == 'setAmooKeepaliveEnabled') {
            arguments = call.arguments;
            return <String, Object?>{'enabled': false, 'state': 'DISABLED'};
          }
          return <String, Object?>{};
        });
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(deviceChannel, (call) async {
          if (call.method == 'batteryStatus') {
            return <String, Object?>{
              'isIgnoringBatteryOptimizations': true,
              'isBackgroundRestricted': false,
            };
          }
          return <String, Object?>{};
        });

    await tester.pumpWidget(
      const MaterialApp(home: Scaffold(body: AmooKeepaliveCard())),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('amoo-keepalive-switch')));
    await tester.pumpAndSettle();

    expect(arguments, isA<Map>());
    expect((arguments as Map)['enabled'], isFalse);
    expect(find.text('已关闭'), findsOneWidget);

    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('立即重试调用 native kick', (tester) async {
    final calls = <String>[];
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(keepaliveChannel, (call) async {
          calls.add(call.method);
          if (call.method == 'amooKeepaliveStatus') {
            return <String, Object?>{
              'enabled': true,
              'state': 'DEGRADED',
              'listener_healthy': true,
              'backend_healthy': false,
            };
          }
          if (call.method == 'amooKeepaliveKick') {
            return <String, Object?>{
              'enabled': true,
              'state': 'STARTING',
              'listener_healthy': true,
              'backend_healthy': false,
            };
          }
          return <String, Object?>{};
        });
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(deviceChannel, (call) async {
          if (call.method == 'batteryStatus') {
            return <String, Object?>{
              'isIgnoringBatteryOptimizations': true,
              'isBackgroundRestricted': false,
            };
          }
          return <String, Object?>{};
        });

    await tester.pumpWidget(
      const MaterialApp(home: Scaffold(body: AmooKeepaliveCard())),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('amoo-keepalive-kick')));
    await tester.pumpAndSettle();

    expect(calls, contains('amooKeepaliveKick'));
    expect(find.text('检查中'), findsOneWidget);

    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('电池指引只打开系统确认页并重新检测', (tester) async {
    final calls = <String>[];
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(keepaliveChannel, (call) async {
          if (call.method == 'amooKeepaliveStatus') {
            return <String, Object?>{'enabled': true, 'state': 'HEALTHY'};
          }
          return <String, Object?>{};
        });
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(deviceChannel, (call) async {
          calls.add(call.method);
          if (call.method == 'batteryStatus') {
            return <String, Object?>{
              'isIgnoringBatteryOptimizations': false,
              'isBackgroundRestricted': false,
            };
          }
          if (call.method == 'requestIgnoreBatteryOptimizations') {
            return <String, Object?>{
              'opened': true,
              'via': 'system',
              'message': 'opened',
            };
          }
          return <String, Object?>{};
        });

    await tester.pumpWidget(
      const MaterialApp(home: Scaffold(body: AmooKeepaliveCard())),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.text('电池优化指引'));
    await tester.pumpAndSettle();

    expect(calls, contains('requestIgnoreBatteryOptimizations'));
    expect(
      calls.where((method) => method == 'batteryStatus').length,
      greaterThanOrEqualTo(2),
    );

    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('旧 APK 缺少 channel 时显示不受支持而不崩溃', (tester) async {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(keepaliveChannel, (call) async {
          throw MissingPluginException('old apk');
        });
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(deviceChannel, (call) async {
          if (call.method == 'batteryStatus') {
            return <String, Object?>{
              'isIgnoringBatteryOptimizations': true,
              'isBackgroundRestricted': false,
            };
          }
          return <String, Object?>{};
        });

    await tester.pumpWidget(
      const MaterialApp(home: Scaffold(body: AmooKeepaliveCard())),
    );
    await tester.pumpAndSettle();

    expect(find.text('不受支持'), findsOneWidget);
    expect(find.textContaining('请更新后再试'), findsOneWidget);
    expect(find.byKey(const Key('amoo-keepalive-kick')), findsNothing);

    await tester.pumpWidget(const SizedBox());
  });
}
