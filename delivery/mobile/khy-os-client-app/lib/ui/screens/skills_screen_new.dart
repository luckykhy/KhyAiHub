import 'package:flutter/material.dart';
import '../../core/tools/skills.dart';
import '../../core/tools/builtin_tools.dart';
import '../../core/tools/tool_engine.dart';
import '../../ui/theme/app_colors.dart';
import '../../ui/theme/design_tokens.dart';
import '../../ui/widgets/aurora.dart';

/// Skills grid view
class SkillsScreenNew extends StatefulWidget {
  const SkillsScreenNew({super.key});

  @override
  State<SkillsScreenNew> createState() => _SkillsScreenNewState();
}

class _SkillsScreenNewState extends State<SkillsScreenNew> {
  late final ToolEngine _engine;

  @override
  void initState() {
    super.initState();
    _engine = ToolEngine();
    _engine.registerAll(createBuiltinTools());
  }

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    return Scaffold(
      body: SafeArea(
        child: CustomScrollView(
          slivers: [
            // Header
            SliverToBoxAdapter(
              child: Container(
                padding: const EdgeInsets.symmetric(
                  horizontal: AppSpacing.page,
                  vertical: AppSpacing.cardGap,
                ),
                decoration: BoxDecoration(
                  color: palette.surface,
                  boxShadow: [
                    BoxShadow(
                        color: Colors.black.withValues(alpha: 0.04),
                        blurRadius: 4,
                        offset: const Offset(0, 2)),
                  ],
                ),
                child: Row(
                  children: [
                    const GradientTile(icon: Icons.bolt, size: 36),
                    const SizedBox(width: AppSpacing.inner),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            '技能',
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: AppText.title.copyWith(
                              color: palette.textPrimary,
                            ),
                          ),
                          Text(
                            '${builtinSkills.length} 个可用技能',
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: AppText.secondary.copyWith(
                              color: palette.textSecondary,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
            ),
            // Grid of skills
            SliverPadding(
              padding: const EdgeInsets.fromLTRB(
                AppSpacing.page,
                AppSpacing.cardGap,
                AppSpacing.page,
                AppSpacing.section,
              ),
              sliver: SliverGrid(
                gridDelegate:
                    const SliverGridDelegateWithFixedCrossAxisCount(
                  crossAxisCount: 2,
                  crossAxisSpacing: AppSpacing.cardGap,
                  mainAxisSpacing: AppSpacing.cardGap,
                  // Fixed cell height: childAspectRatio 1.2 left a dead zone
                  // under every card.
                  mainAxisExtent: 148,
                ),
                delegate: SliverChildBuilderDelegate(
                  (_, i) {
                    final skill = builtinSkills[i];
                    return _SkillCard(
                      skill: skill,
                      icon: _iconForSkill(skill),
                      color: _colorForSkill(skill),
                      onExecute: _executeSkill,
                    );
                  },
                  childCount: builtinSkills.length,
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }

  void _executeSkill(Skill skill) {
    SkillExecutor.execute(skill).then((result) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            result.success ? result.message : '失败：${result.message}',
            style: AppText.secondary,
          ),
          backgroundColor: result.success ? AppColors.success : AppColors.error,
          behavior: SnackBarBehavior.floating,
          margin: const EdgeInsets.all(AppSpacing.page),
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(AppRadius.medium),
          ),
          duration: const Duration(seconds: 2),
        ),
      );
    });
  }

  IconData _iconForSkill(Skill s) {
    if (s.name.contains('wechat') || s.name.contains('weixin')) {
      return Icons.chat;
    }
    if (s.name.contains('browser') || s.name.contains('baidu')) {
      return Icons.language;
    }
    if (s.name.contains('douyin') || s.name.contains('bilibili')) {
      return Icons.videocam;
    }
    if (s.name.contains('taobao') || s.name.contains('jd') || s.name.contains('pinduoduo')) {
      return Icons.shopping_cart;
    }
    if (s.name.contains('meituan')) {
      return Icons.restaurant;
    }
    if (s.name.contains('camera')) {
      return Icons.photo_camera;
    }
    if (s.name.contains('gallery') || s.name.contains('photos')) {
      return Icons.photo_library;
    }
    if (s.name.contains('phone') || s.name.contains('dialer')) {
      return Icons.phone;
    }
    if (s.name.contains('music')) {
      return Icons.music_note;
    }
    if (s.name.contains('maps') || s.name.contains('amap')) {
      return Icons.map;
    }
    if (s.name.contains('weather')) {
      return Icons.wb_sunny;
    }
    if (s.name.contains('settings')) {
      return Icons.settings;
    }
    if (s.name.contains('calculate') || s.name.contains('math')) {
      return Icons.calculate;
    }
    if (s.name.contains('screenshot')) {
      return Icons.screenshot;
    }
    if (s.name.contains('copy')) {
      return Icons.content_copy;
    }
    if (s.name.contains('home') || s.name.contains('back')) {
      return Icons.navigation;
    }
    if (s.name.contains('qq')) {
      return Icons.qr_code;
    }
    if (s.name.contains('dingtalk') || s.name.contains('feishu')) {
      return Icons.work;
    }
    if (s.name.contains('telegram') || s.name.contains('whatsapp')) {
      return Icons.message;
    }
    if (s.name.contains('weibo') || s.name.contains('xiaohongshu') || s.name.contains('zhihu')) {
      return Icons.public;
    }
    return Icons.star;
  }

  Color _colorForSkill(Skill s) {
    switch (s.name) {
      case 'open-wechat':
        return const Color(0xFF07C160);
      case 'open-browser':
      case 'open-baidu':
        return AppColors.primary;
      case 'open-douyin':
        return const Color(0xFFFE2C56);
      case 'open-bilibili':
        return const Color(0xFFFB7299);
      case 'open-taobao':
        case 'open-jd':
        case 'open-pinduoduo':
        case 'open-meituan':
        return AppColors.warning;
      case 'open-camera':
        return const Color(0xFF4FC3F7);
      case 'open-maps':
        return const Color(0xFF4285F4);
      case 'open-settings':
        return Colors.grey;
      default:
        return AppColors.accent;
    }
  }
}

/// One tappable skill cell: press squash, skill-coloured border while
/// pressed. Holds its own state because the pressed border needs to react
/// to the same gesture that PressableScale would otherwise swallow.
class _SkillCard extends StatefulWidget {
  const _SkillCard({
    required this.skill,
    required this.icon,
    required this.color,
    required this.onExecute,
  });

  final Skill skill;
  final IconData icon;
  final Color color;
  final void Function(Skill) onExecute;

  @override
  State<_SkillCard> createState() => _SkillCardState();
}

class _SkillCardState extends State<_SkillCard> {
  bool _down = false;

  void _setDown(bool value) {
    if (_down != value) setState(() => _down = value);
  }

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    // Reduced motion keeps the border tint but drops the squash and the
    // 200ms transitions, same contract as PressableScale.
    final reduced = MediaQuery.maybeOf(context)?.disableAnimations ?? false;
    return GestureDetector(
      onTap: () => widget.onExecute(widget.skill),
      onTapDown: (_) => _setDown(true),
      onTapUp: (_) => _setDown(false),
      onTapCancel: () => _setDown(false),
      child: AnimatedScale(
        scale: _down && !reduced ? 0.97 : 1,
        duration: reduced ? Duration.zero : AppDuration.press,
        curve: AppCurves.press,
        child: AnimatedContainer(
          duration: reduced ? Duration.zero : AppDuration.micro,
          curve: AppCurves.standard,
          padding: const EdgeInsets.all(AppSpacing.cardPadNarrow),
          decoration: BoxDecoration(
            color: palette.surface,
            borderRadius: BorderRadius.circular(AppRadius.medium),
            border: Border.all(
              color: _down
                  ? widget.color.withValues(alpha: 0.45)
                  : palette.stroke,
              width: AppStroke.thin,
            ),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Container(
                width: 44,
                height: 44,
                decoration: BoxDecoration(
                  color: widget.color.withValues(alpha: 0.14),
                  borderRadius: BorderRadius.circular(AppRadius.small),
                  border: Border.all(
                    color: widget.color.withValues(alpha: 0.18),
                    width: AppStroke.thin,
                  ),
                ),
                child: Icon(widget.icon, size: 20, color: widget.color),
              ),
              const SizedBox(height: AppSpacing.dense),
              Text(
                widget.skill.label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: AppText.cardTitle.copyWith(color: palette.textPrimary),
              ),
              // Expanded instead of a bare Spacer: the fixed 148dp cell must
              // hold a two-line description, and this fades the text instead
              // of overflowing when the system font scale grows.
              Expanded(
                child: Text(
                  widget.skill.description,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: AppText.secondary.copyWith(
                    color: palette.textSecondary,
                  ),
                ),
              ),
              Text(
                '执行 →',
                style: AppText.label.copyWith(color: palette.primary),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
