import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/device_control.dart';
import 'package:khy_os_client/core/tools/builtin_tools.dart';
import 'package:khy_os_client/core/tools/tool_engine.dart';

/// 提权通道（khyos 自带的 sidecar 代理）的契约测试。
///
/// 为什么只剩一条通道：2026-11-12 人裁决「完全移除第三方提权应用依赖」。
/// 提权由 khyos 自带的 uid 2000 代理提供，接口形状不变，所以这组断言
/// 改的是**语义**（通道标识是 sidecar，不是某个第三方版本号），不是契约。
void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  const channel = MethodChannel('com.khyos.khy_os_client/device');

  void mockChannel(Object? Function(MethodCall call) handler) {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
          return handler(call);
        });
  }

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, null);
  });

  group('提权通道', () {
    test('代理在位且可用时，报 available', () async {
      mockChannel((call) {
        expect(call.method, 'elevationStatus');
        return {'installed': true, 'running': true, 'version': 'sidecar'};
      });
      final status = await DeviceControl.getElevationStatus();
      expect(status.available, true);
      expect(status.version, 'sidecar');
      expect(status.toString(), contains('已就绪'));
    });

    test('代理在位但不可用时，不算可用', () async {
      mockChannel((_) => {'installed': true, 'running': false, 'version': ''});
      final status = await DeviceControl.getElevationStatus();
      expect(status.installed, true);
      expect(status.available, false);
    });

    test('通道报错时降级为「不可用」而不是抛异常', () async {
      mockChannel((_) => throw PlatformException(code: 'no impl'));
      final status = await DeviceControl.getElevationStatus();
      expect(status.installed, false);
      expect(status.available, false);
    });

    test('execShellElevated 在代理可用时走提权通道', () async {
      var elevatedCalled = false;
      mockChannel((call) {
        switch (call.method) {
          case 'elevationStatus':
            return {'installed': true, 'running': true, 'version': 'sidecar'};
          case 'elevatedShell':
            elevatedCalled = true;
            return {
              'success': true,
              'stdout': 'ok',
              'stderr': '',
              'exitCode': 0,
              'via': 'sidecar',
            };
          default:
            return <Object?>{};
        }
      });
      final r = await DeviceControl.execShellElevated('dumpsys battery');
      expect(elevatedCalled, true);
      expect(r.success, true);
      expect(r.stdout, 'ok');
    });

    test('execShellElevated 在代理不可用时降级到普通 shell', () async {
      var plainCalled = false;
      mockChannel((call) {
        switch (call.method) {
          case 'elevationStatus':
            return {'installed': false, 'running': false, 'version': ''};
          case 'shell':
            plainCalled = true;
            return {
              'success': false,
              'stdout': '',
              'stderr': 'permission denied',
              'exitCode': 126,
            };
          default:
            return <Object?>{};
        }
      });
      final r = await DeviceControl.execShellElevated(
        'screencap /sdcard/x.png',
      );
      expect(plainCalled, true);
      expect(r.success, false);
      expect(r.stderr, contains('permission denied'));
    });
  });

  group('elevate op=prompt', () {
    ToolDef elevateTool() =>
        createBuiltinTools().firstWhere((t) => t.name == 'elevate');

    test('schema advertises prompt for authorization loss', () {
      final schema = elevateTool().inputSchema;
      final op =
          (schema['properties'] as Map<String, dynamic>)['op']
              as Map<String, dynamic>;
      expect(op['enum'], contains('prompt'));
      expect(elevateTool().description, contains('授权消失/撤销'));
    });

    test(
      'forwards prompt to the native bridge and returns its receipt',
      () async {
        MethodCall? seen;
        mockChannel((call) {
          seen = call;
          return {
            'ok': true,
            'notification_posted': true,
            'device_auth': 'unpaired',
            'message': '已发起配对：下拉通知栏填 6 位码。',
          };
        });
        final result = await elevateTool().execute({'op': 'prompt'});
        expect(seen?.method, 'elevateTool');
        expect((seen?.arguments as Map)['op'], 'prompt');
        expect(result.success, true);
        expect(result.output, contains('已发起配对'));
      },
    );

    test('notification failure stays a tool failure', () async {
      mockChannel(
        (call) => {
          'ok': false,
          'notification_posted': false,
          'device_auth': 'unpaired',
          'message': '配对通知发送失败：请检查 khy-os 通知权限后重试。',
        },
      );
      final result = await elevateTool().execute({'op': 'prompt'});
      expect(result.success, false);
      expect(result.output, contains('通知权限'));
    });

    test('invalid op error lists prompt', () async {
      final result = await elevateTool().execute({'op': 'restart'});
      expect(result.success, false);
      expect(result.output, contains('status/prompt/pair/raise/on/off'));
    });
  });

  group('auto pairing', () {
    test('returns accessibility requirement without leaking a code', () async {
      mockChannel((call) {
        expect(call.method, 'autoPairElevation');
        return {
          'ok': false,
          'code': 'needs_accessibility',
          'message': '需要开启无障碍服务',
        };
      });
      final result = await DeviceControl.autoPairElevation();
      expect(result.ok, false);
      expect(result.code, 'needs_accessibility');
      expect(result.message, contains('无障碍'));
    });

    test('returns paired state after native auto pairing', () async {
      mockChannel(
        (call) => {'ok': true, 'message': '配对成功', 'device_auth': 'paired'},
      );
      final result = await DeviceControl.autoPairElevation();
      expect(result.ok, true);
      expect(result.deviceAuth, 'paired');
      expect(result.message, contains('配对成功'));
    });
  });
}
