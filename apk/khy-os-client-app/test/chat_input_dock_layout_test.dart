import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/ui/screens/chat_screen_new.dart';
import 'package:khy_os_client/ui/theme/app_theme.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  const deviceChannel = MethodChannel('com.khyos.khy_os_client/device');
  const pathChannel = MethodChannel('plugins.flutter.io/path_provider');
  late Directory supportDir;

  setUp(() async {
    supportDir = await Directory.systemTemp.createTemp('chat-dock-layout-');
    FlutterSecureStorage.setMockInitialValues(<String, String>{});
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(pathChannel, (_) async => supportDir.path);
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(deviceChannel, (call) async {
          switch (call.method) {
            case 'isAccessibilityReady':
              return <String, Object?>{'ready': true, 'status': 'ready'};
            case 'isScreenCaptureReady':
              return <String, Object?>{'ready': false};
            case 'consumeSharedText':
              return '';
            default:
              return null;
          }
        });
  });

  tearDown(() async {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(deviceChannel, null);
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(pathChannel, null);
    await supportDir.delete(recursive: true);
  });

  Future<void> pumpChat(WidgetTester tester, Size size) async {
    tester.view.physicalSize = size;
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    await tester.pumpWidget(
      ProviderScope(
        child: MaterialApp(theme: AppTheme.dark(), home: const ChatScreenNew()),
      ),
    );
    await tester.pump(const Duration(milliseconds: 400));
  }

  void expectPrimaryControls() {
    expect(find.text('输入消息...'), findsOneWidget);
    expect(find.byIcon(Icons.send_rounded), findsOneWidget);
    expect(find.textContaining('目录 ·'), findsOneWidget);
    expect(find.byTooltip('截屏'), findsOneWidget);
    expect(find.byTooltip('主页'), findsOneWidget);
    expect(find.byTooltip('返回'), findsOneWidget);
    expect(find.byTooltip('更多能力与快捷操作'), findsOneWidget);
  }

  testWidgets('input dock stays compact and keeps all primary controls', (
    tester,
  ) async {
    await pumpChat(tester, const Size(390, 844));

    final dock = find.byKey(const Key('chat-input-dock'));
    final height = tester.getSize(dock).height;

    expect(height, lessThanOrEqualTo(152), reason: '输入坞高度=$height');
    expectPrimaryControls();
  });

  testWidgets('narrow screens keep the composer without overflow', (
    tester,
  ) async {
    await pumpChat(tester, const Size(360, 760));

    expect(tester.takeException(), isNull);
    expectPrimaryControls();
  });
}
