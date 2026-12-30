import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/ui/screens/device_screen_new.dart';
import 'package:khy_os_client/ui/screens/settings_screen_new.dart';

/// 页签切回时必须重读「App 之外决定的状态」。
///
/// WHY THIS FILE EXISTS. `main.dart` hosts the four tabs in an `IndexedStack`,
/// which keeps every child alive and only repaints on switch — a State object
/// is never rebuilt, so `initState` runs exactly once per process. The
/// accessibility and screen-capture switches are decided OUTSIDE the app (the
/// system accessibility page, the MediaProjection grant), so they were only
/// re-read on `AppLifecycleState.resumed`.
///
/// Measured on the phone on 2026-10-27: with 无障碍服务 already enabled at the
/// OS level, the 设备 tab said 「已启用」 while the 设置 tab's switch still said
/// off — both screens call the same `DeviceControl.isAccessibilityReady()`. The
/// 设置 tab had simply been built earlier and never re-read. A toggle that
/// contradicts reality is worse than no toggle: the user taps it expecting
/// "off → on" and gets a confirmation dialog about writing a setting that is
/// already written.
///
/// The host now passes its tab index down as `visibleTick`, and each screen
/// re-reads in `didUpdateWidget` when it changes. These tests pin that, because
/// the failure mode is invisible in code review — nothing looks broken.
void main() {
  const channel = MethodChannel('com.khyos.khy_os_client/device');

  setUp(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
          switch (call.method) {
            case 'isAccessibilityReady':
              return <String, Object?>{'ready': false, 'status': 'not_ready'};
            case 'isScreenCaptureReady':
              return <String, Object?>{'ready': false, 'status': 'not_ready'};
            case 'accessibilitySetupAdvice':
              return <String, Object?>{'advice': '一键需要 sidecar 或 提权代理'};
            default:
              return null;
          }
        });
  });

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, null);
  });

  /// 把无障碍服务的就绪态翻过来，模拟用户在别的页面/系统设置里开了它。
  void mockA11yReady(bool ready) {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
          switch (call.method) {
            case 'isAccessibilityReady':
              return <String, Object?>{
                'ready': ready,
                'status': ready ? 'ready' : 'not_ready',
              };
            case 'isScreenCaptureReady':
              return <String, Object?>{'ready': false, 'status': 'not_ready'};
            case 'accessibilitySetupAdvice':
              return <String, Object?>{'advice': '一键需要 sidecar 或 提权代理'};
            default:
              return null;
          }
        });
  }

  Finder a11ySwitch() => find.byKey(const Key('a11y-switch'));

  /// 滚到「系统能力」区。要什么就滚到什么——见 accessibility_one_tap_test.dart
  /// 里对 ensureVisible 在「还没建出来」时会报错指错方向的说明。
  Future<void> scrollToSwitch(WidgetTester tester) async {
    for (var i = 0; i < 40 && !tester.any(a11ySwitch()); i++) {
      await tester.drag(find.byType(Scrollable).first, const Offset(0, -350));
      await tester.pumpAndSettle();
    }
    expect(tester.any(a11ySwitch()), isTrue, reason: '滚了 40 次还没见到无障碍开关');
    await tester.ensureVisible(a11ySwitch());
    await tester.pumpAndSettle();
  }

  bool switchIsOn(WidgetTester tester) =>
      tester.widget<Switch>(a11ySwitch()).value;

  testWidgets('设置页：切回本页会重读，开关不再和现实反着', (tester) async {
    await tester.pumpWidget(
      const MaterialApp(home: SettingsScreenNew(visibleTick: 0)),
    );
    await tester.pumpAndSettle();
    await scrollToSwitch(tester);
    expect(switchIsOn(tester), isFalse, reason: '初始 mock 就是关');

    // 用户在系统设置里把无障碍打开了（App 全程在前台，没有生命周期事件）。
    mockA11yReady(true);

    // 宿主页签索引变了 → 本页刚变成用户正在看的那一页。
    await tester.pumpWidget(
      const MaterialApp(home: SettingsScreenNew(visibleTick: 1)),
    );
    await tester.pumpAndSettle();

    expect(switchIsOn(tester), isTrue, reason: '切回设置页却没有重读，开关就会一直显示相反的答案');
  });

  testWidgets('设备页：切回本页同样重读', (tester) async {
    await tester.pumpWidget(
      const MaterialApp(home: DeviceScreenNew(visibleTick: 3)),
    );
    await tester.pumpAndSettle();
    expect(find.textContaining('未启用'), findsOneWidget, reason: '初始 mock 就是关');

    mockA11yReady(true);

    await tester.pumpWidget(
      const MaterialApp(home: DeviceScreenNew(visibleTick: 2)),
    );
    await tester.pumpAndSettle();

    expect(
      find.textContaining('未启用'),
      findsNothing,
      reason: '切回设备页却没有重读，卡片会说反话',
    );
    expect(find.textContaining('已启用'), findsWidgets);
  });

  testWidgets('设置页：前台等待系统重绑时自动刷新，不依赖切页', (tester) async {
    await tester.pumpWidget(
      const MaterialApp(home: SettingsScreenNew(visibleTick: 0)),
    );
    await tester.pumpAndSettle();
    await scrollToSwitch(tester);
    expect(switchIsOn(tester), isFalse);

    mockA11yReady(true);
    await tester.pump(const Duration(seconds: 2));
    await tester.pumpAndSettle();

    expect(switchIsOn(tester), isTrue, reason: '系统已绑定但页面仍显示旧状态');
  });

  testWidgets('设备页：前台等待系统重绑时自动刷新', (tester) async {
    await tester.pumpWidget(
      const MaterialApp(home: DeviceScreenNew(visibleTick: 3)),
    );
    await tester.pumpAndSettle();
    expect(find.textContaining('未启用'), findsOneWidget);

    mockA11yReady(true);
    await tester.pump(const Duration(seconds: 2));
    await tester.pumpAndSettle();

    expect(find.textContaining('未启用'), findsNothing);
    expect(find.textContaining('已启用'), findsWidgets);
  });

  testWidgets('tick 不变就不重读：刷新由「变成可见」驱动，不是每次重建', (tester) async {
    // 这条不是钉 bug，是钉语义：如果哪天改成每次 build 都回读，这个测试会
    // 失败，而那是一个需要被讨论的决定（每次重建都打 MethodChannel），
    // 不是可以悄悄发生的重构。
    await tester.pumpWidget(
      const MaterialApp(home: SettingsScreenNew(visibleTick: 0)),
    );
    await tester.pumpAndSettle();
    await scrollToSwitch(tester);
    expect(switchIsOn(tester), isFalse);

    mockA11yReady(true);

    await tester.pumpWidget(
      const MaterialApp(home: SettingsScreenNew(visibleTick: 0)),
    );
    await tester.pumpAndSettle();

    expect(
      switchIsOn(tester),
      isFalse,
      reason: 'tick 没变说明本页没有变成可见，此时重读是无谓的 IPC',
    );
  });

  testWidgets('设置页：resumed 也重读无障碍状态', (tester) async {
    await tester.pumpWidget(
      const MaterialApp(home: SettingsScreenNew(visibleTick: 0)),
    );
    await tester.pumpAndSettle();
    await scrollToSwitch(tester);
    expect(switchIsOn(tester), isFalse);

    mockA11yReady(true);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pumpAndSettle();

    expect(switchIsOn(tester), isTrue);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
  });

  testWidgets('未知状态不冒充未启用：设备卡与设置开关都不作权威断言', (tester) async {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
          if (call.method == 'isAccessibilityReady') {
            throw PlatformException(code: 'probe_failed');
          }
          return <String, Object?>{'ready': false};
        });

    await tester.pumpWidget(const MaterialApp(home: DeviceScreenNew()));
    await tester.pumpAndSettle();
    expect(find.textContaining('状态未知'), findsOneWidget);
    expect(find.textContaining('未启用'), findsNothing);
    expect(find.text('去检查'), findsOneWidget);

    await tester.pumpWidget(
      const MaterialApp(home: SettingsScreenNew(visibleTick: 1)),
    );
    await tester.pumpAndSettle();
    await scrollToSwitch(tester);
    expect(find.textContaining('状态未知'), findsWidgets);
    expect(find.text('未启用'), findsNothing);
    expect(tester.widget<Switch>(a11ySwitch()).onChanged, isNull);
  });

  test('AI 页源码契约：visibleTick/resumed 把陈旧 false 刷成 true，未知不冒充未授权', () {
    // ChatScreenNew 装载完整工具引擎/多个服务，实例化它会把本文件变成整套
    // 应用的集成测试。沿用源码契约测试，直接钉住状态机与文案这些回归点。
    final source = File('lib/ui/screens/chat_screen_new.dart')
        .readAsStringSync();
    expect(source, isNot(contains('late final Future<bool> _a11yReady')));
    expect(
      source,
      contains('AccessibilityStatus _a11yStatus = AccessibilityStatus.unknown'),
    );
    expect(source, contains('final generation = ++_a11yRequestGeneration'));
    expect(source, contains('generation != _a11yRequestGeneration'));
    expect(source, contains('setState(() => _a11yStatus = status)'));
    expect(source, contains('_syncA11yPolling();'));
    expect(source, contains('Timer.periodic(const Duration(seconds: 2)'));
    expect(source, contains('_a11yPollTimer?.cancel();'));
    expect(source, contains('visionStageObserver = _onVisionStage'));
    expect(source, contains('_activeStatus?.toolProgress(detail)'));
    expect(source, contains("case 'vision_locate':"));
    expect(source, contains("case 'vision_tap':"));
    expect(source, contains('Text(_a11yLabel, style: AppText.label'));
    expect(source, contains("AccessibilityStatus.ready => '无障碍已就绪'"));
    expect(source, contains("AccessibilityStatus.notReady => '无障碍未就绪'"));
    expect(source, contains("AccessibilityStatus.unknown => '无障碍状态未知'"));
    expect(source, isNot(contains('无障碍未授权')));
    expect(
      source,
      contains('AccessibilityStatus.unknown => palette.textSecondary'),
    );

    final initState = source.substring(source.indexOf('void initState()'));
    expect(
      initState.substring(0, initState.indexOf('@override')),
      contains('_refreshAccessibilityStatus();'),
    );
    final lifecycle = source.substring(
      source.indexOf('void didChangeAppLifecycleState'),
    );
    expect(
      lifecycle.substring(0, lifecycle.indexOf('@override')),
      contains('_refreshAccessibilityStatus();'),
    );
    final didUpdate = source.substring(source.indexOf('void didUpdateWidget'));
    expect(
      didUpdate.substring(0, didUpdate.indexOf('/// 把系统分享')),
      contains('_refreshAccessibilityStatus();'),
    );
    final sheet = source.substring(
      source.indexOf('Future<void> _moreCapabilitiesSheet'),
    );
    expect(
      sheet.substring(0, sheet.indexOf('await showModalBottomSheet<void>')),
      contains('await _refreshAccessibilityStatus();'),
    );

    for (final path in [
      'lib/ui/screens/device_screen_new.dart',
      'lib/ui/screens/settings_screen_new.dart',
    ]) {
      final screen = File(path).readAsStringSync();
      expect(screen, contains('Timer.periodic(const Duration(seconds: 2)'));
      expect(screen, contains('_a11yPollTimer?.cancel();'));
      expect(
        screen,
        contains('_appResumed = state == AppLifecycleState.resumed'),
      );
    }
  });
}
