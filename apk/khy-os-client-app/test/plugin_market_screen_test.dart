import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/gateway/khyos_api.dart';
import 'package:khy_os_client/core/gateway/market_catalog.dart';
import 'package:khy_os_client/ui/screens/plugin_market_screen.dart';
import 'package:khy_os_client/ui/theme/app_theme.dart';

class _OfflineApi extends KhyOsApi {
  @override
  Future<KhyOsConnection?> loadConnection() async => null;
}

class _EmptyDirectClient implements MarketClientPort {
  @override
  Future<MarketCatalogPayload> load({bool force = false}) async => MarketCatalogPayload(
        ecosystems: const [],
        rules: const [],
        licenseGate: '',
        generatedAt: '',
        fetchedAt: '',
        refreshing: false,
        refreshStartedAt: '',
        refreshError: '',
        sources: const [],
        totals: null,
        degraded: '',
        warnings: const [],
      );

  @override
  Future<MarketInstallResult> install(
    Map<String, dynamic> entry, {
    Map<String, String> env = const {},
    Map<String, String> headers = const {},
  }) async => throw StateError('not used');

  @override
  Future<MarketInstallResult> uninstall(Map<String, dynamic> entry) async =>
      throw StateError('not used');
}

void main() {
  Future<void> pumpScreen(WidgetTester tester) async {
    await tester.pumpWidget(
      MaterialApp(
        theme: AppTheme.light(),
        home: Scaffold(
          body: PluginMarketScreen(api: _OfflineApi(), directClient: _EmptyDirectClient()),
        ),
      ),
    );
    await tester.pumpAndSettle();
  }

  Future<void> pumpRemoteScreen(WidgetTester tester) async {
    await pumpScreen(tester);
    await tester.tap(find.text('电脑连接'));
    await tester.pumpAndSettle();
  }

  testWidgets('手机直连无需电脑地址，可管理插件源', (tester) async {
    await pumpScreen(tester);
    expect(find.text('手机直连'), findsOneWidget);
    expect(find.text('管理插件源'), findsOneWidget);
    expect(find.text('后端地址'), findsNothing);
  });

  testWidgets('未连接电脑时地址页把两种状态说清楚', (tester) async {
    await pumpRemoteScreen(tester);
    expect(find.text('后端地址'), findsOneWidget);
    expect(find.text('配对内容（可选）'), findsOneWidget);
    expect(find.text('扫描配对码'), findsOneWidget);
    expect(find.text('连接并读取'), findsOneWidget);
  });

  testWidgets('扫到管理页二维码时当场拒绝，不发起网络请求', (tester) async {
    await pumpRemoteScreen(tester);
    await tester.enterText(
      find.widgetWithText(TextField, '后端地址'),
      '{"apiBaseUrl":"http://192.168.1.9:3000/admin/ai-gateway"}',
    );
    await tester.tap(find.text('连接并读取'));
    await tester.pumpAndSettle();
    expect(find.textContaining('管理页二维码'), findsOneWidget);
    expect(find.text('连接并读取'), findsOneWidget);
  });

  testWidgets('地址无法解析时报具体原因，而不是留一个空屏', (tester) async {
    await pumpRemoteScreen(tester);
    await tester.enterText(
      find.widgetWithText(TextField, '后端地址'),
      'http://[not-a-host',
    );
    await tester.tap(find.text('连接并读取'));
    await tester.pumpAndSettle();
    expect(find.textContaining('不是有效地址'), findsOneWidget);
  });
}
