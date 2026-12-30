import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/ui/widgets/amoo_mitm_card.dart';

void main() {
  const channel = MethodChannel('com.khyos.khy_os_client/device');

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, null);
  });

  testWidgets('默认关闭，普通状态不回传配对码', (tester) async {
    final calls = <String>[];
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
          calls.add(call.method);
          if (call.method == 'amooMitmStatus') {
            return <String, Object?>{
              'ok': true,
              'state': 'off',
              'running': false,
              'backend': 'device',
              'relay_auth_ready': true,
            };
          }
          return <String, Object?>{};
        });
    await tester.pumpWidget(
      const MaterialApp(home: Scaffold(body: AmooMitmCard())),
    );
    await tester.pumpAndSettle();
    expect(find.text('未开启'), findsOneWidget);
    expect(find.text('开启'), findsOneWidget);
    expect(calls, ['amooMitmStatus']);
  });

  testWidgets('取消确认不会发起启动', (tester) async {
    final calls = <String>[];
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
          calls.add(call.method);
          if (call.method == 'amooMitmStatus') {
            return <String, Object?>{
              'state': 'off',
              'running': false,
              'backend': 'device',
            };
          }
          return <String, Object?>{};
        });
    await tester.pumpWidget(
      const MaterialApp(home: Scaffold(body: AmooMitmCard())),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.text('开启'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('取消'));
    await tester.pumpAndSettle();
    expect(calls, isNot(contains('amooMitmStart')));
  });

  testWidgets('明确同意后启动参数带 consent=true', (tester) async {
    Object? startArgs;
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
          if (call.method == 'amooMitmStatus') {
            return <String, Object?>{
              'state': 'off',
              'running': false,
              'backend': 'device',
            };
          }
          if (call.method == 'amooMitmStart') {
            startArgs = call.arguments;
            return <String, Object?>{'ok': true, 'state': 'starting'};
          }
          return <String, Object?>{};
        });
    await tester.pumpWidget(
      const MaterialApp(home: Scaffold(body: AmooMitmCard())),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.text('开启'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('同意并继续'));
    await tester.pumpAndSettle();
    expect(startArgs, isA<Map>());
    expect((startArgs as Map)['consent'], isTrue);
    expect((startArgs as Map)['backend'], 'device');
  });

  testWidgets('配对码只在二次确认后显示一次', (tester) async {
    final calls = <String>[];
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
          calls.add(call.method);
          if (call.method == 'amooMitmStatus') {
            return <String, Object?>{
              'state': 'off',
              'running': false,
              'backend': 'device',
              'relay_auth_ready': true,
            };
          }
          if (call.method == 'amooMitmRevealRelayToken') {
            return <String, Object?>{
              'ok': true,
              'relay_token': 'one-time-test-code',
            };
          }
          return <String, Object?>{};
        });
    await tester.pumpWidget(
      const MaterialApp(home: Scaffold(body: AmooMitmCard())),
    );
    await tester.pumpAndSettle();
    expect(calls, isNot(contains('amooMitmRevealRelayToken')));
    await tester.tap(find.text('显示 PC 配对码'));
    await tester.pumpAndSettle();
    expect(calls, isNot(contains('amooMitmRevealRelayToken')));
    await tester.tap(find.text('显示一次'));
    await tester.pumpAndSettle();
    expect(calls, contains('amooMitmRevealRelayToken'));
    expect(find.text('one-time-test-code'), findsOneWidget);
  });
}
