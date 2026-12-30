import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/device_control.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const channel = MethodChannel('com.khyos.khy_os_client/device');

  setUp(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (_) async => null);
  });

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, null);
  });

  void mockResult(Object? result) {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (_) async => result);
  }

  test('maps the native ready snapshot', () async {
    mockResult({'ready': true, 'status': 'ready'});
    expect(
      await DeviceControl.accessibilityStatus(),
      AccessibilityStatus.ready,
    );
    expect(await DeviceControl.isAccessibilityReady(), isTrue);
  });

  test('maps the native not_ready snapshot', () async {
    mockResult({'ready': false, 'status': 'not_ready'});
    expect(
      await DeviceControl.accessibilityStatus(),
      AccessibilityStatus.notReady,
    );
    expect(await DeviceControl.isAccessibilityReady(), isFalse);
  });

  test(
    'PlatformException means unknown and the bool wrapper fails closed',
    () async {
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, (_) async {
            throw PlatformException(code: 'probe_failed');
          });
      expect(
        await DeviceControl.accessibilityStatus(),
        AccessibilityStatus.unknown,
      );
      expect(await DeviceControl.isAccessibilityReady(), isFalse);
    },
  );

  test('MissingPluginException means unknown', () async {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (_) async {
          throw MissingPluginException();
        });
    expect(
      await DeviceControl.accessibilityStatus(),
      AccessibilityStatus.unknown,
    );
    expect(await DeviceControl.isAccessibilityReady(), isFalse);
  });

  test(
    'null, non-map, missing and contradictory payloads are unknown',
    () async {
      for (final result in <Object?>[
        null,
        true,
        <String, Object?>{},
        {'ready': true},
        {'status': 'ready'},
        {'ready': true, 'status': 'not_ready'},
        {'ready': false, 'status': 'ready'},
        {'ready': 'true', 'status': 'ready'},
      ]) {
        mockResult(result);
        expect(
          await DeviceControl.accessibilityStatus(),
          AccessibilityStatus.unknown,
          reason: 'payload: $result',
        );
        expect(
          await DeviceControl.isAccessibilityReady(),
          isFalse,
          reason: 'payload: $result',
        );
      }
    },
  );
}
