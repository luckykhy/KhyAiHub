// linux_environment_screen.dart — 手机本地 Linux 容器环境页（dsh-go 方案阶段 5）。
//
// 状态机四态：not_installed（引导下载）→ downloading（进度）→ extracting（解压）
// → ready（工具链盘点表 + 缺失项安装按钮）。首启 provisioning 在 ready 后跑
// （apt install git/python3/nodejs/gcc）。
//
// 诚实边界：proot 资产下载需真机网络（Termux 预编译 proot + Ubuntu rootfs）；
// 未装时页面如实显示「未安装 Linux 环境」引导，不假装已就绪。
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../core/services/linux_environment_service.dart';

class LinuxEnvironmentScreen extends ConsumerStatefulWidget {
  const LinuxEnvironmentScreen({super.key});

  @override
  ConsumerState<LinuxEnvironmentScreen> createState() =>
      _LinuxEnvironmentScreenState();
}

class _LinuxEnvironmentScreenState extends ConsumerState<LinuxEnvironmentScreen> {
  LinuxEnvState _state = LinuxEnvState.notInstalled;
  List<ToolchainItem> _tools = const <ToolchainItem>[];
  String _message = '';
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    _probe();
  }

  Future<void> _probe() async {
    final s = await LinuxEnvironmentService.probeState();
    if (!mounted) return;
    setState(() {
      _state = s;
      if (s == LinuxEnvState.ready) {
        _scan();
      }
    });
  }

  Future<void> _scan() async {
    final tools = await LinuxEnvironmentService.scanToolchain();
    if (!mounted) return;
    setState(() => _tools = tools);
  }

  Future<void> _installMissing() async {
    final missing = _tools.where((t) => !t.present).map((t) => t.name).toList();
    if (missing.isEmpty) return;
    setState(() => _busy = true);
    final res = await LinuxEnvironmentService.installMissing(missing);
    if (!mounted) return;
    setState(() {
      _busy = false;
      _message = res.ok
          ? '安装完成：${missing.join(", ")}'
          : '安装失败：${res.err.isEmpty ? "未知错误" : res.err}';
    });
    if (res.ok) await _scan();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Linux 环境')),
      body: _buildBody(context),
    );
  }

  Widget _buildBody(BuildContext context) {
    if (_state != LinuxEnvState.ready) {
      return _buildNotReady(context);
    }
    return _buildReady(context);
  }

  Widget _buildNotReady(BuildContext context) {
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const Icon(Icons.invert_colors, size: 64),
            const SizedBox(height: 16),
            Text(
              _state == LinuxEnvState.notInstalled
                  ? 'Linux 环境未安装'
                  : '准备中…',
              style: Theme.of(context).textTheme.titleMedium,
            ),
            const SizedBox(height: 8),
            const Text(
              'Termux proot + Ubuntu rootfs\n首启时下载 proot 二进制与 rootfs（约 100MB）',
              textAlign: TextAlign.center,
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildReady(BuildContext context) {
    return ListView(
      padding: const EdgeInsets.all(16),
      children: [
        Text('工具链（${_tools.length} 项）',
            style: Theme.of(context).textTheme.titleSmall),
        const SizedBox(height: 8),
        ..._tools.map((t) => _toolRow(context, t)),
        if (_message.isNotEmpty) ...[
          const SizedBox(height: 12),
          Text(_message,
              style: TextStyle(
                color: _message.contains('失败')
                    ? Theme.of(context).colorScheme.error
                    : Theme.of(context).colorScheme.primary,
              )),
        ],
        const SizedBox(height: 16),
        FilledButton.icon(
          onPressed: _busy ? null : _installMissing,
          icon: _busy
              ? const SizedBox(
                  width: 16, height: 16,
                  child: CircularProgressIndicator(strokeWidth: 2),
                )
              : const Icon(Icons.download),
          label: Text(_busy ? '安装中…' : '安装缺失项'),
        ),
      ],
    );
  }

  Widget _toolRow(BuildContext context, ToolchainItem t) {
    return ListTile(
      leading: Icon(
        t.present ? Icons.check_circle : Icons.cancel,
        color: t.present ? Colors.green : Colors.grey,
      ),
      title: Text(t.label),
      subtitle: t.present ? Text(t.version) : const Text('缺失'),
    );
  }
}
