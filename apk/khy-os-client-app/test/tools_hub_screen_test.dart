import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/ui/screens/tools_hub_screen.dart';
import 'package:khy_os_client/ui/theme/app_theme.dart';

const _channel = MethodChannel('com.khyos.khy_os_client/device');

Future<void> _pumpHub(WidgetTester tester) async {
  await tester.binding.setSurfaceSize(const Size(800, 10000));
  addTearDown(() => tester.binding.setSurfaceSize(null));
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.resetDevicePixelRatio);
  TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
      .setMockMethodCallHandler(_channel, (call) async {
        if (call.method == 'bridgeTools') {
          return <String, dynamic>{
            'tools': <String>['ls', 'input', 'ui_tap'],
            'sidecar': true,
          };
        }
        return null;
      });
  addTearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(_channel, null);
  });
  await tester.pumpWidget(
    MaterialApp(theme: AppTheme.light(), home: const ToolsHubScreen()),
  );
  await tester.pumpAndSettle();
}

Future<void> _reveal(WidgetTester tester, Finder target) async {
  expect(target.evaluate(), isNotEmpty, reason: '目标应在高视口测试中建树');
  await tester.ensureVisible(target.first);
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('keeps all tabs and live registry/bridge counts', (tester) async {
    await _pumpHub(tester);

    for (final label in ['本机工具', '桥', '插件市场', '智能体']) {
      expect(find.widgetWithText(Tab, label), findsOneWidget);
    }
    expect(
      find.textContaining(RegExp(r'^本机 \d+ 个 · 桥 3 个 · 智能体 \d+ 个$')),
      findsOneWidget,
    );
    for (final label in ['屏幕与手势', '执行', '打开应用']) {
      final target = find.text(label);
      await _reveal(tester, target);
      expect(target, findsOneWidget);
    }
  });

  testWidgets(
    'local tool details stay collapsed with an expanded semantics state',
    (tester) async {
      await _pumpHub(tester);
      final semantics = tester.ensureSemantics();
      final toggle = find.byKey(const ValueKey('details-本机工具-打开应用'));
      await _reveal(tester, toggle);

      expect(find.text('打开应用'), findsOneWidget);
      expect(find.text('下一步：在对话中说出要打开的应用'), findsOneWidget);
      expect(find.text('open_app'), findsNothing);
      expect(find.textContaining('打开手机上的任意应用（统一入口）'), findsNothing);
      expect(
        tester.getSemantics(
          find.ancestor(of: toggle, matching: find.byType(Semantics)).first,
        ),
        matchesSemantics(
          hasExpandedState: true,
          isExpanded: false,
          isButton: true,
          hasEnabledState: true,
          isEnabled: true,
        ),
      );

      await tester.tap(toggle);
      await tester.pumpAndSettle();

      expect(find.text('open_app'), findsOneWidget);
      expect(find.textContaining('打开手机上的任意应用（统一入口）'), findsOneWidget);
      expect(
        tester.getSemantics(
          find.ancestor(of: toggle, matching: find.byType(Semantics)).first,
        ),
        matchesSemantics(
          hasExpandedState: true,
          isExpanded: true,
          isButton: true,
          hasEnabledState: true,
          isEnabled: true,
        ),
      );
      expect(tester.getSize(toggle).height, greaterThanOrEqualTo(48));

      await tester.tap(toggle);
      await tester.pumpAndSettle();
      expect(find.text('open_app'), findsNothing);
      semantics.dispose();
    },
  );

  testWidgets(
    'bridge names remain reachable without crowding the default view',
    (tester) async {
      await _pumpHub(tester);
      await tester.tap(find.widgetWithText(Tab, '桥'));
      await tester.pumpAndSettle();

      expect(find.text('桥已就绪 · shell 层级 · 系统操作可用'), findsOneWidget);
      expect(find.text('列出目录'), findsOneWidget);
      expect(find.text('输入文字或按键'), findsOneWidget);
      expect(find.text('点击界面'), findsOneWidget);
      expect(find.text('ls'), findsNothing);
      expect(find.text('input'), findsNothing);
      expect(find.text('ui_tap'), findsNothing);

      final toggle = find.byKey(const ValueKey('details-桥工具-列出目录'));
      await _reveal(tester, toggle);
      await tester.tap(toggle);
      await tester.pumpAndSettle();
      expect(find.text('ls'), findsOneWidget);
    },
  );

  testWidgets('agent summaries lead and long notes remain available', (
    tester,
  ) async {
    await _pumpHub(tester);
    await tester.tap(find.widgetWithText(Tab, '智能体'));
    await tester.pumpAndSettle();

    expect(find.text('可调用的智能体'), findsOneWidget);
    expect(find.text('内置子智能体'), findsOneWidget);
    final step = find.byKey(const ValueKey('details-智能体使用步骤-从配置到执行'));
    await _reveal(tester, step);
    expect(find.text('配好 API → 在 AI 页对话 → 按提示完成授权'), findsOneWidget);
    expect(find.textContaining('经桥反代。提问期间它必须留在前台'), findsNothing);

    final agentToggle = find.byKey(const ValueKey('details-智能体-amoo'));
    await _reveal(tester, agentToggle);
    await tester.tap(agentToggle);
    await tester.pumpAndSettle();
    expect(find.textContaining('经桥反代。提问期间它必须留在前台'), findsOneWidget);
    expect(find.textContaining('一条"已验证"的观察在类型上就必然带着证据 JSON'), findsNothing);

    final subagentToggle = find.byKey(const ValueKey('details-内置子智能体分工说明-内置子智能体怎么分工'));
    await _reveal(tester, subagentToggle);
    await tester.tap(subagentToggle);
    await tester.pumpAndSettle();
    expect(find.textContaining('一条"已验证"的观察在类型上就必然带着证据 JSON'), findsOneWidget);
  });
}
