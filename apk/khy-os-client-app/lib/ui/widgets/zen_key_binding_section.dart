import 'package:flutter/material.dart';

import '../../core/config/app_config.dart';
import '../../ui/theme/app_colors.dart';
import '../../ui/theme/design_tokens.dart';

/// OpenCode Zen 账号额度绑定卡。
///
/// 只负责 Zen 专属状态与动作；通用 Base URL / API Key / 模型输入仍由设置页持有，
/// 保存也仍走设置页的 `AppConfig.save`。抽成独立组件是为了避免
/// `settings_screen_new.dart` 继续逼近 god-file 上限。
class ZenKeyBindingSection extends StatelessWidget {
  const ZenKeyBindingSection({
    super.key,
    required this.config,
    required this.onOpenConsole,
    required this.onTest,
    required this.onClear,
    this.saving = false,
    this.testResult,
  });

  final AppConfigData config;
  final Future<void> Function() onOpenConsole;
  final Future<void> Function() onTest;
  final Future<void> Function() onClear;
  final bool saving;
  final String? testResult;

  Future<void> _confirmClear(BuildContext context) async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('清除 OpenCode 账号 Key？'),
        content: const Text('清除后恢复匿名免费档；提供商和模型选择会保留。'),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(context).pop(false),
            child: const Text('取消'),
          ),
          TextButton(
            onPressed: () => Navigator.of(context).pop(true),
            child: const Text('清除'),
          ),
        ],
      ),
    );
    if (confirmed == true) await onClear();
  }

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    final bound = config.hasUserKey;
    final statusColor = bound ? palette.success : palette.warning;
    final statusText = bound ? '已绑定账号 Key' : '匿名免费档';
    final detail = bound
        ? '${config.maskedApiKey} · 请求走账号额度；Key 仅保存在本机，不云同步。'
        : '当前使用公网出口的共享匿名额度。绑定自己的账号 Key 可隔离额度，避免被其它设备用完。';

    return Container(
      margin: const EdgeInsets.only(bottom: AppSpacing.dense),
      padding: const EdgeInsets.all(AppSpacing.dense),
      decoration: BoxDecoration(
        color: statusColor.withValues(alpha: AppAlpha.weakFill),
        borderRadius: BorderRadius.circular(AppRadius.small),
        border: Border.all(
          color: statusColor.withValues(alpha: AppAlpha.strokeWeak),
          width: AppStroke.thin,
        ),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Icon(
                bound ? Icons.verified_user_outlined : Icons.info_outline,
                size: 16,
                color: statusColor,
              ),
              const SizedBox(width: AppSpacing.dense),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      statusText,
                      style: AppText.secondary.copyWith(
                        color: statusColor,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    const SizedBox(height: AppSpacing.micro),
                    Text(
                      detail,
                      style: AppText.secondary.copyWith(color: palette.textSecondary),
                    ),
                  ],
                ),
              ),
            ],
          ),
          const SizedBox(height: AppSpacing.dense),
          Text(
            '在下方 API Key 填入官网生成的 Key，然后点「保存配置」。',
            style: AppText.secondary.copyWith(color: palette.textSecondary),
          ),
          const SizedBox(height: AppSpacing.dense),
          Wrap(
            spacing: AppSpacing.dense,
            runSpacing: AppSpacing.micro,
            children: [
              TextButton.icon(
                onPressed: saving ? null : () => onOpenConsole(),
                icon: const Icon(Icons.open_in_new, size: 16),
                label: const Text('打开 Console'),
              ),
              TextButton.icon(
                onPressed: saving ? null : () => onTest(),
                icon: const Icon(Icons.wifi_tethering, size: 16),
                label: const Text('测试连接'),
              ),
              if (bound)
                TextButton.icon(
                  onPressed: saving ? null : () => _confirmClear(context),
                  icon: const Icon(Icons.link_off, size: 16),
                  label: const Text('清除 Key'),
                ),
            ],
          ),
          if (testResult != null && testResult!.isNotEmpty) ...[
            const SizedBox(height: AppSpacing.micro),
            Text(
              testResult!,
              style: AppText.secondary.copyWith(color: palette.textSecondary),
            ),
          ],
        ],
      ),
    );
  }
}
