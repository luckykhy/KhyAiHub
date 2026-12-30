import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../../core/services/battery_guard.dart';
import '../../ui/theme/app_colors.dart';
import '../../ui/theme/design_tokens.dart';

/// Amoo/AgentBus keepalive status and opt-out control.
///
/// The native supervisor owns recovery. This card only reads its safe metrics and
/// sends explicit user actions; it never starts a second service or changes global
/// Android settings by itself.
class AmooKeepaliveCard extends StatefulWidget {
  const AmooKeepaliveCard({super.key});

  @override
  State<AmooKeepaliveCard> createState() => _AmooKeepaliveCardState();
}

class _AmooKeepaliveCardState extends State<AmooKeepaliveCard> {
  static const _channel = MethodChannel(
    'com.khyos.khy_os_client/amoo_keepalive',
  );

  bool _busy = false;
  bool _supported = true;
  bool _enabled = true;
  Map<String, dynamic> _status = <String, dynamic>{};
  BatteryStatusInfo _battery = const BatteryStatusInfo.unknown();
  String _note = '';
  Timer? _poll;

  @override
  void initState() {
    super.initState();
    _refresh();
    _refreshBattery();
  }

  @override
  void dispose() {
    _poll?.cancel();
    super.dispose();
  }

  Future<void> _refreshBattery() async {
    final value = await BatteryGuard.status();
    if (!mounted) return;
    setState(() => _battery = value);
  }

  Future<void> _refresh() async {
    try {
      final value = await _channel.invokeMapMethod<String, dynamic>(
        'amooKeepaliveStatus',
      );
      if (!mounted) return;
      setState(() {
        _supported = true;
        _status = value ?? <String, dynamic>{};
        _enabled = _status['enabled'] == true;
      });
      _poll ??= Timer.periodic(const Duration(seconds: 4), (_) => _refresh());
    } on MissingPluginException {
      if (!mounted) return;
      _poll?.cancel();
      _poll = null;
      setState(() {
        _supported = false;
        _note = '当前 APK 还没有 Amoo 连接保活入口，请更新后再试。';
      });
    } catch (error) {
      if (!mounted) return;
      setState(() => _note = '读取保活状态失败：$error');
      _poll ??= Timer.periodic(const Duration(seconds: 4), (_) => _refresh());
    }
  }

