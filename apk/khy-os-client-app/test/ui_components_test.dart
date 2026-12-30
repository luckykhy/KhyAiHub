import 'package:flutter/material.dart';
import 'package:flutter/semantics.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/ui/theme/app_colors.dart';
import 'package:khy_os_client/ui/theme/app_theme.dart';
import 'package:khy_os_client/ui/theme/design_tokens.dart';
import 'package:khy_os_client/ui/widgets/app_components.dart';
import 'package:khy_os_client/ui/widgets/aurora.dart';

double contrast(Color a, Color b) {
  final la = a.computeLuminance();
  final lb = b.computeLuminance();
  final lighter = la > lb ? la : lb;
  final darker = la > lb ? lb : la;
  return (lighter + 0.05) / (darker + 0.05);
}

void main() {
  test('amber primary controls use accessible dark ink in both themes', () {
    for (final palette in <AppPalette>[AppPalette.light, AppPalette.dark]) {
      expect(
        contrast(AppColors.brandInk, palette.primary),
        greaterThanOrEqualTo(4.5),
      );
      final theme = palette.brightness == Brightness.dark
          ? AppTheme.dark()
          : AppTheme.light();
      expect(theme.colorScheme.onPrimary, AppColors.brandInk);
      expect(
        theme.elevatedButtonTheme.style!.foregroundColor!.resolve(
          <WidgetState>{},
        ),
        AppColors.brandInk,
      );
      expect(
        theme.filledButtonTheme.style!.foregroundColor!.resolve(
          <WidgetState>{},
        ),
        AppColors.brandInk,
      );
      expect(
        theme.floatingActionButtonTheme.foregroundColor,
        AppColors.brandInk,
      );
    }
  });

  testWidgets('ActionCapsule exposes a 48dp semantic button', (tester) async {
    await tester.pumpWidget(
      MaterialApp(
        theme: AppTheme.dark(),
        home: Scaffold(
          body: ActionCapsule(
            label: '开始任务',
            icon: Icons.send,
            tone: ActionCapsuleTone.primary,
            filled: true,
            onPressed: () {},
          ),
        ),
      ),
    );
    final semantics = tester.getSemantics(find.byType(ActionCapsule));
    expect(semantics.hasFlag(SemanticsFlag.isButton), isTrue);
    expect(
      tester.getSize(find.byType(TextButton)).height,
      greaterThanOrEqualTo(48),
    );
  });

  testWidgets('AppSwitchRow keeps the switch mounted and disabled while busy', (
    tester,
  ) async {
    await tester.pumpWidget(
      MaterialApp(
        theme: AppTheme.dark(),
        home: Scaffold(
          body: AppSwitchRow(
            title: '任务进度胶囊',
            subtitle: '在悬浮窗显示任务状态',
            value: true,
            onChanged: (_) {},
            busy: true,
          ),
        ),
      ),
    );
    expect(find.byType(Switch), findsOneWidget);
    expect(tester.widget<Switch>(find.byType(Switch)).onChanged, isNull);
    expect(find.byType(CircularProgressIndicator), findsOneWidget);
  });

  testWidgets('InlineNotice is visible without a task snapshot', (
    tester,
  ) async {
    await tester.pumpWidget(
      MaterialApp(
        theme: AppTheme.dark(),
        home: const Scaffold(
          body: InlineNotice(
            message: '悬浮状态层未就绪，无法提交任务',
            tone: NoticeTone.error,
          ),
        ),
      ),
    );
    expect(find.text('悬浮状态层未就绪，无法提交任务'), findsOneWidget);
  });

  testWidgets('StatusPill supports error and running tones', (tester) async {
    await tester.pumpWidget(
      MaterialApp(
        theme: AppTheme.dark(),
        home: const Scaffold(
          body: Column(
            children: <Widget>[
              StatusPill(
                label: '执行中',
                tone: StatusPillTone.primary,
                icon: Icons.play_arrow,
              ),
              StatusPill(
                label: '出错',
                tone: StatusPillTone.error,
                icon: Icons.error_outline,
              ),
            ],
          ),
        ),
      ),
    );
    expect(find.text('执行中'), findsOneWidget);
    expect(find.text('出错'), findsOneWidget);
  });
}
