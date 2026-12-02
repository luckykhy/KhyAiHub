import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../../ui/theme/app_colors.dart';
import '../../ui/theme/design_tokens.dart';

/// Amoo-only MITM controls. Default off; every start passes through an explicit
/// confirmation dialog and the Android VPN consent screen.
class AmooMitmCard extends StatefulWidget {
  const AmooMitmCard({super.key});

  @override
  State<AmooMitmCard> createState() => _AmooMitmCardState();
}

class _AmooMitmCardState extends State<AmooMitmCard> {
  static const _channel = MethodChannel('com.khyos.khy_os_client/device');
  static const _device = 'device';
  static const _pcRelay = 'pc_relay';

  bool _busy = false;
  String _backend = _device;
  Map<String, dynamic> _status = <String, dynamic>{};
  Map<String, dynamic> _legacy = <String, dynamic>{};
  String _note = '';
  Timer? _poll;
  Timer? _startupPoll;

  @override
  void initState() {
    super.initState();
    _refresh();
    _refreshLegacy();
  }

  Future<void> _refreshLegacy() async {
    try {
      final value = await _channel.invokeMapMethod<String, dynamic>(
        'amooMitmLegacyStatus',
      );
      if (!mounted) return;
      setState(() => _legacy = value ?? <String, dynamic>{});
    } catch (_) {
      // Older APK: no legacy migration entry.
    }
  }

  @override
  void dispose() {
    _poll?.cancel();
    _startupPoll?.cancel();
    super.dispose();
  }

  Future<void> _refresh() async {
    try {
      final value = await _channel.invokeMapMethod<String, dynamic>(
        'amooMitmStatus',
      );
      if (!mounted) return;
      setState(() {
        _status = value ?? <String, dynamic>{};
        final backend = _status['backend']?.toString();
        if (backend != null && (backend == _device || backend == _pcRelay)) {
          _backend = backend;
        }
      });
      final active =
          _status['running'] == true || _status['state'] == 'starting';
      if (active) {
        _startupPoll?.cancel();
        _startupPoll = null;
      }
      if (active && _poll == null) {
        _poll = Timer.periodic(const Duration(seconds: 3), (_) => _refresh());
      } else if (!active) {
        _poll?.cancel();
        _poll = null;
      }
    } catch (_) {
      // Old APK / non-Android host: keep the settings page usable.
    }
  }