  Future<void> _setEnabled(bool value) async {
    if (_busy) return;
    setState(() => _busy = true);
    try {
      final result = await _channel.invokeMapMethod<String, dynamic>(
        'setAmooKeepaliveEnabled',
        <String, dynamic>{'enabled': value},
      );
      if (!mounted) return;
      setState(() {
        _status = result ?? <String, dynamic>{};
        _enabled = _status['enabled'] == true;
        _note = _enabled ? '已开启后台自动恢复。' : '已关闭后台探测；按需聊天仍可使用。';
      });
    } catch (error) {
      if (mounted) setState(() => _note = '保存开关失败：$error');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _kick() async {
    if (_busy) return;
    setState(() => _busy = true);
    try {
      final result = await _channel.invokeMapMethod<String, dynamic>(
        'amooKeepaliveKick',
      );
      if (!mounted) return;
      setState(() {
        _status = result ?? <String, dynamic>{};
        _note = '已请求立即检查 Amoo/AgentBus 通道。';
      });
    } catch (error) {
      if (mounted) setState(() => _note = '立即重试失败：$error');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _requestBatteryWhitelist() async {
    if (_busy) return;
    setState(() => _busy = true);
    try {
      final result = await BatteryGuard.requestWhitelist();
      if (!mounted) return;
      setState(() {
        _note = result.opened
            ? '已打开系统电池优化确认页；返回后请重新检查。'
            : '未能打开系统确认页：${result.message}';
      });
      await _refreshBattery();
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  String _stateLabel() {
    if (!_supported) return '不受支持';
    if (!_enabled) return '已关闭';
    return switch (_status['state']?.toString().toLowerCase()) {
      'healthy' => '健康',
      'starting' => '检查中',
      'listener_only' => '仅 listener 就绪',
      'backoff' || 'degraded' => '恢复中',
      'disabled' => '已关闭',
      _ => '未知',
    };
  }

  Color _stateColor(AppPalette palette) {
    if (!_supported || !_enabled) return palette.textFaint;
    return switch (_status['state']?.toString().toLowerCase()) {
      'healthy' => palette.success,
      'backoff' || 'degraded' => palette.warning,
      _ => palette.primary,
    };
  }

  String _healthLabel(String key) {
    final value = _status[key];
    if (value == true) return '正常';
    if (value == false) return '异常';
    return '未知';
  }

  String _timeLabel(String key) {
    final raw = _status[key];
    final ms = raw is num ? raw.toInt() : 0;
    if (ms <= 0) return '尚无记录';
    final value = DateTime.fromMillisecondsSinceEpoch(ms);
    String two(int n) => n.toString().padLeft(2, '0');
    return '${value.year}-${two(value.month)}-${two(value.day)} '
        '${two(value.hour)}:${two(value.minute)}:${two(value.second)}';
  }

  String _flagLabel(String key) {
    final value = _status[key];
    if (value == true) return '是';
    if (value == false) return '否';
    return '未知';
  }

  Widget _metricRow(String label, String value, AppPalette palette) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 2),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SizedBox(
            width: 76,
            child: Text(
              label,
              style: AppText.secondary.copyWith(color: palette.textSecondary),
            ),
          ),
          Expanded(
            child: Text(
              value,
              style: AppText.secondary.copyWith(color: palette.textPrimary),
            ),
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    final stateColor = _stateColor(palette);
    final notificationEnabled = _status['notification_enabled'];
    final nextRetryMs = (_status['next_retry_at_ms'] as num?)?.toInt() ?? 0;
    final batteryKnown =
        _battery.lastCheckAt > 0 || _battery.manufacturer.isNotEmpty;
    final batteryActionable =
        batteryKnown &&
        (!_battery.isIgnoringBatteryOptimizations ||
            _battery.isBackgroundRestricted);

    return Container(
      key: const Key('amoo-keepalive-card'),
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
              Icon(Icons.sync, size: 18, color: palette.primary),
              const SizedBox(width: AppSpacing.dense),
              Text('Amoo 连接保活', style: AppText.body),
              const Spacer(),
              Text(
                _stateLabel(),
                style: AppText.micro.copyWith(color: stateColor),
              ),
            ],
          ),
          const SizedBox(height: AppSpacing.dense),
          Material(
            type: MaterialType.transparency,
            child: SwitchListTile(
              key: const Key('amoo-keepalive-switch'),
              contentPadding: EdgeInsets.zero,
              title: const Text('后台自动恢复'),
              subtitle: Text(
                _enabled
                    ? '网络变化或 AgentBus 断开时自动检查并退避重连。'
                    : '只停止后台探测，不停止桥，也不停止按需聊天。',
                style: AppText.secondary,
              ),
              value: _enabled,
              onChanged: _busy || !_supported ? null : _setEnabled,
            ),
          ),
          if (_supported) ...[
            const Divider(height: 1),
            const SizedBox(height: AppSpacing.dense),
            _metricRow(
              'HTTP listener',
              _healthLabel('listener_healthy'),
              palette,
            ),
            _metricRow('Amoo 后端', _healthLabel('backend_healthy'), palette),
            _metricRow('最近探测', _timeLabel('last_probe_at_ms'), palette),
            _metricRow('最近成功', _timeLabel('last_success_at_ms'), palette),
            _metricRow(
              '失败 / 重连',
              '${_status['consecutive_failures'] ?? 0} / ${_status['reconnect_count'] ?? 0}',
              palette,
            ),
            _metricRow(
              '活跃 / 网络代际',
              '${_status['active_requests'] ?? 0} / ${_status['network_generation'] ?? 0}',
              palette,
            ),
            _metricRow('解冻闹钟', _flagLabel('thaw_alarm'), palette),
            _metricRow('唤醒锁', _flagLabel('wake_lock'), palette),
            if (nextRetryMs > 0)
              _metricRow('下次重试', _timeLabel('next_retry_at_ms'), palette),
            if ((_status['error_code']?.toString() ?? '').isNotEmpty)
              _metricRow('安全错误码', _status['error_code'].toString(), palette),
            if (notificationEnabled == false)
              Padding(
                padding: const EdgeInsets.only(top: AppSpacing.dense),
                child: Text(
                  '通知被禁用：前台服务可能不在通知栏可见，但保活仍会运行。',
                  style: AppText.secondary.copyWith(color: palette.warning),
                ),
              ),
            const SizedBox(height: AppSpacing.dense),
            Wrap(
              spacing: AppSpacing.dense,
              runSpacing: AppSpacing.micro,
              children: [
                OutlinedButton.icon(
                  key: const Key('amoo-keepalive-kick'),
                  onPressed: _busy ? null : _kick,
                  icon: const Icon(Icons.refresh, size: 16),
                  label: const Text('立即重试'),
                ),
                OutlinedButton.icon(
                  onPressed: _busy ? null : _requestBatteryWhitelist,
                  icon: const Icon(Icons.battery_saver, size: 16),
                  label: const Text('电池优化指引'),
                ),
              ],
            ),
          ],
          if (batteryActionable) ...[
            const SizedBox(height: AppSpacing.dense),
            Text(
              _battery.isBackgroundRestricted
                  ? '系统已限制本应用后台运行；这会影响保活恢复。'
                  : '本应用尚未加入电池优化白名单；锁屏或 Doze 下恢复可能变慢。',
              style: AppText.secondary.copyWith(color: palette.warning),
            ),
          ],
          if (_note.isNotEmpty) ...[
            const SizedBox(height: AppSpacing.dense),
            Text(
              _note,
              style: AppText.secondary.copyWith(color: palette.textSecondary),
            ),
          ],
        ],
      ),
    );
  }
}
