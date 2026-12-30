import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/screen_metrics.dart';
import 'package:khy_os_client/core/wechat/wechat_visual_fallback.dart';

const _metrics = ScreenMetrics(
  dispW: 1080,
  dispH: 1920,
  screenW: 1080,
  screenH: 1920,
  imgW: 1080,
  imgH: 1920,
  rotation: 0,
  setupRotation: 0,
  stale: false,
  densityDpi: 420,
  source: 'a11y',
);

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(SystemChannels.platform, null);
  });

  test(
    'missing recipient fails without touching clipboard or sending',
    () async {
      var taps = 0;
      var clipboardCalls = 0;
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(SystemChannels.platform, (call) async {
            clipboardCalls++;
            return null;
          });
      final fallback = WechatVisualFallback(
        capture: ({int? displayId}) async {
          expect(displayId, 42);
          return (base64: 'img', metrics: _metrics, problem: null);
        },
        ask: ({required base64Image, required prompt}) async =>
            '{"found":false,"reason":"not visible"}',
        sleep: (_) async {},
        tap: (_, _, {int? displayId}) async {
          expect(displayId, 42);
          taps++;
          return true;
        },
        swipe: (_, _, _, _, {int durationMs = 300, int? displayId}) async {
          expect(displayId, 42);
          return true;
        },
        displayId: 42,
      );

      final result = await fallback.send('hello');
      expect(result.state, WechatVisualState.failed);
      expect(result.code, 'recipient_not_found');
      expect(taps, 0);
      expect(clipboardCalls, 0);
    },
  );

  test('clipboard path sends once and restores the previous text', () async {
    final taps = <String>[];
    final clipboard = <String?>[];
    var sendTaps = 0;
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(SystemChannels.platform, (call) async {
          if (call.method == 'Clipboard.hasStrings') return {'value': true};
          if (call.method == 'Clipboard.getData') {
            return {'text': 'old clipboard'};
          }
          if (call.method == 'Clipboard.setData') {
            clipboard.add((call.arguments as Map)['text'] as String?);
          }
          return null;
        });
    final fallback = WechatVisualFallback(
      capture: ({int? displayId}) async {
        expect(displayId, 42);
        return (base64: 'img', metrics: _metrics, problem: null);
      },
      ask: ({required base64Image, required prompt}) async {
        if (prompt.contains('顶部标题精确')) return '{"matches":true}';
        if (prompt.contains('底部输入框的正文') || prompt.contains('底部输入框中的正文')) {
          return '{"matches":true}';
        }
        if (prompt.contains('composerEmpty')) {
          return '{"composerEmpty":true,"newOutgoingExact":true}';
        }
        if (prompt.contains('“粘贴”按钮')) return '{"found":true,"x":500,"y":500}';
        if (prompt.contains('“发送”按钮')) return '{"found":true,"x":900,"y":900}';
        return '{"found":true,"x":500,"y":800}';
      },
      sleep: (_) async {},
      tap: (x, y, {int? displayId}) async {
        expect(displayId, 42);
        if (taps.isEmpty) {
          taps.add('composer');
        } else if (taps.length == 1) {
          taps.add('paste');
        } else {
          sendTaps++;
          taps.add('send');
        }
        return true;
      },
      swipe: (_, _, _, _, {int durationMs = 300, int? displayId}) async {
        expect(displayId, 42);
        return true;
      },
      displayId: 42,
    );

    final result = await fallback.send('exact body');
    expect(result.state, WechatVisualState.verified, reason: result.message);
    expect(sendTaps, 1);
    expect(taps, ['composer', 'paste', 'send']);
    expect(clipboard, ['', 'exact body', 'old clipboard']);
  });

  test('post-send verification failure is unknown and never retried', () async {
    var sendTaps = 0;
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(SystemChannels.platform, (call) async {
          if (call.method == 'Clipboard.hasStrings') return {'value': false};
          return null;
        });
    final fallback = WechatVisualFallback(
      capture: ({int? displayId}) async {
        expect(displayId, 42);
        return (base64: 'img', metrics: _metrics, problem: null);
      },
      ask: ({required base64Image, required prompt}) async {
        if (prompt.contains('顶部标题精确')) return '{"matches":true}';
        if (prompt.contains('底部输入框中的正文')) return '{"matches":true}';
        if (prompt.contains('composerEmpty')) {
          return '{"composerEmpty":false,"newOutgoingExact":false}';
        }
        if (prompt.contains('“粘贴”按钮')) return '{"found":true,"x":500,"y":500}';
        if (prompt.contains('“发送”按钮')) return '{"found":true,"x":900,"y":900}';
        return '{"found":true,"x":500,"y":800}';
      },
      sleep: (_) async {},
      tap: (x, y, {int? displayId}) async {
        expect(displayId, 42);
        if (x > 800) sendTaps++;
        return true;
      },
      swipe: (_, _, _, _, {int durationMs = 300, int? displayId}) async {
        expect(displayId, 42);
        return true;
      },
      displayId: 42,
      verificationAttempts: 2,
    );

    final result = await fallback.send('exact body');
    expect(result.state, WechatVisualState.unknown, reason: result.message);
    expect(result.dispatched, isTrue);
    expect(sendTaps, 1);
  });
}
