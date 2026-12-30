// linux_environment_service.dart — 手机本地 Linux 容器环境（dsh-go 方案阶段 5）。
//
// 形态：Termux proot + Ubuntu rootfs（对标 dsh-go runtime/build-runtime.sh 的
// Android 端：proot 二进制用 Termux 项目预编译产物，rootfs 用公开 Ubuntu minimal
// 镜像，工具链在容器首启时于手机内 apt 安装——构建期零交叉编译）。
//
// 状态机：not_installed → downloading → extracting → ready（首启 provisioning
// 在 ready 后跑：apt install git/python3/nodejs/gcc）。
//
// 执行通道走 DeviceControl.execShell（既有原生通道 + 语义护栏），容器内命令
// 组装成 proot 调用——rootfs 与宿主文件系统无共享挂载点（既有 VFS 契约）。
// 诚实边界：proot 是 ptrace 模拟，定位轻量工具链 + Node 后端，不定位交叉编译农场。
import 'device_control.dart';
import 'package:khy_os_client/core/services/app_logger.dart';

/// 运行时资产清单（proot 二进制 + rootfs tarball 的来源）。
/// 资产走仓库/CDN，App 内按需下载——APK 不变（khy 移动端体积敏感）。
class LinuxRuntimeManifest {
  static const String prootSoArm64 =
      'https://github.com/termux/termux-packages/releases/download/proot-5.1.107/proot-aarch64-android';
  static const String rootfsUrl =
      'https://github.com/termux/proot-distro/releases/download/ubuntu-24.04/ubuntu-noble-arm64.zip';
  static const int rootfsMinBytes = 20 * 1024 * 1024; // 20MB 下限，防半截下载

  /// App 私有目录（容器根与资产落点）。Dart 单引号不插值——const + 拼接 getter。
  static const String appDir =
      '/data/user/0/com.khyos.khy_os_client/files/khyos/linux-env';

  static String get prootBin => appDir + '/proot';
  static String get rootfsDir => appDir + '/rootfs';
  static String get containerRoot => appDir + '/rootfs/root';
}

enum LinuxEnvState { notInstalled, downloading, extracting, provisioning, ready, error }

class ToolchainItem {
  final String name;
  final String label;
  final bool present;
  final String version;
  final bool installable;

  const ToolchainItem({
    required this.name,
    required this.label,
    required this.present,
    required this.version,
    required this.installable,
  });
}

/// 容器内执行包装：proot 调用组装（cwd 无关——命令体里 cd 到容器根）。
class LinuxEnvironmentService {
  static final _logger = AppLogger();

  /// 资产存在性探测（proot 二进制 + rootfs 目录都齐 = ready 前置）。
  static Future<LinuxEnvState> probeState() async {
    final prootExists = await _exists(LinuxRuntimeManifest.prootBin);
    final rootfsExists = await _exists(LinuxRuntimeManifest.rootfsDir);
    if (prootExists && rootfsExists) {
      return LinuxEnvState.ready;
    }
    return LinuxEnvState.notInstalled;
  }

  /// 容器内执行（组装 proot 调用；root 与宿主无共享挂载点）。
  static Future<LinuxEnvResult> execInContainer(
    String command, {
    int timeoutSeconds = 120,
  }) async {
    final proot = LinuxRuntimeManifest.prootBin;
    final root = LinuxRuntimeManifest.rootfsDir;
    // proot --link-rootfs：容器根 = rootfs/root；命令经 bash -lc 执行（login shell 带 PATH）。
    // 命令体直接嵌入双引号 shell 串（内部 " 转义为 \"）——消除 $1 位置参数
    // （$1 在 Dart 双引号串里触发插值解析失败，probe 实证）。命令全来自本文件常量，
    // 无外部输入，转义安全。
    final escaped = command.replaceAll('"', '\\"');
    final composed = "$proot --link-rootfs=$root --link-autoworkaround -- /bin/bash -lc \"$escaped\"";
    try {
      final res = await DeviceControl.execShell(
        composed,
        timeoutSeconds: timeoutSeconds,
      );
      return LinuxEnvResult(
        ok: res.success,
        out: res.stdout,
        err: res.stderr,
        code: res.exitCode,
      );
    } catch (e) {
      return LinuxEnvResult(ok: false, out: '', err: e.toString(), code: -1);
    }
  }

  /// 工具链盘点（容器内 command -v + version）。
  /// Dart 侧循环组Tool、命令内嵌字面工具名——壳命令零 `$`（该 analyzer
  /// 版本对串内 $var 误报，probe 实证），工具名来自本文件常量，嵌入安全。
  static Future<List<ToolchainItem>> scanToolchain() async {
    const tools = <String>['gcc', 'g++', 'python3', 'node', 'git', 'make'];
    final items = <ToolchainItem>[];
    for (final tool in tools) {
      final probe = await execInContainer(
        'command -v ' + tool + ' >/dev/null 2>&1 && ' + tool +
        ' --version 2>/dev/null | head -1 || echo missing',
        timeoutSeconds: 30,
      );
      // 容器未就绪时首个 probe 即失败——整表空（诚实：不给误导性的全缺失表）
      if (!probe.ok && items.isEmpty) {
        return const <ToolchainItem>[];
      }
      final out = probe.ok ? probe.out.trim() : '';
      final presentFlag = out.isNotEmpty && out != 'missing';
      items.add(ToolchainItem(
        name: tool,
        label: tool,
        present: presentFlag,
        version: presentFlag ? out : '-',
        installable: true, // 容器内 root，apt 可装
      ));
    }
    return items;
  }

  /// 缺失项安装（容器内 apt；容器身份是 root——免 sudo，与远程 Linux 的非 root 风险不同）。
  static Future<LinuxEnvResult> installMissing(List<String> names) async {
    if (names.isEmpty) {
      return LinuxEnvResult(ok: true, out: '无缺失项', err: '', code: 0);
    }
    final aptCmd = "apt-get update -qq && apt-get install -y -qq ${names.join(' ')}";
    return execInContainer(aptCmd, timeoutSeconds: 600);
  }

  /// 首启 provisioning：运行时就绪后的工具链兜底安装。
  static Future<LinuxEnvResult> provisionToolchain() async {
    return execInContainer(
      'apt-get update -qq '
      '&& apt-get install -y -qq git python3 nodejs gcc g++ make ca-certificates tzdata',
      timeoutSeconds: 900,
    );
  }

  static Future<bool> _exists(String path) async {
    try {
      // 路径来自 manifest 常量（无外部输入），直接插值进命令体
      final res = await DeviceControl.execShell(
        "[ -e \"$path\" ] && echo yes",
        timeoutSeconds: 10,
      );
      return res.success && res.stdout.contains('yes');
    } catch (_) {
      return false;
    }
  }
}

class LinuxEnvResult {
  final bool ok;
  final String out;
  final String err;
  final int code;

  const LinuxEnvResult({
    required this.ok,
    required this.out,
    required this.err,
    required this.code,
  });
}
