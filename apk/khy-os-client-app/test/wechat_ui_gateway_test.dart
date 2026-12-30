import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/device_control.dart';
import 'package:khy_os_client/core/services/wechat_ui_gateway.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const channel = MethodChannel('com.khyos.khy_os_client/device');

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, null);
  });

  test('typed snapshot preserves structured fields and node bounds', () async {
    MethodCall? seen;
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
          seen = call;
          return {
            'success': true,
            'code': 'ok',
            'packageName': 'com.tencent.mm',
            'windowId': 7,
            'generation': 9,
            'capturedAtMs': 123,
            'windowActive': true,
            'windowFocused': true,
            'displayId': 42,
            'width': 1080,
            'height': 1920,
            'nodes': [
              {
                'nodeId': 'n1',
                'text': '你好',
                'editable': true,
                'visibleToUser': true,
                'enabled': true,
                'bounds': {'left': 1, 'top': 2, 'right': 30, 'bottom': 40},
              },
            ],
          };
        });
    final snapshot = await const DeviceWechatUiGateway(displayId: 42)
        .snapshot();
    expect(seen?.method, 'a11ySnapshot');
    expect(seen?.arguments['displayId'], 42);
    expect(snapshot.success, isTrue);
    expect(snapshot.displayId, 42);
    expect(snapshot.windowId, 7);
    expect(snapshot.generation, 9);
    expect(snapshot.nodes.single.text, '你好');
    expect(snapshot.nodes.single.editable, isTrue);
    expect(snapshot.nodes.single.bounds.width, 29);
  });

  test(
    'input and click forward exact arguments and preserve unknown dispatch',
    () async {
      final calls = <MethodCall>[];
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, (call) async {
            calls.add(call);
            return {
              'success': false,
              'code': 'timeout',
              'accepted': false,
              'verified': false,
              'dispatchMayHaveOccurred': null,
            };
          });
      final gateway = DeviceWechatUiGateway(displayId: 42);
      final input = await gateway.setTextAndReadback(
        generation: 3,
        windowId: 4,
        packageName: 'com.tencent.mm',
        nodeId: 'n',
        fingerprint: 'f',
        text: ' 原文 ',
        timeoutMs: 50,
      );
      final click = await gateway.clickNode(
        generation: 3,
        windowId: 4,
        packageName: 'com.tencent.mm',
        nodeId: 'n',
        fingerprint: 'f',
      );
      expect(input.success, isFalse);
      expect(input.code, 'timeout');
      expect(input.dispatchMayHaveOccurred, isTrue);
      expect(click.dispatchMayHaveOccurred, isTrue);
      expect(calls[0].method, 'a11ySetTextAndReadback');
      expect(calls[0].arguments['text'], ' 原文 ');
      expect(calls[0].arguments['displayId'], 42);
      expect(calls[0].arguments['timeoutMs'], 50);
      expect(calls[1].method, 'a11yClickNode');
      expect(calls[1].arguments['displayId'], 42);
    },
  );

  test(
    'malformed snapshot and missing replies are structured failures',
    () async {
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, (call) async {
            if (call.method == 'a11ySnapshot') {
              return {'success': true, 'nodes': 'bad'};
            }
            return null;
          });
      final gateway = DeviceWechatUiGateway();
      final snapshot = await gateway.snapshot();
      expect(snapshot.success, isFalse);
      expect(snapshot.code, contains('malformed_response'));
      final input = await gateway.setTextAndReadback(
        generation: 1,
        windowId: 1,
        packageName: 'com.tencent.mm',
        nodeId: 'n',
        fingerprint: 'f',
        text: 'x',
        timeoutMs: 1,
      );
      expect(input.success, isFalse);
      expect(input.malformed, isTrue);
    },
  );

  test(
    'platform exceptions preserve native code and dispatch uncertainty',
    () async {
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, (call) async {
            throw PlatformException(code: 'window_lost', message: 'gone');
          });
      final gateway = DeviceWechatUiGateway();
      expect((await gateway.snapshot()).code, contains('window_lost'));
      final click = await gateway.clickNode(
        generation: 1,
        windowId: 1,
        packageName: 'com.tencent.mm',
        nodeId: 'n',
        fingerprint: 'f',
      );
      expect(click.code, 'window_lost');
      expect(click.dispatchMayHaveOccurred, isTrue);
    },
  );

  test('display-bound snapshot rejects a different display identity', () async {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(
          channel,
          (_) async => {'success': true, 'displayId': 41, 'nodes': <Object?>[]},
        );
    final snapshot = await const DeviceWechatUiGateway(displayId: 42)
        .snapshot();
    expect(snapshot.success, isFalse);
    expect(snapshot.code, contains('display_mismatch'));
    expect(snapshot.displayId, 42);
  });

  test('DeviceControl wrappers return raw structured maps', () async {
    final methods = <String>[];
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
          methods.add(call.method);
          return {
            'success': true,
            'code': 'ok',
            'accepted': true,
            'verified': true,
            'observedText': 'x',
            'dispatchMayHaveOccurred': false,
          };
        });
    expect(
      (await DeviceControl.a11ySnapshot(displayId: 42))['success'],
      isTrue,
    );
    final input = await DeviceControl.a11ySetTextAndReadback(
      generation: 1,
      windowId: 2,
      packageName: 'com.tencent.mm',
      nodeId: 'n',
      fingerprint: 'f',
      text: 'x',
      timeoutMs: 9,
      displayId: 42,
    );
    expect(input['verified'], isTrue);
    final click = await DeviceControl.a11yClickNode(
      generation: 1,
      windowId: 2,
      packageName: 'com.tencent.mm',
      nodeId: 'n',
      fingerprint: 'f',
      displayId: 42,
    );
    expect(click['dispatchMayHaveOccurred'], isFalse);
    expect(methods, [
      'a11ySnapshot',
      'a11ySetTextAndReadback',
      'a11yClickNode',
    ]);
  });
}
