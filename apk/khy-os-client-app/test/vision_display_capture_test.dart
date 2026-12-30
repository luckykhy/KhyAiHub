import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/tools/vision_tools.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const channel = MethodChannel('com.khyos.khy_os_client/device');

  tearDown(() {
    visionStageObserver = null;
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, null);
  });

  test('capture emits a visible capturing stage', () async {
    final stages = <VisionStage>[];
    visionStageObserver = (stage, _) => stages.add(stage);
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(
          channel,
          (_) async => {
            'success': true,
            'b64': 'img',
            'w': 540,
            'h': 960,
            'orig_w': 1080,
            'orig_h': 1920,
            'displayId': 42,
          },
        );

    await captureVisionFrame(displayId: 42);

    expect(stages, [VisionStage.capturing]);
  });

  test('capture failure emits capturing then failed', () async {
    final stages = <VisionStage>[];
    visionStageObserver = (stage, _) => stages.add(stage);
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(
          channel,
          (_) async => {'success': false, 'code': 'display_lost'},
        );

    final frame = await captureVisionFrame(displayId: 42);

    expect(frame.problem, '后台显示截图不可用');
    expect(stages, [VisionStage.capturing, VisionStage.failed]);
  });

  test('virtual display capture uses only accessibility screenshot', () async {
    final calls = <MethodCall>[];
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
          calls.add(call);
          return {
            'success': true,
            'b64': 'img',
            'w': 540,
            'h': 960,
            'orig_w': 1080,
            'orig_h': 1920,
            'displayId': 42,
          };
        });
    final frame = await captureVisionFrame(displayId: 42);
    expect(frame.problem, isNull);
    expect(frame.base64, 'img');
    expect(frame.metrics.displayId, 42);
    expect(frame.metrics.usable, isTrue);
    expect(calls.single.method, 'a11yScreenshot');
    expect(calls.single.arguments['displayId'], 42);
  });

  test(
    'virtual display screenshot failure never mirrors the physical display',
    () async {
      final calls = <MethodCall>[];
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, (call) async {
            calls.add(call);
            return {'success': false, 'code': 'display_lost'};
          });
      final frame = await captureVisionFrame(displayId: 42);
      expect(frame.base64, isEmpty);
      expect(frame.problem, '后台显示截图不可用');
      expect(calls.single.method, 'a11yScreenshot');
      expect(calls.single.arguments['displayId'], 42);
    },
  );

  test('virtual display rejects a screenshot from another display', () async {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(
          channel,
          (_) async => {
            'success': true,
            'b64': 'img',
            'w': 540,
            'h': 960,
            'orig_w': 1080,
            'orig_h': 1920,
            'displayId': 41,
          },
        );
    final frame = await captureVisionFrame(displayId: 42);
    expect(frame.problem, '后台显示截图身份不匹配');
  });
}
