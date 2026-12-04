import 'dart:convert';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/ui_agent/ui_graph_builder.dart';
import 'package:khy_os_client/core/ui_agent/ui_models.dart';
import 'package:khy_os_client/core/ui_agent/vision_ui_adapter.dart';

import 'test_support.dart';

const _channel = MethodChannel('com.khyos.khy_os_client/device');

Map<String, Object?> _snapshot({int width = 1080, int height = 1920}) =>
    <String, Object?>{
      'success': true,
      'code': 'ok',
      'message': '快照成功',
      'packageName': 'com.example.app',
      'windowId': 7,
      'generation': 3,
      'capturedAtMs': 123456,
      'windowActive': true,
      'windowFocused': true,
      'screenWidth': width,
      'screenHeight': height,
      'displayId': 0,
      'nodes': <Object?>[],
    };

Map<String, Object?> _screenshot({
  int width = 1080,
  int height = 1920,
  int displayId = 0,
}) => <String, Object?>{
  'success': true,
  'b64': base64Encode(Uint8List.fromList(utf8.encode('fake-jpeg'))),
  'w': width,
  'h': height,
  'orig_w': width,
  'orig_h': height,
  'displayId': displayId,
};

const _candidateJson = '''
[
  {
    "label": "发送",
    "role": "button",
    "confidence": 0.92,
    "coordinate_space": "norm1000",
    "bounds": {"left": 100, "top": 200, "right": 300, "bottom": 400}
  }
]
''';

