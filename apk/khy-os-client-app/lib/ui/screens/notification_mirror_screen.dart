import 'dart:async';

import 'package:flutter/material.dart';

import '../../core/services/device_control.dart';
import '../../core/services/link_events.dart';
import '../../core/services/notification_mirror.dart';
import '../theme/app_colors.dart';
import '../theme/design_tokens.dart';

/// F-06 通知镜像页：授权位（通知使用权）+ 默认关开关 + 白名单多选 +
/// 敏感屏蔽开关（验证码/银行类默认开）+ 最近状态。配置与状态全部经原生
/// `link_bg` 通道（mirrorConfig / mirrorGetState），事件经 `link_events`。
class NotificationMirrorScreen extends StatefulWidget {
  const NotificationMirrorScreen({super.key});

  @override
  State<NotificationMirrorScreen> createState() =>
      _NotificationMirrorScreenState();
}

class _NotificationMirrorScreenState extends State<NotificationMirrorScreen>
    with WidgetsBindingObserver {
  NotificationMirrorUiState _state = const NotificationMirrorUiState();
  bool _loading = true;
  bool _busy = false;
  List<AppInfo> _apps = const <AppInfo>[];
  StreamSubscription<Map<String, dynamic>>? _eventSub;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _eventSub = LinkEvents.stream.listen(_onLinkEvent);
    unawaited(_refresh());
    unawaited(_loadApps());
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _eventSub?.cancel();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    // 通知使用权在系统设置里授予，回到 App 必须复测，否则会继续显示「未授权」。
    if (state == AppLifecycleState.resumed) {
      unawaited(_refresh());
    }
  }

  Future<void> _refresh() async {
    final next = await NotificationMirrorLinkClient.instance.getState();
    if (!mounted) return;
    setState(() {
      _state = next;
      _loading = false;
    });
  }

  Future<void> _loadApps() async {
    final apps = await DeviceControl.listApps();
    if (!mounted) return;
    setState(() => _apps = apps);
  }

  void _onLinkEvent(Map<String, dynamic> event) {
    final type = event['type']?.toString() ?? '';
    if (type != 'mirrorState' &&
        type != 'mirrorListenerState' &&
        type != 'mirrorPending' &&
        type != 'notificationControlResult') {
      return;
    }
    if (!mounted) return;
    setState(() {
      _state = NotificationMirrorUiState.fromMap(event, fallback: _state);
      if (type == 'notificationControlResult') {
        final ok = event['ok'] == true;
        final action = event['action']?.toString() == 'read' ? '已读' : '清除';
        final canceled = event['canceled'] is num
            ? (event['canceled'] as num).toInt()
            : 0;
        final message = ok
            ? '已处理电脑端$action请求：系统取消 $canceled 条通知'
            : '处理电脑端$action请求失败：${event['code'] ?? 'cancel_failed'}；请检查通知使用权';
        _state = NotificationMirrorUiState.fromMap(
          <String, dynamic>{
            'last_status': message,
            'last_code': 'control_ack',
            'last_message': message,
          },
          fallback: _state,
        );
      }
    });
  }

  Future<void> _applyConfig({
    bool? enabled,
    List<String>? whitelist,
    bool? blockSensitive,
  }) async {
    if (_busy) return;
    setState(() => _busy = true);
    final result = await NotificationMirrorLinkClient.instance.setConfig(
      enabled: enabled ?? _state.enabled,
      whitelist: whitelist ?? _state.whitelist,
      blockSensitive: blockSensitive ?? _state.blockSensitive,
    );
    if (!mounted) return;
    setState(() {
      _busy = false;
      if (result.ok) {
        final merged = result.state;
        _state = NotificationMirrorUiState(
          enabled: merged.enabled,
          authorized: merged.authorized,
          listenerConnected: merged.listenerConnected,
          whitelist: merged.whitelist.isNotEmpty
              ? merged.whitelist
              : (whitelist ?? _state.whitelist),
          whitelistCount: merged.whitelist.isNotEmpty
              ? merged.whitelist.length
              : (whitelist ?? _state.whitelist).length,
          blockSensitive: merged.blockSensitive,
          blockedCount: merged.blockedCount,
          seq: merged.seq,
          pendingCount: merged.pendingCount,
          lastStatus: merged.lastStatus,
          lastCode: merged.lastCode,
          lastMessage: merged.lastMessage,
          updatedAt: merged.updatedAt,
        );
      }
    });
    if (!result.ok) {
      final messenger = ScaffoldMessenger.maybeOf(context);
      messenger?.showSnackBar(
        SnackBar(content: Text(result.failureText)),
      );
    } else if (mergedNoticeMissing(result)) {
      unawaited(_refresh());
    }
  }

  bool mergedNoticeMissing(NotificationMirrorLinkResult result) =>
      !result.ok || result.state.lastMessage.isEmpty;

  Future<void> _openListenerSettings() async {
    await DeviceControl.requestNotificationListenerSettings();
    if (mounted) unawaited(_refresh());
  }

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    return Scaffold(
      appBar: AppBar(title: const Text('通知镜像到电脑')),
      body: SafeArea(
        child: _loading
            ? const Center(child: CircularProgressIndicator(strokeWidth: 2))
            : ListView(
                padding: const EdgeInsets.all(AppSpacing.page),
                children: [
                  _statusCard(palette),
                  const SizedBox(height: AppSpacing.section),
                  _card(palette, [
                    SwitchListTile(
                      key: const Key('notification-mirror-switch'),
                      contentPadding: EdgeInsets.zero,
                      title: Text(
                        '开启通知镜像（默认关闭）',
                        style: AppText.cardTitle
                            .copyWith(color: palette.textPrimary),
                      ),
                      subtitle: Text(
                        _state.enabled
                            ? '开：把白名单应用的新通知镜像到电脑（未授权时不会读取）'
                            : '关（默认）：不读取也不发送手机通知',
                        style: AppText.secondary
                            .copyWith(color: palette.textSecondary),
                      ),
                      value: _state.enabled,
                      onChanged: _busy
                          ? null
                          : (value) => _applyConfig(enabled: value),
                    ),
                    const Divider(height: 1),
                    SwitchListTile(
                      key: const Key('notification-mirror-block-sensitive-switch'),
                      contentPadding: EdgeInsets.zero,
                      title: Text(
                        '屏蔽验证码与银行类通知（默认开启）',
                        style: AppText.cardTitle
                            .copyWith(color: palette.textPrimary),
                      ),
                      subtitle: Text(
                        _state.blockSensitive
                            ? '开（默认）：验证码/银行类通知不镜像（已屏蔽 ${_state.blockedCount} 条）'
                            : '关：验证码/银行类也会镜像，请自行评估隐私风险',
                        style: AppText.secondary
                            .copyWith(color: palette.textSecondary),
                      ),
                      value: _state.blockSensitive,
                      onChanged: _busy
                          ? null
                          : (value) => _applyConfig(blockSensitive: value),
                    ),
                  ]),
                  const SizedBox(height: AppSpacing.section),
                  Text(
                    '应用白名单',
                    style: AppText.cardTitle.copyWith(color: palette.textPrimary),
                  ),
                  const SizedBox(height: AppSpacing.dense),
                  Text(
                    _state.whitelist.isEmpty
                        ? '白名单为空：镜像全部应用（开启后生效）'
                        : '仅镜像选中的 ${_state.whitelist.length} 个应用',
                    key: const Key('notification-mirror-whitelist-summary'),
                    style: AppText.secondary
                        .copyWith(color: palette.textSecondary),
                  ),
                  const SizedBox(height: AppSpacing.dense),
                  _card(palette, [
                    if (_apps.isEmpty)
                      Padding(
                        padding: const EdgeInsets.symmetric(vertical: AppSpacing.dense),
                        child: Text(
                          '未读取到应用列表；白名单为空时镜像全部应用',
                          style: AppText.secondary
                              .copyWith(color: palette.textSecondary),
                        ),
                      )
                    else
                      ..._apps.map((app) => CheckboxListTile(
                            key: Key('notification-whitelist-${app.packageName}'),
                            contentPadding: EdgeInsets.zero,
                            dense: true,
                            title: Text(
                              app.label.isEmpty ? app.packageName : app.label,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: AppText.body
                                  .copyWith(color: palette.textPrimary),
                            ),
                            subtitle: Text(
                              app.packageName,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: AppText.micro
                                  .copyWith(color: palette.textSecondary),
                            ),
                            value: _state.whitelist
                                .any((item) => item.toLowerCase() ==
                                    app.packageName.toLowerCase()),
                            onChanged: _busy
                                ? null
                                : (checked) {
                                    final next = <String>[..._state.whitelist];
                                    final lower = app.packageName.toLowerCase();
                                    next.removeWhere(
                                        (item) => item.toLowerCase() == lower);
                                    if (checked == true) {
                                      next.add(app.packageName);
                                    }
                                    _applyConfig(whitelist: next);
                                  },
                          )),
                  ]),
                  const SizedBox(height: AppSpacing.section),
                  Text(
                    '最近状态',
                    style: AppText.cardTitle.copyWith(color: palette.textPrimary),
                  ),
                  const SizedBox(height: AppSpacing.dense),
                  _recentStateCard(palette),
                  const SizedBox(height: AppSpacing.page),
                ],
              ),
      ),
    );
  }

  Widget _statusCard(AppPalette palette) {
    final authorized = _state.authorized;
    final tone = authorized ? palette.success : palette.warning;
    return Container(
      padding: const EdgeInsets.all(AppSpacing.cardPad),
      decoration: BoxDecoration(
        color: tone.withValues(alpha: AppAlpha.weakFill),
        borderRadius: BorderRadius.circular(AppRadius.medium),
        border: Border.all(
          color: tone.withValues(alpha: AppAlpha.strokeWeak),
          width: AppStroke.thin,
        ),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(
                authorized ? Icons.verified_user_outlined : Icons.warning_amber_rounded,
                size: 22,
                color: tone,
              ),
              const SizedBox(width: AppSpacing.dense),
              Expanded(
                child: Text(
                  authorized ? '通知使用权：已授权' : '通知使用权：未授权',
                  key: const Key('notification-mirror-auth-status'),
                  style: AppText.cardTitle.copyWith(color: tone),
                ),
              ),
              SizedBox(
                height: 32,
                child: OutlinedButton(
                  key: const Key('notification-mirror-auth-button'),
                  onPressed: _openListenerSettings,
                  child: Text(authorized ? '去系统设置' : '去授权'),
                ),
              ),
            ],
          ),
          const SizedBox(height: AppSpacing.dense),
          Text(
            _state.noticeText,
            key: const Key('notification-mirror-notice'),
            style: AppText.secondary.copyWith(color: palette.textSecondary),
          ),
          const SizedBox(height: AppSpacing.dense),
          Wrap(
            spacing: AppSpacing.dense,
            runSpacing: AppSpacing.micro,
            children: [
              _pill(palette, '开关：${_state.enabled ? '开' : '关（默认）'}'),
              _pill(
                palette,
                '监听服务：${_state.listenerConnected ? '已连接' : '未连接'}',
              ),
              _pill(palette, '白名单：${_state.whitelistCount}'),
              _pill(palette, '敏感屏蔽：${_state.blockSensitive ? '开' : '关'}'),
            ],
          ),
        ],
      ),
    );
  }

  Widget _recentStateCard(AppPalette palette) {
    return _card(palette, [
      Padding(
        padding: const EdgeInsets.symmetric(vertical: AppSpacing.dense),
        child: Text(
          'enabled=${_state.enabled} · authorized=${_state.authorized} · '
          'listener_connected=${_state.listenerConnected} · '
          'whitelist_count=${_state.whitelistCount} · '
          'block_sensitive=${_state.blockSensitive} · '
          'blocked_count=${_state.blockedCount} · '
          'pending_count=${_state.pendingCount} · seq=${_state.seq}',
          key: const Key('notification-mirror-status'),
          style: AppText.micro.copyWith(color: palette.textSecondary),
        ),
      ),
    ]);
  }

  Widget _pill(AppPalette palette, String text) {
    return Container(
      padding: const EdgeInsets.symmetric(
        horizontal: AppSpacing.inner,
        vertical: AppSpacing.micro,
      ),
      decoration: BoxDecoration(
        color: palette.primary.withValues(alpha: 0.10),
        borderRadius: BorderRadius.circular(AppRadius.pill),
      ),
      child: Text(
        text,
        style: AppText.micro.copyWith(color: palette.primary),
      ),
    );
  }

  Widget _card(AppPalette palette, List<Widget> children) {
    return Material(
      color: palette.surface,
      elevation: 0,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(AppRadius.medium),
        side: BorderSide(color: palette.stroke, width: AppStroke.thin),
      ),
      child: Padding(
        padding: const EdgeInsets.all(AppSpacing.dense),
        child: Column(children: children),
      ),
    );
  }
}
