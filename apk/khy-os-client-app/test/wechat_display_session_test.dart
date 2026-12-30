import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/device_control.dart';
import 'package:khy_os_client/core/services/wechat_display_session.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const channel = MethodChannel('com.khyos.khy_os_client/device');

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, null);
  });

  Map<String, Object?> acquisition({bool ownFocus = true}) => {
    'success': true,
    'code': 'ok',
    'message': '',
    'token': 'lease-token',
    'displayId': 42,
    'width': 1080,
    'height': 1920,
    'dpi': 420,
    'ownFocus': ownFocus,
    'expiresAt': 123456,
  };

  test(
    'acquire requires an independently focused display and returns a handle',
    () async {
      final calls = <MethodCall>[];
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, (call) async {
            calls.add(call);
            if (call.method == 'taskDisplayStatus') {
              return {'success': true, 'leases': []};
            }
            return acquisition();
          });
      final session = DeviceWechatDisplaySession();
      final handle = await session.acquire('com.tencent.mm');
      expect(handle.token, 'lease-token');
      expect(handle.displayId, 42);
      expect(handle.width, 1080);
      expect(handle.height, 1920);
      expect(handle.dpi, 420);
      expect(calls.map((call) => call.method), [
        'taskDisplayStatus',
        'taskDisplayAcquire',
      ]);
      expect(calls.last.arguments, {'packageName': 'com.tencent.mm'});
    },
  );

  test(
    'acquire rejects missing ownFocus instead of using the physical display',
    () async {
      final methods = <String>[];
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, (call) async {
            methods.add(call.method);
            if (call.method == 'taskDisplayStatus') {
              return {'success': true, 'leases': []};
            }
            if (call.method == 'taskDisplayRelease') {
              return {'success': true};
            }
            return acquisition(ownFocus: false);
          });
      await expectLater(
        DeviceWechatDisplaySession().acquire('com.tencent.mm'),
        throwsA(
          isA<WechatDisplayException>().having(
            (e) => e.code,
            'code',
            'display_focus_unavailable',
          ),
        ),
      );
      expect(methods, [
        'taskDisplayStatus',
        'taskDisplayAcquire',
        'taskDisplayRelease',
      ]);
    },
  );

  test('malformed post-create geometry releases the issued token', () async {
    final methods = <String>[];
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
          methods.add(call.method);
          if (call.method == 'taskDisplayStatus') {
            return {'success': true, 'leases': []};
          }
          if (call.method == 'taskDisplayRelease') {
            expect(call.arguments, {'token': 'lease-token'});
            return {'success': true};
          }
          return acquisition()..['width'] = 0;
        });
    await expectLater(
      DeviceWechatDisplaySession().acquire('com.tencent.mm'),
      throwsA(
        isA<WechatDisplayException>().having(
          (e) => e.code,
          'code',
          'malformed_response',
        ),
      ),
    );
    expect(methods.last, 'taskDisplayRelease');
  });

  test('acquire preserves native structured failure', () async {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
          if (call.method == 'taskDisplayStatus') {
            return {'success': true, 'leases': []};
          }
          return {
            'success': false,
            'code': 'display_unavailable',
            'message': '没有可用后台显示',
          };
        });
    await expectLater(
      DeviceWechatDisplaySession().acquire('com.tencent.mm'),
      throwsA(
        isA<WechatDisplayException>()
            .having((e) => e.code, 'code', 'display_unavailable')
            .having((e) => e.message, 'message', '没有可用后台显示'),
      ),
    );
  });

  test('release is idempotent and never repeats the native release', () async {
    final calls = <MethodCall>[];
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
          calls.add(call);
          if (call.method == 'taskDisplayStatus') {
            return {'success': true, 'leases': []};
          }
          if (call.method == 'taskDisplayAcquire') return acquisition();
          return {'success': true, 'code': 'ok', 'message': ''};
        });
    final session = DeviceWechatDisplaySession();
    final handle = await session.acquire('com.tencent.mm');
    await session.release(handle);
    await session.release(handle);
    final releases = calls.where((call) => call.method == 'taskDisplayRelease');
    expect(releases, hasLength(1));
    expect(releases.single.arguments, {'token': 'lease-token'});
  });

  test(
    'status returns native leases and preserves structured failures',
    () async {
      var fail = true;
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, (call) async {
            if (fail) {
              return {
                'success': false,
                'code': 'status_unavailable',
                'message': '不可用',
              };
            }
            return {
              'success': true,
              'leases': [
                {'token': 'lease-token', 'displayId': 42},
              ],
            };
          });
      final session = DeviceWechatDisplaySession();
      await expectLater(
        session.status(),
        throwsA(
          isA<WechatDisplayException>().having(
            (e) => e.code,
            'code',
            'status_unavailable',
          ),
        ),
      );
      fail = false;
      expect((await session.status()).single['displayId'], 42);
    },
  );

  test(
    'acquire fails closed when an earlier lease may own the display',
    () async {
      var acquireCalls = 0;
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, (call) async {
            if (call.method == 'taskDisplayAcquire') {
              acquireCalls++;
            }
            return {
              'success': true,
              'leases': [
                {'token': 'orphan-token', 'displayId': 41},
              ],
            };
          });
      await expectLater(
        DeviceWechatDisplaySession().acquire('com.tencent.mm'),
        throwsA(
          isA<WechatDisplayException>().having(
            (e) => e.code,
            'code',
            'previous_outcome_unknown',
          ),
        ),
      );
      expect(acquireCalls, 0);
    },
  );

  test('acquire fails closed when lease status cannot be confirmed', () async {
    var acquireCalls = 0;
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
          if (call.method == 'taskDisplayAcquire') {
            acquireCalls++;
          }
          return {
            'success': false,
            'code': 'status_unavailable',
            'message': '状态不可用',
          };
        });
    await expectLater(
      DeviceWechatDisplaySession().acquire('com.tencent.mm'),
      throwsA(
        isA<WechatDisplayException>().having(
          (e) => e.code,
          'code',
          'status_unavailable',
        ),
      ),
    );
    expect(acquireCalls, 0);
  });

  test(
    'DeviceControl task-display wrappers forward exact contract arguments',
    () async {
      final calls = <MethodCall>[];
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, (call) async {
            calls.add(call);
            if (call.method == 'taskDisplayStatus') {
              return {'success': true, 'leases': []};
            }
            return acquisition();
          });
      await DeviceControl.taskDisplayAcquire(
        packageName: 'com.tencent.mm',
        component: 'com.tencent.mm/.ui.LauncherUI',
      );
      await DeviceControl.taskDisplayRelease('lease-token');
      await DeviceControl.taskDisplayStatus();
      expect(calls[0].arguments['component'], 'com.tencent.mm/.ui.LauncherUI');
      expect(calls[1].arguments, {'token': 'lease-token'});
      expect(calls[2].arguments, isNull);
    },
  );
}