  Future<bool> _confirmStart() async {
    final palette = AppPalette.of(context);
    final accepted = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('开启 Amoo TLS 解密？'),
        content: const Text(
          '仅覆盖 com.stepos.ailauncher 及其 StepOS 网络服务。开启后会解密该应用的 HTTPS 流量，'
          '并可能把捕获到的 Authorization 保存在本机凭据库中。\n\n'
          '不会自动安装 CA、不会开机自启、不会覆盖其他应用。'
          '不信任 CA 的应用会连接失败。PC 中继还会把解密后的 HTTP 经 adb reverse '
          '发到你自己的电脑。',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: const Text('取消'),
          ),
          FilledButton(
            style: FilledButton.styleFrom(backgroundColor: palette.warning),
            onPressed: () => Navigator.pop(ctx, true),
            child: const Text('同意并继续'),
          ),
        ],
      ),
    );
    return accepted == true;
  }

  Future<void> _start() async {
    if (_busy || !await _confirmStart()) return;
    setState(() => _busy = true);
    try {
      final value = await _channel.invokeMapMethod<String, dynamic>(
        'amooMitmStart',
        <String, dynamic>{'backend': _backend, 'consent': true},
      );
      if (!mounted) return;
      setState(() {
        _note = value?['vpn'] == 'consent_requested'
            ? '请在系统 VPN 弹窗中点允许；允许后才会启动。'
            : value?['ok'] == true
            ? '已请求启动。'
            : '启动失败：${value?['message'] ?? value?['code'] ?? '未知错误'}';
      });
    } catch (e) {
      if (mounted) setState(() => _note = '启动失败：$e');
    } finally {
      if (mounted) setState(() => _busy = false);
      await _refresh();
      _startupPoll?.cancel();
      int ticks = 0;
      _startupPoll = Timer.periodic(const Duration(seconds: 1), (timer) async {
        ticks += 1;
        await _refresh();
        if (ticks >= 10 ||
            _status['running'] == true ||
            _status['state'] == 'error') {
          timer.cancel();
          _startupPoll = null;
        }
      });
    }
  }

  Future<void> _stop() async {
    setState(() => _busy = true);
    try {
      await _channel.invokeMethod<void>('amooMitmStop');
      if (mounted) setState(() => _note = '已停止。');
    } catch (e) {
      if (mounted) setState(() => _note = '停止失败：$e');
    } finally {
      if (mounted) setState(() => _busy = false);
      await _refresh();
    }
  }

  Future<void> _exportCa() async {
    setState(() => _busy = true);
    try {
      final value = await _channel.invokeMapMethod<String, dynamic>(
        'amooMitmExportCa',
      );
      if (mounted) {
        setState(
          () => _note = value?['ok'] == true
              ? 'CA 已导出：${value?['path']}\n请在系统设置中手动安装为用户 CA。'
              : '导出失败：${value?['message'] ?? value?['code']}',
        );
      }
    } catch (e) {
      if (mounted) setState(() => _note = '导出失败：$e');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _revealRelayToken() async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('显示 PC 配对码？'),
        content: const Text(
          '配对码只显示一次。请只在你自己的电脑上设置 KHY_AMOO_MITM_TOKEN；'
          '不要截图、发到聊天或写进日志。',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(ctx, true),
            child: const Text('显示一次'),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    String? token;
    try {
      final value = await _channel.invokeMapMethod<String, dynamic>(
        'amooMitmRevealRelayToken',
      );
      token = value?['relay_token']?.toString();
      if (!mounted) return;
      if (token == null || token.isEmpty) {
        setState(() => _note = '配对码不可用：${value?['message'] ?? value?['code']}');
        return;
      }
      await showDialog<void>(
        context: context,
        builder: (ctx) => AlertDialog(
          title: const Text('PC 配对码（仅此一次）'),
          content: SelectableText(token!),
          actions: [
            FilledButton(
              onPressed: () => Navigator.pop(ctx),
              child: const Text('我已保存'),
            ),
          ],
        ),
      );
    } catch (e) {
      if (mounted) setState(() => _note = '读取配对码失败：$e');
    } finally {
      token = null;
    }
  }

  Future<void> _removeLegacy() async {
    final accepted = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('移除旧 AmooMITM APK？'),
        content: const Text(
          '系统会弹出卸载确认。卸载后旧 Apex 桥与旧 VPN 不再可用；'
          '请先确认 Khyaihub 内置提供商、AgentBus 和 Apex/无障碍回退已经通过验证。',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(ctx, true),
            child: const Text('继续'),
          ),
        ],
      ),
    );
    if (accepted != true || !mounted) return;
    try {
      final value = await _channel.invokeMapMethod<String, dynamic>(
        'amooMitmRemoveLegacy',
        <String, dynamic>{'confirm': true},
      );
      if (!mounted) return;
      setState(
        () => _note = value?['code'] == 'system_uninstall_opened'
            ? '已打开系统卸载确认。'
            : '未移除：${value?['message'] ?? value?['hint'] ?? value?['code'] ?? '未知状态'}',
      );
      await _refreshLegacy();
    } catch (e) {
      if (mounted) setState(() => _note = '移除失败：$e');
    }
  }

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    final running = _status['running'] == true;
    final state = _status['state']?.toString() ?? 'off';
    final metrics = _status['metrics'] is Map
        ? Map<String, dynamic>.from(_status['metrics'] as Map)
        : <String, dynamic>{};
    final requests = metrics['requests'] ?? 0;
    final failures = metrics['failures'] ?? 0;
    final dnsHijacked = metrics['dns_hijacked'] ?? 0;
    final tcpOpened = metrics['tcp_opened'] ?? 0;
    final fingerprint = _status['ca_fingerprint']?.toString() ?? '';
    final relayReady = _status['relay_auth_ready'] == true;

    return Container(
      key: const Key('amoo-mitm-card'),
      margin: const EdgeInsets.only(bottom: AppSpacing.cardGap),
      padding: const EdgeInsets.all(AppSpacing.cardPadNarrow),
      decoration: BoxDecoration(
        color: palette.surface,
        borderRadius: BorderRadius.circular(AppRadius.medium),
        border: Border.all(color: palette.stroke, width: AppStroke.thin),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(Icons.security, size: 18, color: palette.primary),
              const SizedBox(width: AppSpacing.dense),
              Text('Amoo MITM', style: AppText.body),
              const Spacer(),
              Text(
                running ? '运行中' : '未开启',
                style: AppText.micro.copyWith(
                  color: running ? palette.primary : palette.textFaint,
                ),
              ),
            ],
          ),
          const SizedBox(height: AppSpacing.dense),
          Text(
            '默认关闭，覆盖 Amoo 及其 StepOS 网络服务。本机 TLS 解密 + 可选 PC 中继；'
            '只解密 Amoo 域名，不会自动安装证书或自启。',
            style: AppText.micro.copyWith(color: palette.textFaint),
          ),
          const SizedBox(height: AppSpacing.dense),
          DropdownButtonFormField<String>(
            key: const Key('amoo-mitm-backend'),
            initialValue: _backend,
            decoration: const InputDecoration(labelText: '解密后上游'),
            items: const [
              DropdownMenuItem(value: _device, child: Text('本机直连（推荐）')),
              DropdownMenuItem(value: _pcRelay, child: Text('PC 中继（本机 8443）')),
            ],
            onChanged: running || _busy
                ? null
                : (value) {
                    if (value != null) setState(() => _backend = value);
                  },
          ),
          if (fingerprint.isNotEmpty) ...[
            const SizedBox(height: AppSpacing.dense),
            Text(
              'CA SHA-256：$fingerprint',
              style: AppText.micro.copyWith(color: palette.textFaint),
            ),
          ],
          if (running) ...[
            const SizedBox(height: AppSpacing.dense),
            Text(
              '状态 $state · 请求 $requests · 失败 $failures\n'
              'DNS 劫持 $dnsHijacked · TCP $tcpOpened',
              style: AppText.micro.copyWith(color: palette.textFaint),
            ),
          ],
          if (state == 'error' &&
              (_status['last_error']?.toString().isNotEmpty ?? false)) ...[
            const SizedBox(height: AppSpacing.dense),
            Text(
              '错误：${_status['last_error']}',
              style: AppText.micro.copyWith(color: palette.warning),
            ),
          ],
          if (_note.isNotEmpty) ...[
            const SizedBox(height: AppSpacing.dense),
            Text(_note, style: AppText.micro.copyWith(color: palette.primary)),
          ],
          const SizedBox(height: AppSpacing.dense),
          Wrap(
            spacing: AppSpacing.dense,
            runSpacing: AppSpacing.dense,
            children: [
              FilledButton.tonal(
                onPressed: _busy || running ? null : _start,
                child: const Text('开启'),
              ),
              OutlinedButton(
                onPressed: _busy || !running ? null : _stop,
                child: const Text('停止'),
              ),
              OutlinedButton(
                onPressed: _busy ? null : _exportCa,
                child: const Text('导出 CA'),
              ),
              OutlinedButton(
                key: const Key('amoo-mitm-reveal-relay'),
                onPressed: _busy ? null : _revealRelayToken,
                child: Text(relayReady ? '显示 PC 配对码' : '查看 PC 配对码'),
              ),
              if (_legacy['installed'] == true && _legacy['recognized'] == true)
                OutlinedButton(
                  key: const Key('amoo-mitm-remove-legacy'),
                  onPressed: _busy ? null : _removeLegacy,
                  child: const Text('移除旧 AmooMITM'),
                ),
            ],
          ),
          const SizedBox(height: AppSpacing.dense),
          Text(
            'PC 中继：在手机点「显示 PC 配对码」，在本机设置 KHY_AMOO_MITM_TOKEN，'
            '然后运行 node scripts/amoo-mitm.cjs。配对码不会进入普通状态回执。',
            style: AppText.micro.copyWith(color: palette.textFaint),
          ),
        ],
      ),
    );
  }
}
