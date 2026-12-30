import 'package:flutter/material.dart';
import '../../core/services/battery_guard.dart';
import '../../core/services/device_control.dart';
import '../../core/services/sensitive_data.dart';
import '../theme/app_colors.dart';
import '../theme/design_tokens.dart';
import 'battery_guide_screen.dart';

/// 权限中心：khy-os 全部授权位的统一清点页（2026-11-15 用户拍板收敛）。
///
/// 之前权限散在 5 处：首启闸门、设置页三个区、设备页「权限状态」区、控制台
/// 横幅、悬浮窗「点此恢复」。同一件事最多 5 个入口、互不知道对方——排障时
/// 先得猜权限藏在哪个页。本页把授权位一行一项收拢：状态灯 + 一句话「缺了会
/// 怎样」+ 去授权直达，从系统设置页回来（resumed）自动复测。
///
/// 边界（收敛裁定的分工）：
///   - 本页管「状态 + 授权跳转」；无障碍/截屏/悬浮窗的**开关**是操作，
///     留在设置页原位，不搬。
///   - 首启闸门（_GateChecklistScreen）是闸门不是管理页，保留不动。
///   - 提权代理不是授权位（它经 adb 自举、重启后消失属正常），只作为
///     只读参考行挂在本页末尾，让「能力为什么被灰」在本页能答上。
class PermissionCenterScreen extends StatefulWidget {
  const PermissionCenterScreen({super.key});

  @override
  State<PermissionCenterScreen> createState() => _PermissionCenterScreenState();
}

