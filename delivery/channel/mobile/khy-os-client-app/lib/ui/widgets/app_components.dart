import 'package:flutter/material.dart';

import '../theme/app_colors.dart';
import '../theme/design_tokens.dart';

/// Opaque content card. Static content never uses blur or glow.
class AppCard extends StatelessWidget {
  const AppCard({
    super.key,
    required this.child,
    this.padding = const EdgeInsets.all(AppSpacing.cardPad),
    this.onTap,
    this.color,
    this.borderColor,
  });

  final Widget child;
  final EdgeInsetsGeometry padding;
  final VoidCallback? onTap;
  final Color? color;
  final Color? borderColor;

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    final borderRadius = BorderRadius.circular(AppRadius.medium);
    final content = Container(
      padding: padding,
      decoration: BoxDecoration(
        color: color ?? palette.surface,
        borderRadius: borderRadius,
        border: Border.all(
          color: borderColor ?? palette.stroke,
          width: AppStroke.thin,
        ),
      ),
      child: child,
    );
    if (onTap == null) return content;
    return Material(
      color: Colors.transparent,
      child: InkWell(onTap: onTap, borderRadius: borderRadius, child: content),
    );
  }
}

enum ActionCapsuleTone { neutral, primary, danger }

/// Shared row-end action with a 48dp hit area and honest disabled/busy states.
class ActionCapsule extends StatelessWidget {
  const ActionCapsule({
    super.key,
    required this.label,
    required this.onPressed,
    this.icon,
    this.tone = ActionCapsuleTone.neutral,
    this.filled = false,
    this.busy = false,
    this.semanticLabel,
  });

  final String label;
  final VoidCallback? onPressed;
  final IconData? icon;
  final ActionCapsuleTone tone;
  final bool filled;
  final bool busy;
  final String? semanticLabel;

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    final color = switch (tone) {
      ActionCapsuleTone.neutral => palette.textPrimary,
      ActionCapsuleTone.primary => palette.primary,
      ActionCapsuleTone.danger => palette.error,
    };
    final foreground = filled && tone == ActionCapsuleTone.primary
        ? AppColors.brandInk
        : color;
    final background = filled && tone == ActionCapsuleTone.primary
        ? palette.primary
        : color.withValues(alpha: AppAlpha.weakFill);
    final child = busy
        ? SizedBox(
            width: 16,
            height: 16,
            child: CircularProgressIndicator(strokeWidth: 2, color: foreground),
          )
        : Row(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              if (icon != null) ...<Widget>[
                Icon(icon, size: 16, color: foreground),
                const SizedBox(width: AppSpacing.micro),
              ],
              Flexible(
                child: Text(
                  label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: AppText.label.copyWith(color: foreground),
                ),
              ),
            ],
          );

    return Semantics(
      label: semanticLabel,
      button: true,
      enabled: onPressed != null && !busy,
      liveRegion: busy,
      child: ConstrainedBox(
        constraints: const BoxConstraints(minHeight: 48),
        child: TextButton(
          onPressed: busy ? null : onPressed,
          style: TextButton.styleFrom(
            foregroundColor: foreground,
            backgroundColor: background,
            disabledForegroundColor: palette.textFaint,
            disabledBackgroundColor: palette.surfaceHigh,
            padding: const EdgeInsets.symmetric(
              horizontal: AppSpacing.cardPadNarrow,
              vertical: AppSpacing.dense,
            ),
            minimumSize: const Size(0, 48),
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(AppRadius.pill),
              side: BorderSide(
                color: filled && tone == ActionCapsuleTone.primary
                    ? Colors.transparent
                    : color.withValues(alpha: 0.35),
                width: AppStroke.thin,
              ),
            ),
          ),
          child: child,
        ),
      ),
    );
  }
}

/// Settings row that keeps its switch mounted while busy.
class AppSwitchRow extends StatelessWidget {
  const AppSwitchRow({
    super.key,
    required this.title,
    required this.value,
    required this.onChanged,
    this.subtitle,
    this.icon,
    this.busy = false,
    this.enabled = true,
  });

  final String title;
  final bool value;
  final ValueChanged<bool>? onChanged;
  final String? subtitle;
  final IconData? icon;
  final bool busy;
  final bool enabled;

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    final interactive = enabled && !busy && onChanged != null;
    return Semantics(
      toggled: value,
      enabled: interactive,
      child: ListTile(
        contentPadding: const EdgeInsets.symmetric(
          horizontal: AppSpacing.cardPadNarrow,
          vertical: AppSpacing.micro,
        ),
        minTileHeight: 64,
        enabled: interactive,
        onTap: interactive ? () => onChanged!(!value) : null,
        leading: icon == null
            ? null
            : Container(
                width: 36,
                height: 36,
                decoration: BoxDecoration(
                  color: palette.primary.withValues(alpha: 0.10),
                  shape: BoxShape.circle,
                ),
                child: Icon(icon, size: 18, color: palette.primary),
              ),
        title: Text(
          title,
          style: AppText.cardTitle.copyWith(color: palette.textPrimary),
        ),
        subtitle: subtitle == null
            ? null
            : Text(
                subtitle!,
                style: AppText.secondary.copyWith(color: palette.textSecondary),
              ),
        trailing: Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Switch(value: value, onChanged: interactive ? onChanged : null),
            if (busy) ...<Widget>[
              const SizedBox(width: AppSpacing.dense),
              const SizedBox(
                width: 16,
                height: 16,
                child: CircularProgressIndicator(strokeWidth: 2),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

enum NoticeTone { info, success, warning, error }

/// Persistent inline status region. It must remain visible even when no task
/// snapshot exists yet.
class InlineNotice extends StatelessWidget {
  const InlineNotice({
    super.key,
    required this.message,
    this.tone = NoticeTone.info,
    this.icon,
    this.action,
  });

  final String message;
  final NoticeTone tone;
  final IconData? icon;
  final Widget? action;

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    final (color, defaultIcon) = switch (tone) {
      NoticeTone.info => (palette.cyan, Icons.info_outline),
      NoticeTone.success => (palette.success, Icons.check_circle_outline),
      NoticeTone.warning => (palette.warning, Icons.warning_amber_rounded),
      NoticeTone.error => (palette.error, Icons.error_outline),
    };
    return Semantics(
      liveRegion: true,
      child: Container(
        padding: const EdgeInsets.all(AppSpacing.cardPadNarrow),
        decoration: BoxDecoration(
          color: color.withValues(alpha: 0.08),
          borderRadius: BorderRadius.circular(AppRadius.small),
          border: Border.all(
            color: color.withValues(alpha: 0.35),
            width: AppStroke.thin,
          ),
        ),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Icon(icon ?? defaultIcon, size: 18, color: color),
            const SizedBox(width: AppSpacing.dense),
            Expanded(
              child: Text(
                message,
                style: AppText.secondary.copyWith(color: palette.textPrimary),
              ),
            ),
            if (action != null) ...<Widget>[
              const SizedBox(width: AppSpacing.dense),
              action!,
            ],
          ],
        ),
      ),
    );
  }
}
