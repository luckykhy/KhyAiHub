import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/config/app_config.dart';
import 'package:khy_os_client/core/config/endpoint_defaults.dart';
import 'package:khy_os_client/ui/widgets/zen_key_binding_section.dart';

Widget _host(Widget child) => MaterialApp(home: Scaffold(body: child));

void main() {
  testWidgets('匿名档展示共享额度说明，并提供 Console 与测试入口', (tester) async {
    var opened = 0;
    var tested = 0;
    await tester.pumpWidget(_host(ZenKeyBindingSection(
      config: const AppConfigData(
        baseUrl: kOpencodeZenBaseUrl,
        apiKey: '',
        model: 'mimo-v2.6-flash-free',
      ),
      onOpenConsole: () async {
        opened++;
      },
      onTest: () async {
        tested++;
      },
      onClear: () async {},
    )));

    expect(find.text('匿名免费档'), findsOneWidget);
    expect(find.textContaining('共享匿名额度'), findsOneWidget);
    expect(find.text('清除 Key'), findsNothing);

    await tester.tap(find.text('打开 Console'));
    await tester.tap(find.text('测试连接'));
    expect(opened, 1);
    expect(tested, 1);
  });

  testWidgets('已绑定展示掩码，清除需要二次确认', (tester) async {
    var cleared = 0;
    await tester.pumpWidget(_host(ZenKeyBindingSection(
      config: const AppConfigData(
        baseUrl: kOpencodeZenBaseUrl,
        apiKey: 'sk-user-byok-1234567890',
        model: 'mimo-v2.6-flash-free',
      ),
      onOpenConsole: () async {},
      onTest: () async {},
      onClear: () async {
        cleared++;
      },
    )));

    expect(find.text('已绑定账号 Key'), findsOneWidget);
    expect(find.textContaining('sk-user-'), findsOneWidget);
    expect(find.textContaining('7890'), findsOneWidget);
    expect(find.textContaining('sk-user-byok-1234567890'), findsNothing);

    await tester.tap(find.text('清除 Key'));
    await tester.pumpAndSettle();
    expect(find.text('清除 OpenCode 账号 Key？'), findsOneWidget);
    expect(cleared, 0);

    await tester.tap(find.text('清除'));
    await tester.pumpAndSettle();
    expect(cleared, 1);
  });

  testWidgets('测试结果与保存中状态可见', (tester) async {
    await tester.pumpWidget(_host(ZenKeyBindingSection(
      config: const AppConfigData(
        baseUrl: kOpencodeZenBaseUrl,
        apiKey: 'sk-user-byok',
        model: 'mimo-v2.6-flash-free',
      ),
      saving: true,
      testResult: '连接成功',
      onOpenConsole: () async {},
      onTest: () async {},
      onClear: () async {},
    )));

    expect(find.text('连接成功'), findsOneWidget);
    final consoleButton = tester.widget<TextButton>(find.widgetWithText(TextButton, '打开 Console'));
    expect(consoleButton.onPressed, isNull);
  });
}