class _PermissionCenterScreenState extends State<PermissionCenterScreen>
    with WidgetsBindingObserver {
  BridgeStatus? _bridge;
  PermissionStatus? _perms;
  bool _captureReady = false;
  ElevationStatus? _elevation;
  /// 电池/后台运行状态：省电策略冻结是"无障碍掉线"最常见的病因，
  /// 所以它作为授权位之一列在这里（而不是藏在别处）。
  BatteryStatusInfo? _battery;
  /// F-12：独立敏感数据卡片的状态。默认全部关闭，原生通道不可用时回落为
  /// 未知权限 + 关闭，不影响其余授权位的展示。
  Map<String, SensitiveDataKindState> _sensitive =
      SensitiveDataPolicy.defaultStates();
  bool _loading = true;
  /// 正在跑授权动作的行：按钮换成小圈，防止双击连发两次系统页跳转。
  final Set<String> _pending = {};

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _recheck();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    // 授权发生在 App 之外（系统设置页 / 系统弹窗），回来必须复测——
    // 与首启闸门、设置页同一条纪律。
    if (state == AppLifecycleState.resumed) _recheck();
  }

  Future<void> _recheck() async {
    // 五路并行：都是 MethodChannel 快照读，互不依赖，串行只会拉长白屏。
    final results = await Future.wait([
      DeviceControl.bridgeStatus(),
      DeviceControl.checkPermissions(),
      DeviceControl.isScreenCaptureReady(),
      DeviceControl.getElevationStatus(),
      BatteryGuard.status(),
      _loadSensitiveStates(),
    ]);
    if (!mounted) return;
    setState(() {
      _bridge = results[0] as BridgeStatus;
      _perms = results[1] as PermissionStatus;
      _captureReady = results[2] as bool;
      _elevation = results[3] as ElevationStatus;
      _battery = results[4] as BatteryStatusInfo;
      final sensitiveRaw = results[5];
      _sensitive = sensitiveRaw is Map<String, SensitiveDataKindState>
          ? sensitiveRaw
          : SensitiveDataPolicy.defaultStates();
      _loading = false;
    });
  }

  Future<Map<String, SensitiveDataKindState>> _loadSensitiveStates() async {
    try {
      return await SensitiveDataRuntime.instance.loadStates();
    } catch (_) {
      return SensitiveDataPolicy.defaultStates();
    }
  }

  Future<void> _grant(String key, Future<void> Function() action) async {
    if (_pending.contains(key)) return;
    setState(() => _pending.add(key));
    try {
      await action();
    } finally {
      if (mounted) {
        setState(() => _pending.remove(key));
      }
      // 授权动作可能去了系统页（resumed 会复测），也可能原地弹系统框
      // （MediaProjection）：两种路径都主动复测一遍，不等 resumed。
      await _recheck();
    }
  }

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    return Scaffold(
      appBar: AppBar(title: const Text('权限中心')),
      body: SafeArea(
        child: _loading
            ? const Center(child: CircularProgressIndicator(strokeWidth: 2))
            : ListView(
                padding: const EdgeInsets.all(AppSpacing.page),
                children: [
                  _summaryCard(palette),
                  const SizedBox(height: AppSpacing.section),
                  _card(palette, [
                    _row(palette, _PermItem(
                      keyId: 'allFiles',
                      icon: Icons.folder_off_outlined,
                      title: '所有文件访问',
                      why: '桥的令牌落盘与文件信箱前提。缺了它 PC 侧拿不到令牌，'
                          '手机连不上',
                      granted: _bridge?.allFiles ?? false,
                      actionLabel: '去授权',
                      action: DeviceControl.requestAllFilesAccess,
                    )),
                    const Divider(height: 1),
                    _row(palette, _PermItem(
                      keyId: 'a11y',
                      icon: Icons.accessibility_new,
                      title: '无障碍服务',
                      // 已勾选但没连上时，说清是「连接」问题而不是「授权」问题，
                      // 否则用户去系统设置看到开关是开的，只会更迷惑。
                      why: (_perms?.accessibilityDisconnected ?? false)
                          ? '已启用，但服务未连接（后台可能被冻结）；重开一次即可恢复'
                          : 'UI 自动化、点按、输入文字、无障碍截屏都靠它',
                      granted: _perms?.a11yGranted ??
                          (_bridge?.uiReady ?? false),
                      actionLabel: '去开启',
                      action: DeviceControl.requestAccessibility,
                    )),
                    const Divider(height: 1),
                    _row(palette, _PermItem(
                      keyId: 'overlay',
                      icon: Icons.picture_in_picture_alt_outlined,
                      title: '悬浮窗权限',
                      why: '工作悬浮框与任务进度胶囊要画在别的应用上层',
                      granted: _perms?.overlay ?? false,
                      actionLabel: '去授权',
                      action: DeviceControl.requestOverlay,
                    )),
                    const Divider(height: 1),
                    _row(palette, _PermItem(
                      keyId: 'notifications',
                      icon: Icons.notifications_outlined,
                      title: '通知权限',
                      why: '桥事件与「重装后自动恢复无障碍」的回执走通知',
                      granted: _perms?.notifications ?? false,
                      actionLabel: '去授权',
                      action: DeviceControl.requestNotifications,
                    )),
                    const Divider(height: 1),
                    // F-06 通知镜像独立授权位：系统「通知使用权」只能手动开启，
                    // 默认关闭/屏蔽验证码银行类；未授权时镜像页显式说明「未授权」。
                    _row(palette, _PermItem(
                      keyId: 'notificationListener',
                      icon: Icons.notification_add_outlined,
                      title: '通知使用权',
                      why: (_perms?.notificationListener ?? false)
                          ? '把手机通知镜像到电脑（镜像默认关闭，验证码/银行类默认屏蔽）'
                          : '未授权：把手机通知镜像到电脑（需在系统「通知使用权」手动开启；'
                              '镜像默认关闭，验证码/银行类默认屏蔽）',
                      granted: _perms?.notificationListener ?? false,
                      readyLabel: '已授权',
                      actionLabel: '去授权',
                      action: DeviceControl.requestNotificationListenerSettings,
                    )),
                    const Divider(height: 1),
                    _row(palette, _PermItem(
                      keyId: 'capture',
                      icon: Icons.screenshot_monitor_outlined,
                      title: '屏幕捕获',
                      why: '静默截屏与分析当前画面（MediaProjection，运行态）',
                      granted: _captureReady,
                      readyLabel: '运行中',
                      actionLabel: _captureReady ? '停止' : '启动',
                      action: () async {
                        if (_captureReady) {
                          await DeviceControl.stopScreenCapture();
                        } else {
                          await DeviceControl.startScreenCapture();
                        }
                      },
                    )),
                    const Divider(height: 1),
                    _row(palette, _PermItem(
                      keyId: 'battery',
                      icon: Icons.battery_saver_outlined,
                      title: '电池与后台运行',
                      why: '省电策略冻结后台时，无障碍会掉线、助手与 PC 断连'
                          '${_battery?.isIgnoringBatteryOptimizations ?? false ? '（当前：已放行）' : '（当前：未放行）'}',
                      granted: _battery?.isIgnoringBatteryOptimizations ?? false,
                      // 入口常驻：这一行指向的是一整页"一步步清单"，不是一次
                      // 授权动作。全绿时只留一个勾，用户就再也进不去那一页——
                      // 而"允许受限设置"这类步骤、以及手动打"已完成"，都住在那里。
                      keepAction: true,
                      readyLabel: '已放行',
                      actionLabel: '去设置',
                      action: () async {
                        await Navigator.of(context).push(MaterialPageRoute(
                            builder: (_) => const BatteryGuideScreen()));
                      },
                    )),
                  ]),
                  const SizedBox(height: AppSpacing.section),
                  _sensitiveCard(palette),
                  const SizedBox(height: AppSpacing.section),
                  _card(palette, [
                    _elevationRow(palette),
                  ]),
                  const SizedBox(height: AppSpacing.page),
                ],
              ),
      ),
    );
  }

  /// 汇总卡：N/M 已就绪 + 缺项点名。全绿时也要说「全部就绪」，
  /// 不留一张看不出是查完还是没查的卡。
  Widget _summaryCard(AppPalette palette) {
    final readyCount = _readyCount;
    // 6 个授权位：所有文件访问 / 无障碍 / 悬浮窗 / 通知 / 通知使用权 / 屏幕捕获。
    // 电池白名单不是权限位（它是省电策略），单独一行说明，不进分母——
    // 否则设置页与本页会对同一台机器报出两个「全部就绪」。
    const total = 6;
    final allReady = readyCount == total;
    final missing = <String>[
      if (!(_bridge?.allFiles ?? false)) '所有文件访问',
      if (!(_perms?.a11yGranted ?? false)) '无障碍',
      if (!(_perms?.overlay ?? false)) '悬浮窗',
      if (!(_perms?.notifications ?? false)) '通知',
      if (!(_perms?.notificationListener ?? false)) '通知使用权',
      if (!_captureReady) '屏幕捕获',
      if (!(_battery?.isIgnoringBatteryOptimizations ?? false)) '电池白名单',
    ];
    final tone = allReady ? palette.success : palette.warning;
    return Container(
      padding: const EdgeInsets.all(AppSpacing.cardPad),
      decoration: BoxDecoration(
        color: tone.withValues(alpha: AppAlpha.weakFill),
        borderRadius: BorderRadius.circular(AppRadius.medium),
        border: Border.all(color: tone.withValues(alpha: AppAlpha.strokeWeak), width: AppStroke.thin),
      ),
      child: Row(
        children: [
          Icon(
            allReady ? Icons.verified_user_outlined : Icons.warning_amber_rounded,
            size: 22,
            color: tone,
          ),
          const SizedBox(width: AppSpacing.dense),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text('$readyCount/$total 已就绪',
                    style: AppText.cardTitle.copyWith(color: tone)),
                const SizedBox(height: AppSpacing.micro),
                Text(
                  allReady
                      ? ((_perms?.accessibilityDisconnected ?? false)
                            ? '无障碍已启用但未连接'
                            : '全部授权位就绪')
                      : '缺少：${missing.join('、')}',
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: AppText.secondary.copyWith(color: palette.textSecondary),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  int get _readyCount {
    var n = 0;
    if (_bridge?.allFiles ?? false) n++;
    if (_perms?.a11yGranted ?? false) n++;
    if (_perms?.overlay ?? false) n++;
    if (_perms?.notifications ?? false) n++;
    if (_perms?.notificationListener ?? false) n++;
    if (_captureReady) n++;
    // 电池白名单不计入 6 个授权位（见 _summaryCard 的说明）。
    return n;
  }

  Widget _card(AppPalette palette, List<Widget> children) {
    // Material 而不是 Container：理由与设置页 _card 同源——decoration 会把
    // 行的墨水反馈挡在最近的 Material 祖先之外，点下去没有任何视觉确认。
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

  Widget _row(AppPalette palette, _PermItem item) {
    final pending = _pending.contains(item.keyId);
    final tone = item.granted ? palette.success : palette.warning;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: AppSpacing.dense),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.center,
        children: [
          Container(
            width: 36,
            height: 36,
            decoration: BoxDecoration(
              color: tone.withValues(alpha: AppAlpha.badgeFill),
              shape: BoxShape.circle,
            ),
            child: Icon(item.icon, size: 19, color: tone),
          ),
          const SizedBox(width: AppSpacing.inner),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(item.title,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: AppText.cardTitle.copyWith(color: palette.textPrimary)),
                const SizedBox(height: AppSpacing.micro),
                Text(item.why,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: AppText.secondary.copyWith(color: palette.textSecondary)),
              ],
            ),
          ),
          const SizedBox(width: AppSpacing.dense),
          if (pending)
            const SizedBox(
              width: 18,
              height: 18,
              child: CircularProgressIndicator(strokeWidth: 2),
            )
          else if (item.granted && !item.keepAction)
            Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(Icons.check_circle, size: 18, color: palette.success),
                const SizedBox(width: 4),
                Text(item.readyLabel,
                    style: AppText.label.copyWith(color: palette.success)),
              ],
            )
          else
            _capsule(palette, item.actionLabel, item.action, item.keyId),
        ],
      ),
    );
  }

  Widget _capsule(AppPalette palette, String label,
      Future<void> Function() onTap, String keyId) {
    // 高 32 对齐设置页行尾统一胶囊（settings_screen_new._actionCapsule）。
    return SizedBox(
      height: 32,
      key: Key('perm-$keyId-action'),
      child: Material(
        color: palette.primary.withValues(alpha: 0.14),
        shape: StadiumBorder(
            side: BorderSide(
                color: palette.primary.withValues(alpha: AppAlpha.strokeWeak),
                width: 1)),
        child: InkWell(
          borderRadius: BorderRadius.circular(AppRadius.pill),
          onTap: () => _grant(keyId, onTap),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: AppSpacing.inner),
            child: Center(
              child: Text(label,
                  style: AppText.secondary.copyWith(
                      color: palette.primary, fontWeight: FontWeight.w600)),
            ),
          ),
        ),
      ),
    );
  }

  /// F-12 敏感数据独立卡片：每类一个默认关闭的开关 + 权限状态/授权入口 +
  /// 一键清除本机缓存。它不占上方 6 个授权位的分母，避免与既有口径打架。
  Widget _sensitiveCard(AppPalette palette) {
    final rows = <Widget>[];
    for (var i = 0; i < SensitiveDataKinds.all.length; i++) {
      if (i > 0) rows.add(const Divider(height: 1));
      rows.add(_sensitiveKindRow(palette, SensitiveDataKinds.all[i]));
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Padding(
          padding: const EdgeInsets.only(
            left: AppSpacing.dense,
            bottom: AppSpacing.dense,
          ),
          child: Text(
            '敏感数据（短信/联系人/通话/日历）',
            style: AppText.cardTitle.copyWith(color: palette.textPrimary),
          ),
        ),
        _card(palette, [
          Padding(
            padding: const EdgeInsets.symmetric(vertical: AppSpacing.dense),
            child: Row(
              children: [
                Container(
                  width: 36,
                  height: 36,
                  decoration: BoxDecoration(
                    color: palette.primary.withValues(alpha: AppAlpha.badgeFill),
                    shape: BoxShape.circle,
                  ),
                  child: Icon(Icons.shield_outlined, size: 19, color: palette.primary),
                ),
                const SizedBox(width: AppSpacing.inner),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text('本机处理、不上传云端',
                          style: AppText.cardTitle.copyWith(color: palette.textPrimary)),
                      const SizedBox(height: AppSpacing.micro),
                      Text(
                        '默认全部关闭；打开并授予系统权限后才会在本机读取对应数据，'
                        '不经过任何云端接口；清除只清理 App 本机缓存/镜像，不会删除系统数据',
                        maxLines: 3,
                        overflow: TextOverflow.ellipsis,
                        style: AppText.secondary.copyWith(color: palette.textSecondary),
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
          ...rows,
          const Divider(height: 1),
          Padding(
            padding: const EdgeInsets.symmetric(vertical: AppSpacing.dense),
            child: Row(
              children: [
                Container(
                  width: 36,
                  height: 36,
                  decoration: BoxDecoration(
                    color: palette.textFaint.withValues(alpha: AppAlpha.badgeFill),
                    shape: BoxShape.circle,
                  ),
                  child: Icon(Icons.delete_sweep_outlined,
                      size: 19, color: palette.textFaint),
                ),
                const SizedBox(width: AppSpacing.inner),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text('本机缓存清理',
                          style: AppText.cardTitle.copyWith(color: palette.textPrimary)),
                      const SizedBox(height: AppSpacing.micro),
                      Text(
                        '只清理 App 本地缓存/镜像，不删除系统短信/联系人/通话/日历',
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: AppText.secondary.copyWith(color: palette.textSecondary),
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: AppSpacing.dense),
                _capsule(
                  palette,
                  '清除本机缓存',
                  _clearSensitiveCache,
                  'sensitive-clear',
                ),
              ],
            ),
          ),
        ]),
      ],
    );
  }

  Widget _sensitiveKindRow(AppPalette palette, String kind) {
    final state = _sensitive[kind] ?? SensitiveDataKindState.defaults(kind);
    final label = SensitiveDataPolicy.labelFor(kind);
    final tone = state.permissionGranted ? palette.success : palette.warning;
    final pending = _pending.contains('sensitive-request-$kind');
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: AppSpacing.dense),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.center,
        children: [
          Container(
            width: 36,
            height: 36,
            decoration: BoxDecoration(
              color: tone.withValues(alpha: AppAlpha.badgeFill),
              shape: BoxShape.circle,
            ),
            child: Icon(_sensitiveIcon(kind), size: 19, color: tone),
          ),
          const SizedBox(width: AppSpacing.inner),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(label,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: AppText.cardTitle.copyWith(color: palette.textPrimary)),
                const SizedBox(height: AppSpacing.micro),
                Text(
                  state.permissionGranted
                      ? '权限：${state.permissionLabel}（本机处理、不上传云端）'
                      : '权限：${state.permissionLabel}（需系统授权；本机处理、不上传云端）',
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: AppText.secondary.copyWith(color: palette.textSecondary),
                ),
              ],
            ),
          ),
          const SizedBox(width: AppSpacing.dense),
          if (pending)
            const SizedBox(
              width: 18,
              height: 18,
              child: CircularProgressIndicator(strokeWidth: 2),
            )
          else if (!state.permissionGranted)
            _capsule(
              palette,
              '授权',
              () => _requestSensitive(kind),
              'sensitive-request-$kind',
            ),
          Switch(
            key: Key('sensitive-toggle-$kind'),
            value: state.enabled,
            onChanged: (value) => _toggleSensitive(kind, value),
          ),
        ],
      ),
    );
  }

  IconData _sensitiveIcon(String kind) {
    switch (kind) {
      case SensitiveDataKinds.sms:
        return Icons.sms_outlined;
      case SensitiveDataKinds.contacts:
        return Icons.contacts_outlined;
      case SensitiveDataKinds.calls:
        return Icons.phone_in_talk_outlined;
      case SensitiveDataKinds.calendar:
        return Icons.calendar_month_outlined;
      default:
        return Icons.lock_outline;
    }
  }

  Future<void> _toggleSensitive(String kind, bool value) async {
    final ok = await SensitiveDataRuntime.instance.setKindEnabled(kind, value);
    if (!mounted) return;
    if (!ok) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            '切换${SensitiveDataPolicy.labelFor(kind)}敏感数据失败：不支持的数据类型；请更新 App 后重试',
          ),
        ),
      );
      return;
    }
    final state = _sensitive[kind];
    if (value && state != null && !state.permissionGranted) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            '已开启${SensitiveDataPolicy.labelFor(kind)}（仅本机处理）：系统权限尚未授予，'
            '请点击「授权」或到系统设置开启后重试',
          ),
        ),
      );
    }
    await _recheck();
  }

  Future<void> _requestSensitive(String kind) async {
    final reply = await SensitiveDataRuntime.instance.requestPermission(kind);
    if (!mounted) return;
    final message = reply['message']?.toString() ?? '';
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text(
          message.isEmpty
              ? '请求${SensitiveDataPolicy.labelFor(kind)}权限结束：未收到原生结果；'
                  '请到系统设置核对权限后重试'
              : message,
        ),
      ),
    );
  }

  Future<void> _clearSensitiveCache() async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('清除本机缓存'),
        content: const Text(
          '仅清除 App 本地敏感数据缓存/镜像（短信/联系人/通话/日历），'
          '不会删除系统短信、联系人、通话记录或日历。是否继续？',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(false),
            child: const Text('取消'),
          ),
          TextButton(
            key: const Key('sensitive-clear-confirm'),
            onPressed: () => Navigator.of(ctx).pop(true),
            child: const Text('清除'),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    final summary =
        await SensitiveDataRuntime.instance.clearAllCache(confirm: true);
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(summary.message)),
    );
  }

  /// 提权代理：只读参考行。它不是授权位——没有「去授权」可点，恢复走
  /// adb 自举（设置页的提权引导），重启后消失属正常，这里只负责把
  /// 「exec 为什么走 App 自身 uid」答上。
  Widget _elevationRow(AppPalette palette) {
    final st = _elevation;
    final ready = st?.canAttempt ?? false;
    final tone = ready ? palette.success : palette.textFaint;
    return Row(
      children: [
        Container(
          width: 36,
          height: 36,
          decoration: BoxDecoration(
            color: tone.withValues(alpha: AppAlpha.badgeFill),
            shape: BoxShape.circle,
          ),
          child: Icon(Icons.terminal_outlined, size: 19, color: tone),
        ),
        const SizedBox(width: AppSpacing.inner),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text('提权代理（参考）',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: AppText.cardTitle.copyWith(color: palette.textPrimary)),
              const SizedBox(height: AppSpacing.micro),
              Text(
                st == null ? '未知' : st.toString(),
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                style: AppText.secondary.copyWith(color: palette.textSecondary),
              ),
            ],
          ),
        ),
        Text('不算授权位',
            style: AppText.micro.copyWith(color: palette.textFaint)),
      ],
    );
  }
}

/// 一行授权位的数据。granted 的 trailing 显示 readyLabel（默认「已就绪」），
/// 缺时显示 actionLabel 胶囊。
class _PermItem {
  const _PermItem({
    required this.keyId,
    required this.icon,
    required this.title,
    required this.why,
    required this.granted,
    required this.actionLabel,
    required this.action,
    this.readyLabel = '已就绪',
    this.keepAction = false,
  });

  final String keyId;
  final IconData icon;
  final String title;
  final String why;
  final bool granted;
  final String readyLabel;
  final String actionLabel;
  final Future<void> Function() action;

  /// 即使状态已就绪也保留行动胶囊（该行指向的是一整页清单，不是一次授权）。
  final bool keepAction;
}
