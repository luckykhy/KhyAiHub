import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/device_control.dart';
import 'package:khy_os_client/ui/screens/qr_scan_screen.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(
          const MethodChannel('com.khyos.khy_os_client/device'),
          null,
        );
  });

  test('setPairingScanOpen notifies native side with boolean state', () async {
    final calls = <MethodCall>[];
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(
          const MethodChannel('com.khyos.khy_os_client/device'),
          (call) async {
            calls.add(call);
            return <String, Object?>{'ok': true, 'open': call.arguments['open']};
          },
        );

    await DeviceControl.setPairingScanOpen(true);
    await DeviceControl.setPairingScanOpen(false);

    expect(calls.map((c) => c.method).toList(), [
      'pairingScanOpen',
      'pairingScanOpen',
    ]);
    expect(calls.map((c) => (c.arguments as Map)['open']).toList(), [
      true,
      false,
    ]);
  });

  test('QrScanScreen announcement defaults off and is opt-in', () {
    expect(const QrScanScreen().announceScanPage, isFalse);
    expect(const QrScanScreen(announceScanPage: true).announceScanPage, isTrue);
  });
}
