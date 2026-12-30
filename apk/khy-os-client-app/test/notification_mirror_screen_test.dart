// F-06 notification mirror settings screen UI test: default off, explicit
// unauthorized state, whitelist multi-select and sensitive-block switch all
// travel through link_bg (mirrorGetState / mirrorConfig).
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/link_events.dart';
import 'package:khy_os_client/ui/screens/notification_mirror_screen.dart';
import 'package:khy_os_client/ui/theme/app_theme.dart';

const _deviceChannel = MethodChannel('com.khyos.khy_os_client/device');
const _linkBgChannel = MethodChannel('com.khyos.khy_os_client/link_bg');

void main() {
  late List<Map<String, dynamic>> calls;
  late Map<String, Object?> state;

  setUp(() {
    calls = <Map<String, dynamic>>[];
    state = <String, Object?>{
      'ok': true,
      'enabled': false,
      'authorized': false,
      'listener_connected': false,
      'whitelist': <String>[],
      'whitelist_count': 0,
      'block_sensitive': true,
      'blocked_count': 0,
      'seq': 0,
      'pending_count': 0,
      'last_status': '',
      'last_code': '',
      'last_message': '',
      'updated_at': 1,
    };
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(_deviceChannel, (call) async {
      if (call.method == 'listApps') {
        return <String, Object?>{
          'success': true,
          'apps': <Map<String, Object?>>[
            {'label': '聊天', 'package': 'com.example.chat'},
            {'label': '银行', 'package': 'com.icbc.mobile'},
          ],
        };
      }
      if (call.method == 'requestNotificationListener') {
        return <String, Object?>{'requested': true};
      }
      return <String, Object?>{
        'notifications': true,
        'overlay': true,
        'accessibility': true,
        'notificationListener': state['authorized'] == true,
      };
    });
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(_linkBgChannel, (call) async {
      calls.add(<String, dynamic>{
        'method': call.method,
        'args': call.arguments,
      });
      if (call.method == 'mirrorGetState') return state;
      if (call.method == 'getLinkSnapshot') {
        return <String, Object?>{'ok': true, 'mirror': state};
      }
      if (call.method == 'mirrorConfig') {
        final args = call.arguments as Map<Object?, Object?>;
        state = <String, Object?>{
          ...state,
          'enabled': args['enabled'] == true,
          'block_sensitive': args['blockSensitive'] == true,
          'whitelist': args['whitelist'] is List
              ? (args['whitelist'] as List).map((e) => e.toString()).toList()
              : <String>[],
          'whitelist_count': args['whitelist'] is List
              ? (args['whitelist'] as List).length
              : 0,
          'last_message': args['enabled'] == true
              ? '通知镜像已开启：等待新通知'
              : '通知镜像已关闭：停止读取与发送手机通知（默认关闭）',
        };
        return state;
      }
      return <Object?>{};
    });
  });

  tearDown(() async {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(_deviceChannel, null);
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(_linkBgChannel, null);
    await LinkEvents.resetForTest();
  });

  testWidgets('defaults off, shows unauthorized, toggles via link_bg', (tester) async {
    tester.view.physicalSize = const Size(1200, 2670);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    await tester.pumpWidget(
      MaterialApp(theme: AppTheme.dark(), home: const NotificationMirrorScreen()),
    );
    await tester.pumpAndSettle();

    expect(find.text('通知使用权：未授权'), findsOneWidget);
    expect(find.textContaining('未授权'), findsWidgets);
    final switchFinder = find.byKey(const Key('notification-mirror-switch'));
    expect(tester.widget<SwitchListTile>(switchFinder).value, isFalse);
    expect(find.textContaining('默认关闭'), findsWidgets);
    expect(
      find.textContaining('白名单为空：镜像全部应用'),
      findsOneWidget,
    );
    expect(
      tester
          .widget<SwitchListTile>(
            find.byKey(const Key('notification-mirror-block-sensitive-switch')),
          )
          .value,
      isTrue,
    );
    expect(
      calls.where((c) => c['method'] == 'mirrorGetState'),
      isNotEmpty,
      reason: 'screen state must come from link_bg mirrorGetState',
    );

    await tester.tap(switchFinder);
    await tester.pumpAndSettle();
    final configCalls =
        calls.where((c) => c['method'] == 'mirrorConfig').toList();
    expect(configCalls, hasLength(1));
    final args = configCalls.single['args'] as Map;
    expect(args['enabled'], isTrue);
    expect(args['blockSensitive'], isTrue);
    expect(tester.widget<SwitchListTile>(switchFinder).value, isTrue);

    // Whitelist multi-select: pick one app and send the updated whitelist.
    final whitelistTile =
        find.byKey(const Key('notification-whitelist-com.example.chat'));
    await tester.ensureVisible(whitelistTile);
    await tester.tap(whitelistTile);
    await tester.pumpAndSettle();
    final lastArgs =
        calls.where((c) => c['method'] == 'mirrorConfig').last['args'] as Map;
    expect(lastArgs['whitelist'], <String>['com.example.chat']);
  });
}
