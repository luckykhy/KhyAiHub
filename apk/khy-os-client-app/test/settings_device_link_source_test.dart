// F-02 settings display: target provenance (discovery/qr/manual) and the
// pending-enrollment wording for a discovery-saved target.
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/ui/screens/settings_screen_new.dart';
import 'package:khy_os_client/ui/theme/app_theme.dart';

void main() {
  const channel = MethodChannel('com.khyos.khy_os_client/device');

  void install(Map<String, Object?> responses) {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
      if (responses.containsKey(call.method)) return responses[call.method];
      return <Object?>{};
    });
  }

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, null);
  });

  Future<void> reveal(WidgetTester tester, Finder f) async {
    for (var i = 0; i < 60 && !tester.any(f); i++) {
      await tester.drag(find.byType(Scrollable).first, const Offset(0, -350));
      await tester.pumpAndSettle();
    }
    expect(tester.any(f), isTrue, reason: '滚了 60 次还没见到目标文案');
  }

  testWidgets('shows discovery provenance and pending-registration hint', (tester) async {
    install({
      'bridgeStatus': <String, Object?>{
        'online': false,
        'port': 0,
        'toolCount': 0,
        'overlayRunning': false,
        'overlayGranted': true,
        'allFiles': true,
        'uiReady': true,
        'link': 'file',
        'linkAuth': 'none',
        'linkEndpoint': 'wss://192.168.1.9:8792',
        'linkSource': 'discovery',
        'linkTicketPending': false,
        'certPinSha256': '',
        'certFp': '',
        'linkPinMatch': null,
      },
    });
    await tester.pumpWidget(
      MaterialApp(theme: AppTheme.dark(), home: const SettingsScreenNew()),
    );
    await tester.pumpAndSettle();

    await reveal(tester, find.textContaining('来源：局域网发现'));
    expect(find.textContaining('来源：局域网发现'), findsOneWidget);
    expect(
      find.textContaining('待登记：发现只保存目标地址'),
      findsOneWidget,
      reason: '发现只保存目标；设置页必须明确还差一次扫码票据登记',
    );
  });

  testWidgets('shows QR provenance and pending ticket wording', (tester) async {
    install({
      'bridgeStatus': <String, Object?>{
        'online': false,
        'port': 0,
        'toolCount': 0,
        'overlayRunning': false,
        'overlayGranted': true,
        'allFiles': true,
        'uiReady': true,
        'link': 'file',
        'linkAuth': 'rejected',
        'authCode': 'PAIR_WINDOW_CLOSED',
        'linkEndpoint': 'wss://192.168.1.9:8792',
        'linkSource': 'qr',
        'linkTicketPending': true,
        'certPinSha256': '',
        'certFp': '',
        'linkPinMatch': null,
      },
    });
    await tester.pumpWidget(
      MaterialApp(theme: AppTheme.dark(), home: const SettingsScreenNew()),
    );
    await tester.pumpAndSettle();

    await reveal(tester, find.textContaining('来源：扫码配对'));
    expect(find.textContaining('来源：扫码配对'), findsOneWidget);
    expect(find.textContaining('待登记：已保存配对票据'), findsOneWidget);
    expect(find.textContaining('PAIR_WINDOW_CLOSED'), findsOneWidget);
  });
}
