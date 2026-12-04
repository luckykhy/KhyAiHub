import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/ui_agent/accessibility_ui_adapter.dart';
import 'package:khy_os_client/core/ui_agent/ui_graph_builder.dart';
import 'package:khy_os_client/core/ui_agent/ui_models.dart';

import 'test_support.dart';

const _channel = MethodChannel('com.khyos.khy_os_client/device');
const _fingerprint =
    '0123456789abcdef'
    '0123456789abcdef'
    '0123456789abcdef'
    '0123456789abcdef';

Map<String, Object?> _snapshot({
  bool success = true,
  String code = 'ok',
  String message = '快照成功',
  List<Map<String, Object?>> nodes = const [],
}) => <String, Object?>{
  'success': success,
  'code': code,
  'message': message,
  'packageName': 'com.example.app',
  'windowId': 7,
  'generation': 3,
  'capturedAtMs': 123456,
  'windowActive': true,
  'windowFocused': true,
  'screenWidth': 1080,
  'screenHeight': 1920,
  'displayId': 0,
  'nodes': nodes,
};

({UiGraph graph, UiObservation observation}) _fixture({
  bool editable = false,
  bool scrollable = false,
  bool longClickable = false,
}) {
  final observation = uiObservation(
    windowId: '1',
    rawNodes: [
      uiNode(
        nodeId: 'node-1',
        role: editable ? 'EditText' : 'Button',
        label: '目标',
        clickable: true,
        editable: editable,
        scrollable: scrollable,
        longClickable: longClickable,
        extra: {'fingerprint': _fingerprint},
      ),
    ],
  );
  return (graph: buildUiGraph(observation), observation: observation);
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(_channel, null);
  });

  void mock(Object? Function(MethodCall call) handler) {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(_channel, (call) async => handler(call));
  }

  group('AccessibilityUiAdapter', () {
    test(
      'converts a native snapshot into a P1 observation and graph',
      () async {
        mock((call) {
          expect(call.method, 'a11ySnapshot');
          expect(call.arguments, containsPair('displayId', 2));
          return _snapshot(
            nodes: [
              uiNode(
                nodeId: 'native-node',
                role: 'Button',
                label: '继续',
                clickable: true,
                extra: {'fingerprint': _fingerprint},
              ),
            ],
          )..['displayId'] = 2;
        });

        final observation = await AccessibilityUiAdapter(displayId: 2)
            .observe();
        final graph = buildUiGraph(observation);

        expect(observation.id, 'a11y-123456-3-7');
        expect(observation.packageName, 'com.example.app');
        expect(observation.windowId, '7');
        expect(observation.displayId, 2);
        expect(observation.generation, 3);
        expect(observation.screenWidth, 1080);
        expect(observation.screenHeight, 1920);
        expect(observation.rawNodes, hasLength(1));
        expect(graph.candidates.single.nodeId, 'native-node');
        expect(graph.candidates.single.label, '继续');
      },
    );

    test(
      'throws a structured exception when snapshot success is false',
      () async {
        mock(
          (call) => _snapshot(
            success: false,
            code: 'service_unavailable',
            message: '无障碍服务未启用',
          ),
        );

        await expectLater(
          AccessibilityUiAdapter().observe(),
          throwsA(
            isA<AccessibilityUiAdapterException>()
                .having((error) => error.code, 'code', 'service_unavailable')
                .having((error) => error.message, 'message', '无障碍服务未启用'),
          ),
        );
      },
    );

    test(
      'click forwards node identity and performs one post-observation',
      () async {
        final fixture = _fixture();
        final calls = <MethodCall>[];
        var snapshots = 0;
        mock((call) {
          calls.add(call);
          switch (call.method) {
            case 'a11yClickNode':
              return <String, Object?>{
                'success': true,
                'accepted': true,
                'code': 'ok',
                'message': '点击已接受',
              };
            case 'a11ySnapshot':
              snapshots += 1;
              return _snapshot();
            default:
              throw StateError('unexpected method ${call.method}');
          }
        });

        final receipt = await AccessibilityUiAdapter().execute(
          uiAction(),
          fixture.graph,
          fixture.observation,
        );

        final click = calls.singleWhere(
          (call) => call.method == 'a11yClickNode',
        );
        expect(click.arguments, containsPair('generation', 1));
        expect(click.arguments, containsPair('windowId', 1));
        expect(
          click.arguments,
          containsPair('packageName', 'com.example.browser'),
        );
        expect(click.arguments, containsPair('nodeId', 'node-1'));
        expect(click.arguments, containsPair('fingerprint', _fingerprint));
        expect(click.arguments, containsPair('displayId', 0));
        expect(
          calls.where((call) => call.method == 'a11yClickNode'),
          hasLength(1),
        );
        expect(snapshots, 1);
        expect(receipt.accepted, isTrue);
        expect(receipt.verified, isFalse);
        expect(receipt.dispatchMayHaveOccurred, isTrue);
        expect(receipt.code, 'ok');
        expect(receipt.postObservation, isNotNull);
      },
    );

    test(
      'set_text forwards timeout and preserves native input readback',
      () async {
        final fixture = _fixture(editable: true);
        final calls = <MethodCall>[];
        mock((call) {
          calls.add(call);
          if (call.method == 'a11ySetTextAndReadback') {
            return <String, Object?>{
              'success': true,
              'accepted': true,
              'verified': true,
              'dispatchMayHaveOccurred': false,
              'observedText': '你好',
              'code': 'ok',
              'message': '写入并回读成功',
            };
          }
          if (call.method == 'a11ySnapshot') return _snapshot();
          throw StateError('unexpected method ${call.method}');
        });

        final receipt = await AccessibilityUiAdapter().execute(
          uiAction(kind: UiActionKind.setText, text: '你好'),
          fixture.graph,
          fixture.observation,
        );

        final write = calls.singleWhere(
          (call) => call.method == 'a11ySetTextAndReadback',
        );
        expect(write.arguments, containsPair('text', '你好'));
        expect(write.arguments, containsPair('timeoutMs', 3000));
        expect(write.arguments, containsPair('fingerprint', _fingerprint));
        expect(receipt.accepted, isTrue);
        expect(receipt.verified, isTrue);
        expect(receipt.dispatchMayHaveOccurred, isFalse);
        expect(receipt.observedText, '你好');
        expect(receipt.code, 'ok');
        expect(receipt.message, '写入并回读成功');
      },
    );

    test(
      'scroll maps directions and long_click uses the structured action',
      () async {
        final fixture = _fixture(scrollable: true, longClickable: true);
        final actions = <String?>[];
        mock((call) {
          if (call.method == 'a11yNodeAction') {
            final arguments = call.arguments as Map<Object?, Object?>;
            actions.add(arguments['action'] as String?);
            expect(arguments['nodeId'], 'node-1');
            expect(arguments['fingerprint'], _fingerprint);
            return <String, Object?>{
              'success': true,
              'accepted': true,
              'code': 'ok',
              'message': '节点动作已接受',
            };
          }
          if (call.method == 'a11ySnapshot') return _snapshot();
          throw StateError('unexpected method ${call.method}');
        });

        await AccessibilityUiAdapter().execute(
          uiAction(kind: UiActionKind.scroll, direction: 'down'),
          fixture.graph,
          fixture.observation,
        );
        await AccessibilityUiAdapter().execute(
          uiAction(kind: UiActionKind.scroll, direction: 'up'),
          fixture.graph,
          fixture.observation,
        );
        await AccessibilityUiAdapter().execute(
          uiAction(kind: UiActionKind.longClick),
          fixture.graph,
          fixture.observation,
        );

        expect(actions, ['scroll_forward', 'scroll_backward', 'long_click']);
      },
    );

    test(
      'dispatch unknown is preserved and the action is not retried',
      () async {
        final fixture = _fixture();
        var clicks = 0;
        mock((call) {
          if (call.method == 'a11yClickNode') {
            clicks += 1;
            return <String, Object?>{
              'success': false,
              'accepted': false,
              'dispatchMayHaveOccurred': true,
              'code': 'dispatch_unknown',
              'message': '点击调用异常，可能已派发',
            };
          }
          if (call.method == 'a11ySnapshot') return _snapshot();
          throw StateError('unexpected method ${call.method}');
        });

        final receipt = await AccessibilityUiAdapter().execute(
          uiAction(),
          fixture.graph,
          fixture.observation,
        );

        expect(clicks, 1);
        expect(receipt.accepted, isFalse);
        expect(receipt.verified, isFalse);
        expect(receipt.dispatchMayHaveOccurred, isTrue);
        expect(receipt.code, 'dispatch_unknown');
        expect(receipt.message, '点击调用异常，可能已派发');
        expect(receipt.postObservation, isNotNull);
      },
    );

    test(
      'launch_app resolves the app and polls for its foreground package',
      () async {
        var foregroundPolls = 0;
        mock((call) {
          switch (call.method) {
            case 'searchApps':
              return <String, Object?>{
                'success': true,
                'apps': <Object?>[
                  <String, Object?>{
                    'label': 'Target',
                    'package': 'com.example.target',
                  },
                ],
              };
            case 'openApp':
              expect(
                call.arguments,
                containsPair('packageName', 'com.example.target'),
              );
              return <String, Object?>{'success': true};
            case 'getForegroundPackage':
              foregroundPolls += 1;
              return <String, Object?>{
                'package': foregroundPolls == 1
                    ? 'com.example.launcher'
                    : 'com.example.target',
              };
            case 'a11ySnapshot':
              return _snapshot();
            default:
              throw StateError('unexpected method ${call.method}');
          }
        });

        final receipt =
            await AccessibilityUiAdapter(
              launchPollInterval: const Duration(milliseconds: 1),
              launchPollTimeout: const Duration(milliseconds: 200),
            ).execute(
              uiAction(
                kind: UiActionKind.launchApp,
                target: null,
                appQuery: 'com.example.target',
              ),
              _fixture().graph,
              _fixture().observation,
            );

        expect(foregroundPolls, 2);
        expect(receipt.accepted, isTrue);
        expect(receipt.verified, isTrue);
        expect(receipt.dispatchMayHaveOccurred, isFalse);
        expect(receipt.code, 'app_foreground');
        expect(receipt.postObservation, isNotNull);
      },
    );

    test('wait is bounded and only performs a post-observation', () async {
      final methods = <String>[];
      mock((call) {
        methods.add(call.method);
        if (call.method == 'a11ySnapshot') return _snapshot();
        throw StateError('unexpected method ${call.method}');
      });

      final receipt =
          await AccessibilityUiAdapter(
            waitDuration: const Duration(milliseconds: 1),
          ).execute(
            uiAction(kind: UiActionKind.wait, target: null),
            _fixture().graph,
            _fixture().observation,
          );

      expect(methods, ['a11ySnapshot']);
      expect(receipt.accepted, isTrue);
      expect(receipt.verified, isTrue);
      expect(receipt.dispatchMayHaveOccurred, isFalse);
      expect(receipt.code, 'wait_elapsed');
    });

    test('rejects an unresolved target before dispatch', () async {
      final fixture = _fixture();
      final methods = <String>[];
      mock((call) {
        methods.add(call.method);
        return _snapshot();
      });

      final receipt = await AccessibilityUiAdapter().execute(
        uiAction(target: 'missing'),
        fixture.graph,
        fixture.observation,
      );

      expect(methods, isEmpty);
      expect(receipt.accepted, isFalse);
      expect(receipt.dispatchMayHaveOccurred, isFalse);
      expect(receipt.code, 'target_not_found');
    });
  });
}
