import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/tools/browser_search_tool.dart';
import 'package:khy_os_client/core/tools/builtin_tools.dart';
import 'package:khy_os_client/core/tools/tool_engine.dart';

Map<String, Object?> _node(
  String id,
  String fingerprint, {
  bool editable = false,
  bool clickable = false,
  bool focused = false,
  String text = '',
  String description = '',
  String viewId = '',
}) => <String, Object?>{
  'nodeId': id,
  'fingerprint': fingerprint,
  'text': text,
  'contentDescription': description,
  'viewIdResourceName': viewId,
  'className': editable ? 'android.widget.EditText' : 'android.widget.Button',
  'editable': editable,
  'clickable': clickable,
  'enabled': true,
  'visibleToUser': true,
  'focused': focused,
};

Map<String, Object?> _snapshot(
  List<Map<String, Object?>> nodes, {
  int generation = 1,
}) => <String, Object?>{
  'success': true,
  'code': 'ok',
  'packageName': 'com.android.chrome',
  'windowId': 7,
  'generation': generation,
  'windowActive': true,
  'windowFocused': true,
  'nodes': nodes,
};

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const channel = MethodChannel('com.khyos.khy_os_client/device');

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, null);
  });

  void mock(Object? Function(MethodCall call) handler) {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async => handler(call));
  }

  group('browser_search', () {
    test('opens browser, verifies input and submits search', () async {
      final calls = <MethodCall>[];
      var snapshots = 0;
      var clicks = 0;
      mock((call) {
        calls.add(call);
        switch (call.method) {
          case 'isAccessibilityReady':
            return <String, Object?>{'ready': true, 'status': 'ready'};
          case 'listApps':
            return <String, Object?>{
              'success': true,
              'apps': <Object?>[
                <String, Object?>{
                  'label': 'Chrome',
                  'package': 'com.android.chrome',
                },
              ],
            };
          case 'openApp':
            return <String, Object?>{'success': true};
          case 'a11ySnapshot':
            snapshots += 1;
            if (snapshots == 1) {
              return _snapshot(<Map<String, Object?>>[
                _node(
                  'field',
                  'f1',
                  editable: true,
                  focused: true,
                  viewId: 'omnibox',
                ),
              ]);
            }
            if (snapshots == 2) {
              return _snapshot(<Map<String, Object?>>[
                _node(
                  'field',
                  'f2',
                  editable: true,
                  focused: true,
                  viewId: 'omnibox',
                ),
              ], generation: 2);
            }
            return _snapshot(<Map<String, Object?>>[
              _node(
                'field',
                'f3',
                editable: true,
                focused: true,
                text: 'Flutter 教程',
                viewId: 'omnibox',
              ),
              _node('submit', 's1', clickable: true, text: '百度一下'),
            ], generation: 3);
          case 'a11yClickNode':
            clicks += 1;
            return <String, Object?>{
              'success': true,
              'code': 'ok',
              'dispatchMayHaveOccurred': false,
            };
          case 'a11ySetTextAndReadback':
            return <String, Object?>{
              'success': true,
              'code': 'ok',
              'accepted': true,
              'verified': true,
              'observedText': 'Flutter 教程',
              'dispatchMayHaveOccurred': false,
            };
          default:
            return <String, Object?>{};
        }
      });

      final result = await createBrowserSearchTool().execute(<String, dynamic>{
        'query': 'Flutter 教程',
        'browser': 'Chrome',
      });

      expect(result.success, isTrue);
      expect(result.output, 'search_submitted');
      expect(result.metadata?['state'], 'search_submitted');
      expect(snapshots, 3);
      expect(clicks, 2);
      final clickCalls = calls.where((call) => call.method == 'a11yClickNode');
      expect(clickCalls.first.arguments['fingerprint'], 'f1');
      expect(clickCalls.last.arguments['fingerprint'], 's1');
      final input = calls.firstWhere(
        (call) => call.method == 'a11ySetTextAndReadback',
      );
      expect(input.arguments['fingerprint'], 'f2');
      expect(input.arguments['text'], 'Flutter 教程');
      expect(input.arguments['packageName'], 'com.android.chrome');
      expect(calls.any((call) => call.method == 'openUrl'), isFalse);
    });

    test('fails closed when accessibility is not ready', () async {
      final calls = <String>[];
      mock((call) {
        calls.add(call.method);
        return <String, Object?>{'ready': false, 'status': 'not_ready'};
      });

      final result = await createBrowserSearchTool().execute(<String, dynamic>{
        'query': '天气',
      });

      expect(result.success, isFalse);
      expect(result.output, contains('无障碍'));
      expect(calls, ['isAccessibilityReady']);
    });

    test(
      'does not guess when multiple editable fields are ambiguous',
      () async {
        mock((call) {
          switch (call.method) {
            case 'isAccessibilityReady':
              return <String, Object?>{'ready': true, 'status': 'ready'};
            case 'listApps':
              return <String, Object?>{
                'success': true,
                'apps': <Object?>[
                  <String, Object?>{
                    'label': 'Chrome',
                    'package': 'com.android.chrome',
                  },
                ],
              };
            case 'openApp':
              return <String, Object?>{'success': true};
            case 'a11ySnapshot':
              return _snapshot(<Map<String, Object?>>[
                _node('a', 'fa', editable: true),
                _node('b', 'fb', editable: true),
              ]);
            default:
              return <String, Object?>{};
          }
        });

        final result = await createBrowserSearchTool().execute(
          <String, dynamic>{'query': '天气', 'browser': 'Chrome'},
        );

        expect(result.success, isFalse);
        expect(result.output, contains('唯一确定'));
      },
    );

    test('does not submit when native readback is not verified', () async {
      var snapshots = 0;
      var clicks = 0;
      mock((call) {
        switch (call.method) {
          case 'isAccessibilityReady':
            return <String, Object?>{'ready': true, 'status': 'ready'};
          case 'listApps':
            return <String, Object?>{
              'success': true,
              'apps': <Object?>[
                <String, Object?>{
                  'label': 'Chrome',
                  'package': 'com.android.chrome',
                },
              ],
            };
          case 'openApp':
            return <String, Object?>{'success': true};
          case 'a11ySnapshot':
            snapshots += 1;
            return _snapshot(<Map<String, Object?>>[
              _node(
                'field',
                'f$snapshots',
                editable: true,
                focused: true,
                viewId: 'omnibox',
              ),
            ], generation: snapshots);
          case 'a11yClickNode':
            clicks += 1;
            return <String, Object?>{'success': true};
          case 'a11ySetTextAndReadback':
            return <String, Object?>{
              'success': true,
              'verified': false,
              'observedText': '天气',
              'dispatchMayHaveOccurred': false,
            };
          default:
            return <String, Object?>{};
        }
      });

      final result = await createBrowserSearchTool().execute(<String, dynamic>{
        'query': '天气',
        'browser': 'Chrome',
      });

      expect(result.success, isFalse);
      expect(result.output, contains('回读校验失败'));
      expect(snapshots, 2);
      expect(clicks, 1);
    });

    test('dispatch unknown is reported and never retried', () async {
      final methods = <String>[];
      mock((call) {
        methods.add(call.method);
        switch (call.method) {
          case 'isAccessibilityReady':
            return <String, Object?>{'ready': true, 'status': 'ready'};
          case 'listApps':
            return <String, Object?>{
              'success': true,
              'apps': <Object?>[
                <String, Object?>{
                  'label': 'Chrome',
                  'package': 'com.android.chrome',
                },
              ],
            };
          case 'openApp':
            return <String, Object?>{'success': true};
          case 'a11ySnapshot':
            return _snapshot(<Map<String, Object?>>[
              _node('field', 'f1', editable: true, focused: true),
            ]);
          case 'a11yClickNode':
            return <String, Object?>{
              'success': false,
              'code': 'timeout',
              'dispatchMayHaveOccurred': true,
            };
          default:
            return <String, Object?>{};
        }
      });

      final result = await createBrowserSearchTool().execute(<String, dynamic>{
        'query': '天气',
        'browser': 'Chrome',
      });

      expect(result.success, isFalse);
      expect(result.output, contains('状态未知'));
      expect(result.metadata?['dispatchMayHaveOccurred'], isTrue);
      expect(
        methods.where((method) => method == 'a11yClickNode'),
        hasLength(1),
      );
      expect(methods, isNot(contains('a11ySetTextAndReadback')));
    });

    test(
      'declares ask permission and validates query before native calls',
      () async {
        var nativeCalls = 0;
        mock((call) {
          nativeCalls += 1;
          return <String, Object?>{};
        });
        final tool = createBrowserSearchTool();

        expect(tool.permission, PermissionLevel.ask);
        expect(tool.inputSchema['required'], contains('query'));
        expect(
          createBuiltinTools().any((tool) => tool.name == 'browser_search'),
          isTrue,
        );
        expect((await tool.execute(<String, dynamic>{})).success, isFalse);
        expect(
          (await tool.execute(<String, dynamic>{'query': 'bad\nquery'}))
              .success,
          isFalse,
        );
        expect(
          (await tool.execute(<String, dynamic>{
            'query': List<String>.filled(501, 'x').join(),
          })).success,
          isFalse,
        );
        expect(nativeCalls, 0);
      },
    );
  });

  test('Amoo wire filters self-delegation tools only for Amoo', () {
    final engine = ToolEngine()
      ..registerAll(<ToolDef>[
        ToolDef(
          name: 'open_app',
          description: '',
          inputSchema: const {'type': 'object'},
          execute: (_) async => ToolResult.ok('ok'),
        ),
        ToolDef(
          name: 'amoo_ask',
          description: '',
          inputSchema: const {'type': 'object'},
          execute: (_) async => ToolResult.ok('ok'),
        ),
        ToolDef(
          name: 'loop_start',
          description: '',
          inputSchema: const {'type': 'object'},
          execute: (_) async => ToolResult.ok('ok'),
        ),
      ]);

    List<String> names(bool isAmoo) => toolSchemasForDestination(
      engine,
      isAmoo: isAmoo,
    ).map((schema) => schema['function']['name'] as String).toList();

    expect(names(true), ['open_app']);
    expect(names(false), ['open_app', 'amoo_ask', 'loop_start']);
  });
}
