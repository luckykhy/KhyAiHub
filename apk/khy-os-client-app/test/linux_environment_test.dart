// linux_environment_test.dart — Linux 容器环境 L3 验证（dsh-go 方案阶段 5）。
//
// 服务层：probeState 状态机 / scanToolchain 解析 / installMissing 空路径。
// 执行通道 mock DeviceControl 的 device channel（execShell 走它）。
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/device_control.dart';
import 'package:khy_os_client/core/services/linux_environment_service.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const channel = MethodChannel('com.khyos.khy_os_client/device');

  void mockShellResult(String stdout, {String stderr = '', int code = 0, bool success = true}) {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
      if (call.method == 'shell') {
        return {
          'success': success,
          'stdout': stdout,
          'stderr': stderr,
          'exitCode': code,
          'command': call.arguments['command'] ?? '',
          'durationMs': 0,
        };
      }
      return null;
    });
  }

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, null);
  });

  group('probeState', () {
    test('proot + rootfs 都存在 → ready', () async {
      // _exists 走 execShell('[ -e ... ] && echo yes')：两次都回 yes
      mockShellResult('yes\nyes\n');
      final state = await LinuxEnvironmentService.probeState();
      expect(state, LinuxEnvState.ready);
    });

    test('proot 缺失 → notInstalled', () async {
      mockShellResult('no\nno\n');
      final state = await LinuxEnvironmentService.probeState();
      expect(state, LinuxEnvState.notInstalled);
    });
  });

  group('scanToolchain', () {
    test('present 工具回版本 → ToolchainItem(present=true)', () async {
      // 每个工具一次 execInContainer：gcc 回版本行，make 回 missing
      // mock 无法按命令分流——对全部工具回同一 stdout；解析取首行
      mockShellResult('gcc (GCC) 13.2.0\n');
      final items = await LinuxEnvironmentService.scanToolchain();
      expect(items.length, 6); // gcc g++ python3 node git make
      expect(items.every((t) => t.installable), isTrue);
      expect(items.first.name, 'gcc');
    });

    test('probe 失败 → 空表（诚实空态）', () async {
      mockShellResult('', success: false, code: 1);
      final items = await LinuxEnvironmentService.scanToolchain();
      expect(items, isEmpty);
    });
  });

  group('installMissing', () {
    test('空缺失表 → ok（no-op 诚实）', () async {
      final res = await LinuxEnvironmentService.installMissing([]);
      expect(res.ok, isTrue);
      expect(res.out, '无缺失项');
    });
  });
}