UiVisionAnalyzer _analyzer(String response) =>
    ({
      required String base64Image,
      required String prompt,
      int maxTokens = 512,
    }) async => response;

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

  group('VisionUiAdapter', () {
    test(
      'builds screenshot-bound candidates from normalized VLM bounds',
      () async {
        var analyzerCalls = 0;
        mock((call) {
          switch (call.method) {
            case 'a11ySnapshot':
              return _snapshot();
            case 'a11yScreenshot':
              return _screenshot();
            default:
              throw StateError('unexpected method ${call.method}');
          }
        });

        final observation = await VisionUiAdapter(
          analyzer:
              ({
                required String base64Image,
                required String prompt,
                int maxTokens = 512,
              }) async {
                analyzerCalls += 1;
                expect(base64Image, isNotEmpty);
                expect(prompt, contains('norm1000'));
                return _candidateJson;
              },
        ).observe();
        final graph = buildUiGraph(observation);

        expect(analyzerCalls, 1);
        expect(observation.source, 'vision');
        expect(observation.screenshotDigest, hasLength(64));
        expect(observation.rawNodes, hasLength(1));
        expect(graph.candidates, hasLength(1));
        expect(graph.candidates.single.label, '发送');
        expect(graph.candidates.single.bounds.left, 108);
        expect(graph.candidates.single.bounds.top, 384);
        expect(graph.candidates.single.bounds.right, 324);
        expect(graph.candidates.single.bounds.bottom, 768);
        expect(
          graph.candidates.single.nodeId,
          startsWith('vision-${observation.screenshotDigest}-'),
        );
      },
    );

    test(
      'vision_tap dispatches the candidate bounds center on its display',
      () async {
        final taps = <MethodCall>[];
        mock((call) {
          switch (call.method) {
            case 'a11ySnapshot':
              return _snapshot();
            case 'a11yScreenshot':
              return _screenshot();
            case 'a11yGuardedTap':
              taps.add(call);
              return <String, Object?>{
                'success': true,
                'accepted': true,
                'verified': true,
                'dispatchMayHaveOccurred': false,
                'code': 'ok',
                'message': '视觉点击已完成',
              };
            default:
              throw StateError('unexpected method ${call.method}');
          }
        });
        final adapter = VisionUiAdapter(analyzer: _analyzer(_candidateJson));
        final observation = await adapter.observe();
        final graph = buildUiGraph(observation);

        final receipt = await adapter.execute(
          uiAction(observationId: observation.id, kind: UiActionKind.visionTap),
          graph,
          observation,
        );

        expect(taps, hasLength(1));
        expect(taps.single.arguments, containsPair('x', 216));
        expect(taps.single.arguments, containsPair('y', 576));
        expect(taps.single.arguments, containsPair('generation', 3));
        expect(taps.single.arguments, containsPair('windowId', 7));
        expect(taps.single.arguments, containsPair('packageName', 'com.example.app'));
        expect(taps.single.arguments, containsPair('displayId', 0));
        expect(receipt.accepted, isTrue);
        expect(receipt.verified, isTrue);
        expect(receipt.dispatchMayHaveOccurred, isFalse);
        expect(receipt.postObservation, isNotNull);
        expect(receipt.code, 'ok');
      },
    );

    test('returns no candidates when the VLM response is unreliable', () async {
      mock((call) {
        if (call.method == 'a11ySnapshot') return _snapshot();
        if (call.method == 'a11yScreenshot') return _screenshot();
        throw StateError('unexpected method ${call.method}');
      });
      final adapter = VisionUiAdapter(
        analyzer: _analyzer('{"found":false,"reason":"看不清"}'),
      );

      final observation = await adapter.observe();
      final graph = buildUiGraph(observation);
      final receipt = await adapter.execute(
        uiAction(observationId: observation.id, kind: UiActionKind.visionTap),
        graph,
        observation,
      );

      expect(observation.rawNodes, isEmpty);
      expect(graph.candidates, isEmpty);
      expect(receipt.accepted, isFalse);
      expect(receipt.dispatchMayHaveOccurred, isFalse);
      expect(receipt.code, 'target_not_found');
    });

    test(
      'rejects screenshot and display geometry mismatch before vision',
      () async {
        var analyzerCalled = false;
        mock((call) {
          if (call.method == 'a11ySnapshot') return _snapshot();
          if (call.method == 'a11yScreenshot') {
            return _screenshot(width: 720, height: 1280);
          }
          throw StateError('unexpected method ${call.method}');
        });

        await expectLater(
          VisionUiAdapter(
            analyzer:
                ({
                  required String base64Image,
                  required String prompt,
                  int maxTokens = 512,
                }) async {
                  analyzerCalled = true;
                  return _candidateJson;
                },
          ).observe(),
          throwsA(
            isA<VisionUiAdapterException>()
                .having((error) => error.code, 'code', 'geometry_mismatch')
                .having((error) => error.message, 'message', contains('不一致')),
          ),
        );
        expect(analyzerCalled, isFalse);
      },
    );

    test(
      'rejects a candidate whose screenshot digest does not match',
      () async {
        var taps = 0;
        mock((call) {
          switch (call.method) {
            case 'a11ySnapshot':
              return _snapshot();
            case 'a11yScreenshot':
              return _screenshot();
            case 'a11yGuardedTap':
              taps += 1;
              return <String, Object?>{
                'success': true,
                'accepted': true,
                'verified': true,
                'dispatchMayHaveOccurred': false,
                'code': 'ok',
                'message': '视觉点击已完成',
              };
            default:
              throw StateError('unexpected method ${call.method}');
          }
        });
        final adapter = VisionUiAdapter(analyzer: _analyzer(_candidateJson));
        final observation = await adapter.observe();
        final graph = buildUiGraph(observation);
        final mismatched = UiObservation(
          id: observation.id,
          packageName: observation.packageName,
          windowId: observation.windowId,
          displayId: observation.displayId,
          generation: observation.generation,
          windowActive: observation.windowActive,
          windowFocused: observation.windowFocused,
          screenWidth: observation.screenWidth,
          screenHeight: observation.screenHeight,
          rawNodes: observation.rawNodes,
          screenshotDigest: 'different-digest',
          source: observation.source,
        );

        final receipt = await adapter.execute(
          uiAction(observationId: observation.id, kind: UiActionKind.visionTap),
          graph,
          mismatched,
        );

        expect(taps, 0);
        expect(receipt.accepted, isFalse);
        expect(receipt.dispatchMayHaveOccurred, isFalse);
        expect(receipt.code, 'screenshot_mismatch');
      },
    );

    test('preserves dispatch uncertainty when guarded tap is unconfirmed', () async {
      mock((call) {
        switch (call.method) {
          case 'a11ySnapshot':
            return _snapshot();
          case 'a11yScreenshot':
            return _screenshot();
          case 'a11yGuardedTap':
            return <String, Object?>{
              'success': false,
              'accepted': false,
              'verified': false,
              'dispatchMayHaveOccurred': true,
              'code': 'vision_tap_unconfirmed',
              'message': '视觉点击未确认，可能已派发',
            };
          default:
            throw StateError('unexpected method ${call.method}');
        }
      });
      final adapter = VisionUiAdapter(analyzer: _analyzer(_candidateJson));
      final observation = await adapter.observe();

      final receipt = await adapter.execute(
        uiAction(observationId: observation.id, kind: UiActionKind.visionTap),
        buildUiGraph(observation),
        observation,
      );

      expect(receipt.accepted, isFalse);
      expect(receipt.verified, isFalse);
      expect(receipt.dispatchMayHaveOccurred, isTrue);
      expect(receipt.code, 'vision_tap_unconfirmed');
      expect(receipt.message, '视觉点击未确认，可能已派发');
    });

    test('refuses non-vision actions without dispatching', () async {
      var taps = 0;
      mock((call) {
        if (call.method == 'a11ySnapshot') return _snapshot();
        if (call.method == 'a11yScreenshot') return _screenshot();
        if (call.method == 'a11yGuardedTap') taps += 1;
        return <String, Object?>{
          'success': true,
          'accepted': true,
          'verified': true,
          'dispatchMayHaveOccurred': false,
          'code': 'ok',
          'message': '视觉点击已完成',
        };
      });
      final adapter = VisionUiAdapter(analyzer: _analyzer(_candidateJson));
      final observation = await adapter.observe();

      final receipt = await adapter.execute(
        uiAction(kind: UiActionKind.setText, text: '不要写入'),
        buildUiGraph(observation),
        observation,
      );

      expect(taps, 0);
      expect(receipt.accepted, isFalse);
      expect(receipt.dispatchMayHaveOccurred, isFalse);
      expect(receipt.code, 'unsupported_action');
    });
  });
}
