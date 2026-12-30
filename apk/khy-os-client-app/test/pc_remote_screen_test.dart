// F-03 native remote-control screen: origin-bound token, expiry clearing,
// viewer downgrade copy, offline state and certificate pin parameters.
import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/bridge_link_tls.dart';
import 'package:khy_os_client/core/services/pc_remote_policy.dart';
import 'package:khy_os_client/core/services/pc_remote_session_store.dart';
import 'package:khy_os_client/ui/screens/pc_remote_screen.dart';

class _MemoryAdapter implements PcRemoteStorageAdapter {
  final Map<String, String> values = <String, String>{};

  @override
  Future<String?> read(String key) async => values[key];

  @override
  Future<void> write(String key, String value) async {
    values[key] = value;
  }

  @override
  Future<void> delete(String key) async {
    values.remove(key);
  }
}

Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 8; i += 1) {
    await tester.pump(const Duration(milliseconds: 20));
  }
}

void main() {
  const origin = 'https://192.168.1.9:9417';
  const url = 'https://192.168.1.9:9417/r#p=ABCD1234';

  testWidgets('same-origin stored token is passed to the WebView with pinned cert pin',
      (tester) async {
    final adapter = _MemoryAdapter();
    final store = PcRemoteSessionStore(adapter: adapter);
    await store.save(
      origin: origin,
      token: 'old-token-123',
      role: 'operator',
      savedAtMs: 1700000000000,
    );
    final events = StreamController<dynamic>.broadcast();
    addTearDown(events.close);
    Map<String, Object?>? captured;
    var preflightCalls = 0;

    await tester.pumpWidget(MaterialApp(
      home: PcRemoteScreen(
        url: url,
        sessionStore: store,
        eventStream: events.stream,
        preflight: (target, pin) async {
          preflightCalls += 1;
          expect(target.origin, origin);
          expect(pin, kPcLinkCertSha256);
          return const PcRemotePreflightResult.ok();
        },
        webViewBuilder: (context, params) {
          captured = params;
          return const Text('remote-webview');
        },
      ),
    ));
    await _settle(tester);

    expect(preflightCalls, 1);
    expect(captured, isNotNull);
    expect(captured!['url'], url);
    expect(captured!['origin'], origin);
    expect(captured!['storedToken'], 'old-token-123');
    expect(captured!['certPinSha256'], kPcLinkCertSha256);
    expect(find.text('remote-webview'), findsOneWidget);
  });

  testWidgets('a token stored under another private origin is not passed', (tester) async {
    final adapter = _MemoryAdapter();
    final store = PcRemoteSessionStore(adapter: adapter);
    await store.save(
      origin: 'https://192.168.1.10:9417',
      token: 'token-for-other-host',
      role: 'operator',
    );
    final events = StreamController<dynamic>.broadcast();
    addTearDown(events.close);
    Map<String, Object?>? captured;

    await tester.pumpWidget(MaterialApp(
      home: PcRemoteScreen(
        url: url,
        sessionStore: store,
        eventStream: events.stream,
        preflight: (target, pin) async => const PcRemotePreflightResult.ok(),
        webViewBuilder: (context, params) {
          captured = params;
          return const Text('remote-webview');
        },
      ),
    ));
    await _settle(tester);

    expect(captured, isNotNull);
    expect(captured!.containsKey('storedToken'), isFalse);
    expect(captured!['origin'], origin);
  });

  testWidgets('a corrupted stored record with a mismatched origin is ignored', (tester) async {
    final adapter = _MemoryAdapter();
    final key = PcRemoteSessionStore.keyFor(origin)!;
    adapter.values[key] = jsonEncode({
      'origin': 'https://192.168.1.10:9417',
      'token': 'stolen-token',
      'role': 'operator',
      'savedAtMs': 1,
    });
    final events = StreamController<dynamic>.broadcast();
    addTearDown(events.close);
    Map<String, Object?>? captured;

    await tester.pumpWidget(MaterialApp(
      home: PcRemoteScreen(
        url: url,
        sessionStore: PcRemoteSessionStore(adapter: adapter),
        eventStream: events.stream,
        preflight: (target, pin) async => const PcRemotePreflightResult.ok(),
        webViewBuilder: (context, params) {
          captured = params;
          return const Text('remote-webview');
        },
      ),
    ));
    await _settle(tester);

    expect(captured, isNotNull);
    expect(captured!.containsKey('storedToken'), isFalse);
  });

  testWidgets('SESSION_EXPIRED clears the stored token and shows a rescan prompt',
      (tester) async {
    final adapter = _MemoryAdapter();
    final store = PcRemoteSessionStore(adapter: adapter);
    await store.save(origin: origin, token: 'old-token-123', role: 'operator');
    final events = StreamController<dynamic>.broadcast();
    addTearDown(events.close);
    Map<String, Object?>? captured;

    await tester.pumpWidget(MaterialApp(
      home: PcRemoteScreen(
        url: url,
        sessionStore: store,
        eventStream: events.stream,
        preflight: (target, pin) async => const PcRemotePreflightResult.ok(),
        webViewBuilder: (context, params) {
          captured = params;
          return const Text('remote-webview');
        },
      ),
    ));
    await _settle(tester);
    expect(captured!['storedToken'], 'old-token-123');

    events.add({
      'type': 'remoteState',
      'origin': origin,
      'state': 'active',
      'role': 'operator',
    });
    await _settle(tester);
    expect(find.textContaining('operator'), findsWidgets);

    events.add({
      'type': 'remoteState',
      'origin': origin,
      'state': 'expired',
      'code': 'SESSION_EXPIRED',
    });
    await _settle(tester);

    expect(await store.load(origin), isNull);
    expect(adapter.values.containsKey(PcRemoteSessionStore.keyFor(origin)), isFalse);
    expect(find.byKey(const Key('pc-remote-rescan')), findsOneWidget);
    expect(find.textContaining('远控会话已失效'), findsWidgets);
    expect(find.textContaining('重新扫描'), findsWidgets);
    expect(find.text('remote-webview'), findsNothing);
  });

  testWidgets('remoteSessionToken event saves only the exact origin and ignores other origins',
      (tester) async {
    final adapter = _MemoryAdapter();
    final store = PcRemoteSessionStore(adapter: adapter);
    final events = StreamController<dynamic>.broadcast();
    addTearDown(events.close);

    await tester.pumpWidget(MaterialApp(
      home: PcRemoteScreen(
        url: url,
        sessionStore: store,
        eventStream: events.stream,
        preflight: (target, pin) async => const PcRemotePreflightResult.ok(),
        webViewBuilder: (context, params) => const Text('remote-webview'),
      ),
    ));
    await _settle(tester);

    // Cross-origin event must not touch this origin's secure record.
    events.add({
      'type': 'remoteSessionToken',
      'origin': 'https://192.168.1.10:9417',
      'token': 'evil-token-999',
      'role': 'operator',
      'savedAtMs': 1000,
    });
    await _settle(tester);
    expect(await store.load(origin), isNull);

    events.add({
      'type': 'remoteSessionToken',
      'origin': origin,
      'token': 'new-token-456',
      'role': 'viewer',
      'savedAtMs': 1234,
    });
    await _settle(tester);

    final saved = await store.load(origin);
    expect(saved, isNotNull);
    expect(saved!.token, 'new-token-456');
    expect(saved.role, 'viewer');
    expect(saved.savedAtMs, 1234);

    final raw = adapter.values.values.single;
    expect(raw, isNot(contains('/r')));
    expect(raw, isNot(contains('ABCD1234')));
    expect(raw, isNot(contains('pairCode')));
  });

  testWidgets('viewer role reports downgrade reason and keeps the page', (tester) async {
    final adapter = _MemoryAdapter();
    final events = StreamController<dynamic>.broadcast();
    addTearDown(events.close);

    await tester.pumpWidget(MaterialApp(
      home: PcRemoteScreen(
        url: url,
        sessionStore: PcRemoteSessionStore(adapter: adapter),
        eventStream: events.stream,
        preflight: (target, pin) async => const PcRemotePreflightResult.ok(),
        webViewBuilder: (context, params) => const Text('remote-webview'),
      ),
    ));
    await _settle(tester);

    events.add({
      'type': 'remoteState',
      'origin': origin,
      'state': 'active',
      'role': 'viewer',
    });
    await _settle(tester);

    expect(find.textContaining('viewer'), findsWidgets);
    expect(find.textContaining('只读'), findsWidgets);
    expect(find.textContaining('operator'), findsWidgets);
    expect(find.text('remote-webview'), findsOneWidget);
  });

  testWidgets('unreachable desktop shows an explicit offline state with retry', (tester) async {
    final adapter = _MemoryAdapter();
    final events = StreamController<dynamic>.broadcast();
    addTearDown(events.close);
    var preflightCalls = 0;
    Map<String, Object?>? captured;

    await tester.pumpWidget(MaterialApp(
      home: PcRemoteScreen(
        url: url,
        sessionStore: PcRemoteSessionStore(adapter: adapter),
        eventStream: events.stream,
        preflight: (target, pin) async {
          preflightCalls += 1;
          return PcRemotePreflightResult.offline(
            PcRemotePolicy.describeRemoteState(
              state: PcRemoteStates.offline,
              origin: target.origin,
              message: '连接超时',
            ),
          );
        },
        webViewBuilder: (context, params) {
          captured = params;
          return const Text('remote-webview');
        },
      ),
    ));
    await _settle(tester);

    expect(preflightCalls, 1);
    expect(captured, isNull);
    expect(find.byKey(const Key('pc-remote-offline')), findsOneWidget);
    expect(find.textContaining('电脑远控离线'), findsWidgets);
    expect(find.textContaining('重试'), findsWidgets);
    expect(find.byKey(const Key('pc-remote-retry')), findsOneWidget);
  });

  testWidgets('HTTPS certificate pin mismatch refuses to load the WebView', (tester) async {
    final adapter = _MemoryAdapter();
    final events = StreamController<dynamic>.broadcast();
    addTearDown(events.close);
    Map<String, Object?>? captured;

    await tester.pumpWidget(MaterialApp(
      home: PcRemoteScreen(
        url: url,
        sessionStore: PcRemoteSessionStore(adapter: adapter),
        eventStream: events.stream,
        preflight: (target, pin) async => PcRemotePreflightResult.pinMismatch(
          PcRemotePolicy.describeRemoteState(
            state: PcRemoteStates.error,
            code: PcRemoteErrorCodes.sslPinMismatch,
            pinnedFingerprint: pin,
            observedFingerprint: '00' * 32,
          ),
          '00' * 32,
        ),
        webViewBuilder: (context, params) {
          captured = params;
          return const Text('remote-webview');
        },
      ),
    ));
    await _settle(tester);

    expect(captured, isNull);
    expect(find.text('remote-webview'), findsNothing);
    expect(find.byKey(const Key('pc-remote-error')), findsOneWidget);
    expect(find.textContaining('HTTPS 证书'), findsWidgets);
    expect(find.textContaining('不一致'), findsWidgets);
  });

  testWidgets('cleartext http remote link is rejected before any preflight with HTTPS guidance',
      (tester) async {
    final adapter = _MemoryAdapter();
    final events = StreamController<dynamic>.broadcast();
    addTearDown(events.close);
    var preflightCalls = 0;

    await tester.pumpWidget(MaterialApp(
      home: PcRemoteScreen(
        url: 'http://192.168.1.9:9413/r#p=ABCD1234',
        sessionStore: PcRemoteSessionStore(adapter: adapter),
        eventStream: events.stream,
        preflight: (target, pin) async {
          preflightCalls += 1;
          return const PcRemotePreflightResult.ok();
        },
      ),
    ));
    await _settle(tester);

    expect(preflightCalls, 0);
    expect(find.byKey(const Key('pc-remote-error')), findsOneWidget);
    expect(find.textContaining('协议不支持'), findsWidgets);
    expect(find.textContaining('HTTPS'), findsWidgets);
    expect(find.textContaining('二维码'), findsWidgets);
  });

  testWidgets('native main-frame WebView failure shows explicit offline state with retry',
      (tester) async {
    final adapter = _MemoryAdapter();
    final events = StreamController<dynamic>.broadcast();
    addTearDown(events.close);

    await tester.pumpWidget(MaterialApp(
      home: PcRemoteScreen(
        url: url,
        sessionStore: PcRemoteSessionStore(adapter: adapter),
        eventStream: events.stream,
        preflight: (target, pin) async => const PcRemotePreflightResult.ok(),
        webViewBuilder: (context, params) => const Text('remote-webview'),
      ),
    ));
    await _settle(tester);
    expect(find.text('remote-webview'), findsOneWidget);

    events.add({
      'type': 'remoteError',
      'origin': origin,
      'code': 'offline',
      'message': '远控页面加载失败（WebView 错误码 -2：无法连接）',
    });
    await _settle(tester);

    expect(find.byKey(const Key('pc-remote-offline')), findsOneWidget);
    expect(find.textContaining('电脑远控离线'), findsWidgets);
    expect(find.textContaining('WebView 错误码 -2'), findsWidgets);
    expect(find.byKey(const Key('pc-remote-retry')), findsOneWidget);
    expect(find.text('remote-webview'), findsNothing);
  });

  testWidgets('native main-frame HTTP error surfaces load_failed with retry', (tester) async {
    final adapter = _MemoryAdapter();
    final events = StreamController<dynamic>.broadcast();
    addTearDown(events.close);

    await tester.pumpWidget(MaterialApp(
      home: PcRemoteScreen(
        url: url,
        sessionStore: PcRemoteSessionStore(adapter: adapter),
        eventStream: events.stream,
        preflight: (target, pin) async => const PcRemotePreflightResult.ok(),
        webViewBuilder: (context, params) => const Text('remote-webview'),
      ),
    ));
    await _settle(tester);

    events.add({
      'type': 'remoteError',
      'origin': origin,
      'code': 'load_failed',
      'message': '远控页面返回 HTTP 404（$origin/r）：电脑端未返回可用的远控页面',
    });
    await _settle(tester);

    expect(find.byKey(const Key('pc-remote-error')), findsOneWidget);
    expect(find.textContaining('load_failed'), findsWidgets);
    expect(find.byKey(const Key('pc-remote-retry')), findsOneWidget);
    expect(find.text('remote-webview'), findsNothing);
  });

  testWidgets('public or malformed links are rejected before any preflight', (tester) async {
    final adapter = _MemoryAdapter();
    final events = StreamController<dynamic>.broadcast();
    addTearDown(events.close);
    var preflightCalls = 0;

    await tester.pumpWidget(MaterialApp(
      home: PcRemoteScreen(
        url: 'https://8.8.8.8:9417/r#p=ABCD1234',
        sessionStore: PcRemoteSessionStore(adapter: adapter),
        eventStream: events.stream,
        preflight: (target, pin) async {
          preflightCalls += 1;
          return const PcRemotePreflightResult.ok();
        },
      ),
    ));
    await _settle(tester);

    expect(preflightCalls, 0);
    expect(find.byKey(const Key('pc-remote-error')), findsOneWidget);
    expect(find.textContaining('非私网'), findsWidgets);
  });

  testWidgets('a /r link without pair code and without stored token asks for rescan',
      (tester) async {
    final adapter = _MemoryAdapter();
    final events = StreamController<dynamic>.broadcast();
    addTearDown(events.close);
    var preflightCalls = 0;

    await tester.pumpWidget(MaterialApp(
      home: PcRemoteScreen(
        url: 'https://192.168.1.9:9417/r',
        sessionStore: PcRemoteSessionStore(adapter: adapter),
        eventStream: events.stream,
        preflight: (target, pin) async {
          preflightCalls += 1;
          return const PcRemotePreflightResult.ok();
        },
      ),
    ));
    await _settle(tester);

    expect(preflightCalls, 0);
    expect(find.byKey(const Key('pc-remote-rescan')), findsOneWidget);
    expect(find.textContaining('重新扫描'), findsWidgets);
  });

  testWidgets('terminal availability reported via JS bridge shows discoverable terminal banner',
      (tester) async {
    final adapter = _MemoryAdapter();
    final events = StreamController<dynamic>.broadcast();
    addTearDown(events.close);

    await tester.pumpWidget(MaterialApp(
      home: PcRemoteScreen(
        url: url,
        sessionStore: PcRemoteSessionStore(adapter: adapter),
        eventStream: events.stream,
        preflight: (target, pin) async => const PcRemotePreflightResult.ok(),
        webViewBuilder: (context, params) => const Text('remote-webview'),
      ),
    ));
    await _settle(tester);
    expect(find.text('remote-webview'), findsOneWidget);
    expect(find.byKey(const Key('pc-remote-terminal-banner')), findsNothing,
        reason: '未知终端能力时不得伪造入口状态');

    events.add({
      'type': 'remoteState',
      'origin': origin,
      'payload': jsonEncode({
        'state': 'active',
        'role': 'operator',
        'terminalAvailable': true,
        'terminalWriteGranted': true,
      }),
    });
    await _settle(tester);
    expect(find.byKey(const Key('pc-remote-terminal-banner')), findsOneWidget);
    expect(find.textContaining('终端视图可用'), findsWidgets);
    expect(find.textContaining('可写'), findsWidgets);
    expect(find.textContaining('页面顶部「终端」'), findsWidgets);

    events.add({
      'type': 'remoteState',
      'origin': origin,
      'payload': jsonEncode({
        'state': 'active',
        'role': 'viewer',
        'terminalAvailable': true,
        'terminalWriteGranted': true,
      }),
    });
    await _settle(tester);
    expect(find.textContaining('只读'), findsWidgets);
    expect(find.textContaining('viewer'), findsWidgets);

    events.add({
      'type': 'remoteState',
      'origin': origin,
      'payload': jsonEncode({
        'state': 'active',
        'role': 'operator',
        'terminalAvailable': false,
      }),
    });
    await _settle(tester);
    expect(find.textContaining('终端视图未启用'), findsWidgets);
    expect(find.textContaining('更新电脑端'), findsWidgets);
  });

  testWidgets('clearing the local session removes the exact origin and prompts rescan',
      (tester) async {
    final adapter = _MemoryAdapter();
    final store = PcRemoteSessionStore(adapter: adapter);
    await store.save(origin: origin, token: 'old-token-123', role: 'operator');
    await store.save(
      origin: 'https://192.168.1.10:9417',
      token: 'other-token-999',
      role: 'operator',
    );
    final events = StreamController<dynamic>.broadcast();
    addTearDown(events.close);

    await tester.pumpWidget(MaterialApp(
      home: PcRemoteScreen(
        url: url,
        sessionStore: store,
        eventStream: events.stream,
        preflight: (target, pin) async => const PcRemotePreflightResult.ok(),
        webViewBuilder: (context, params) => const Text('remote-webview'),
      ),
    ));
    await _settle(tester);

    await tester.tap(find.byKey(const Key('pc-remote-clear-session')));
    await _settle(tester);

    expect(await store.load(origin), isNull);
    expect((await store.load('https://192.168.1.10:9417'))?.token, 'other-token-999');
    expect(find.byKey(const Key('pc-remote-rescan')), findsOneWidget);
    expect(find.textContaining('已清除'), findsWidgets);
  });
}
