import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/floating/floating_status_controller.dart';
import 'package:khy_os_client/core/floating/task_state.dart';
import 'package:khy_os_client/ui/screens/task_status_screen.dart';
import 'package:khy_os_client/ui/theme/app_theme.dart';
import 'package:khy_os_client/ui/widgets/app_components.dart';
import 'package:khy_os_client/ui/widgets/aurora.dart';

class FakeFeed implements TaskStateFeed {
  final controller = StreamController<TaskSnapshot>.broadcast();

  @override
  Stream<TaskSnapshot> get stream => controller.stream;

  void emit(TaskSnapshot s) => controller.add(s);
  void emitError(Object error) => controller.addError(error);
}

/// 1x1 PNG：Image.file 要的是真可解的图，不是占位字节。
const _tinyPngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

Future<void> pumpScreen(
  WidgetTester tester,
  FakeFeed feed, {
  Future<String> Function(String)? onSubmit,
  Future<bool> Function()? onStop,
  Future<bool> Function(String, bool)? onApproval,
  Future<bool> Function()? onReturn,
  Future<void> Function()? onNewTask,
  Brightness brightness = Brightness.dark,
  bool disableAnimations = false,
  double width = 800,
}) async {
  tester.view.devicePixelRatio = 1;
  tester.view.physicalSize = Size(width, 900);
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  await tester.pumpWidget(
    MaterialApp(
      theme: brightness == Brightness.dark ? AppTheme.dark() : AppTheme.light(),
      builder: (context, child) => MediaQuery(
        data: MediaQuery.of(context)
            .copyWith(disableAnimations: disableAnimations),
        child: child!,
      ),
      home: TaskStatusScreen(
        feed: feed,
        onSubmit: onSubmit,
        onStop: onStop,
        onApproval: onApproval,
        onReturn: onReturn,
        onNewTask: onNewTask,
      ),
    ),
  );
  await tester.pump();
}

const _acting = TaskSnapshot(
  phase: TaskPhase.acting,
  taskId: 'local-1',
  source: TaskSource.local,
  stepIndex: 3,
  totalSteps: 15,
  lastAction: '调用 fetch_hot_list',
  thinkingHint: '检查返回条目',
  startedAtMs: 1,
  updatedAtMs: 2,
);

const _approval = PendingApprovalInfo(
  id: 'ov-42',
  tool: 'vision_tap',
  target: '搜索框',
);

void main() {
  late Directory tmp;
  setUp(() async {
    tmp = await Directory.systemTemp.createTemp('task-status-screen-test');
  });
  tearDown(() {
    // Image.file 的在途真实读取偶尔仍攥着文件句柄（Windows 上句柄没关就
    // 删不掉）——尽力删，删不掉留给系统清 %TEMP%，不影响断言。
    try {
      if (tmp.existsSync()) tmp.deleteSync(recursive: true);
    } on FileSystemException {
      // 留待系统清理。
    }
  });

  testWidgets('没有快照时明确显示加载态，输入仍可用', (tester) async {
    final feed = FakeFeed();
    await pumpScreen(tester, feed);
    expect(find.text('正在读取任务状态…'), findsOneWidget);
    expect(find.text('还没有任务数据'), findsNothing);
    expect(
      tester.widget<TextField>(find.byKey(const Key('task-input'))).enabled,
      isTrue,
    );
    expect(find.byKey(const Key('task-stop')), findsNothing);
  });

  testWidgets('idle：空任务态、本机来源、单一状态徽标、无停止按钮', (tester) async {
    final feed = FakeFeed();
    await pumpScreen(tester, feed, brightness: Brightness.light);
    feed.emit(const TaskSnapshot(phase: TaskPhase.idle));
    await tester.pumpAndSettle();
    expect(find.text('空闲，等待新任务'), findsOneWidget);
    expect(find.text('来源：本机'), findsOneWidget);
    expect(find.byType(StatusPill), findsOneWidget);
    expect(find.text('空闲'), findsOneWidget);
    expect(find.byKey(const Key('task-stop')), findsNothing);
    expect(find.byType(CircularProgressIndicator), findsNothing);
  });

  testWidgets('acting：令牌进度、阶段与提示可见', (tester) async {
    final feed = FakeFeed();
    await pumpScreen(tester, feed);
    feed.emit(_acting);
    await tester.pump(const Duration(milliseconds: 100));
    expect(find.text('第 3/15 步'), findsOneWidget);
    expect(find.text('在想：检查返回条目'), findsOneWidget);
    expect(find.byType(StatusPill), findsOneWidget);
    expect(find.byType(LinearProgressIndicator), findsOneWidget);
    expect(find.byType(CircularProgressIndicator), findsOneWidget);
    expect(find.byKey(const Key('task-stop')), findsOneWidget);
    expect(find.text('停止等待'), findsOneWidget);
    expect(find.textContaining('AgentLoop 可能继续在后台运行'), findsOneWidget);
  });

  testWidgets('审批紧跟总览且在详情之前，按钮回传决策', (tester) async {
    final feed = FakeFeed();
    final decisions = <String>[];
    await pumpScreen(
      tester,
      feed,
      onApproval: (id, allow) async {
        decisions.add('$id:$allow');
        return true;
      },
    );
    feed.emit(
      const TaskSnapshot(
        phase: TaskPhase.awaitingApproval,
        taskId: 'local-3',
        source: TaskSource.local,
        lastAction: '等待点击确认',
        pendingApproval: _approval,
        steps: [TaskStepRecord(text: '打开截图', atMs: 1, kind: TaskStepKind.act)],
      ),
    );
    await tester.pump(const Duration(milliseconds: 300));
    expect(find.textContaining('vision_tap'), findsOneWidget);
    expect(find.textContaining('120 秒'), findsOneWidget);
    expect(
      tester.getTopLeft(find.textContaining('vision_tap')).dy,
      greaterThan(tester.getTopLeft(find.text('等待点击确认')).dy),
    );
    expect(
      tester.getTopLeft(find.text('详情')).dy,
      greaterThan(tester.getTopLeft(find.textContaining('vision_tap')).dy),
    );
    expect(
      tester.getSize(find.byKey(const Key('approval-allow'))).height,
      greaterThanOrEqualTo(48),
    );
    expect(
      tester.getSize(find.byKey(const Key('approval-deny'))).height,
      greaterThanOrEqualTo(48),
    );

    await tester.tap(find.byKey(const Key('approval-allow')));
    await tester.pump(const Duration(milliseconds: 100));
    expect(decisions, ['ov-42:true']);
  });

  testWidgets('审批双击只发送一次，响应前两个按钮都禁用', (tester) async {
    final feed = FakeFeed();
    final response = Completer<bool>();
    final decisions = <String>[];
    await pumpScreen(
      tester,
      feed,
      onApproval: (id, allow) {
        decisions.add('$id:$allow');
        return response.future;
      },
    );
    feed.emit(
      const TaskSnapshot(
        phase: TaskPhase.awaitingApproval,
        pendingApproval: _approval,
      ),
    );
    await tester.pump();

    await tester.tap(find.byKey(const Key('approval-allow')));
    await tester.pump();
    await tester.tap(find.byKey(const Key('approval-allow')));
    await tester.tap(find.byKey(const Key('approval-deny')));
    await tester.pump();
    expect(decisions, ['ov-42:true']);
    expect(
      tester
          .widget<ActionCapsule>(find.byKey(const Key('approval-allow')))
          .onPressed,
      isNull,
    );
    expect(
      tester
          .widget<ActionCapsule>(find.byKey(const Key('approval-deny')))
          .onPressed,
      isNull,
    );

    response.complete(true);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
  });

  testWidgets('截图与最近步骤默认折叠，展开后可见', (tester) async {
    final feed = FakeFeed();
    final shot = File('${tmp.path}/shot-1.png');
    await tester.runAsync(() async {
      await shot.writeAsBytes(base64Decode(_tinyPngBase64));
    });
    await pumpScreen(tester, feed);
    feed.emit(
      TaskSnapshot(
        phase: TaskPhase.acting,
        taskId: 'local-4',
        source: TaskSource.local,
        lastAction: '调用 vision_tap',
        lastScreenshotPath: shot.path,
        steps: const [
          TaskStepRecord(
            text: ' newest step ',
            atMs: 2,
            kind: TaskStepKind.result,
          ),
          TaskStepRecord(text: 'older step', atMs: 1, kind: TaskStepKind.act),
        ],
      ),
    );
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.text('当前画面'), findsNothing);
    expect(find.textContaining('newest step'), findsNothing);

    await tester.tap(find.text('详情'));
    await tester.pump(const Duration(milliseconds: 100));
    expect(find.text('当前画面'), findsOneWidget);
    expect(find.byType(Image), findsOneWidget);
    expect(find.textContaining('newest step'), findsOneWidget);
    expect(find.textContaining('older step'), findsOneWidget);

    await tester.runAsync(() async {
      await Future<void>.delayed(const Duration(milliseconds: 200));
    });
    await tester.pump(const Duration(milliseconds: 50));
  });

  testWidgets('截图缺失时详情内显示占位，不崩溃', (tester) async {
    final feed = FakeFeed();
    await pumpScreen(tester, feed);
    feed.emit(
      const TaskSnapshot(
        phase: TaskPhase.reflecting,
        lastScreenshotPath: '/definitely/missing/task-shot.png',
      ),
    );
    await tester.pump();
    await tester.tap(find.text('详情'));
    await tester.pump();
    expect(find.text('截图还在路上（或已被清出保留窗口）'), findsOneWidget);
  });

  testWidgets('done 是终态：无运行卡、spinner、截图或停止按钮', (tester) async {
    final feed = FakeFeed();
    await pumpScreen(tester, feed);
    feed.emit(
      TaskSnapshot(
        phase: TaskPhase.done,
        taskId: 'local-done',
        lastAction: '任务完成',
        lastResultExcerpt: '热搜1；热搜2',
        lastScreenshotPath: '${tmp.path}/terminal-shot.png',
        steps: const [
          TaskStepRecord(text: '最后一步', atMs: 1, kind: TaskStepKind.result),
        ],
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('已完成'), findsOneWidget);
    expect(find.text('热搜1；热搜2'), findsOneWidget);
    expect(find.byType(CircularProgressIndicator), findsNothing);
    expect(find.byType(LinearProgressIndicator), findsNothing);
    expect(find.byKey(const Key('task-stop')), findsNothing);
    expect(find.byKey(const Key('task-screenshot')), findsNothing);

    await tester.tap(find.text('详情'));
    await tester.pumpAndSettle();
    expect(find.text('最后一步'), findsOneWidget);
    expect(find.text('当前画面'), findsNothing);
    expect(find.byKey(const Key('task-screenshot')), findsNothing);
    expect(
      tester.widget<IconButton>(find.byKey(const Key('task-submit'))).onPressed,
      isNotNull,
    );
  });

  testWidgets('error 是终态：失败原因突出且无活跃控件', (tester) async {
    final feed = FakeFeed();
    await pumpScreen(tester, feed, brightness: Brightness.light);
    feed.emit(
      TaskSnapshot(
        phase: TaskPhase.error,
        lastAction: '连接失败',
        errorMessage: '网关返回 429',
        lastScreenshotPath: '${tmp.path}/error-shot.png',
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('出错'), findsOneWidget);
    expect(find.text('失败原因'), findsOneWidget);
    expect(find.text('网关返回 429'), findsOneWidget);
    expect(find.byType(CircularProgressIndicator), findsNothing);
    expect(find.byType(LinearProgressIndicator), findsNothing);
    expect(find.byKey(const Key('task-stop')), findsNothing);
    expect(find.text('详情'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('提交拒绝通知在尚无快照时也可见', (tester) async {
    final feed = FakeFeed();
    final submitted = <String>[];
    await pumpScreen(
      tester,
      feed,
      onSubmit: (text) async {
        submitted.add(text);
        return '已有任务在跑：慢任务A';
      },
    );
    await tester.enterText(find.byKey(const Key('task-input')), '打开抖音');
    await tester.tap(find.byKey(const Key('task-submit')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    expect(submitted, ['打开抖音']);
    expect(find.text('已有任务在跑：慢任务A'), findsOneWidget);
    expect(find.byType(InlineNotice), findsOneWidget);
    expect(find.text('打开抖音'), findsOneWidget);
  });

  testWidgets('流异常在尚无快照时呈现为错误态', (tester) async {
    final feed = FakeFeed();
    await pumpScreen(tester, feed);
    feed.emitError(StateError('断线'));
    await tester.pump();
    expect(find.text('状态读取失败'), findsOneWidget);
    expect(find.textContaining('任务状态流异常'), findsOneWidget);
    expect(find.text('正在读取任务状态…'), findsNothing);
  });

  testWidgets('语义标签覆盖阶段、进度、审批、截图与停止', (tester) async {
    final semantics = tester.ensureSemantics();
    final feed = FakeFeed();
    await pumpScreen(tester, feed);
    feed.emit(
      TaskSnapshot(
        phase: TaskPhase.awaitingApproval,
        lastAction: '等待审批',
        stepIndex: 1,
        totalSteps: 4,
        pendingApproval: _approval,
        lastScreenshotPath: '${tmp.path}/semantic-shot.png',
      ),
    );
    await tester.pump(const Duration(milliseconds: 100));
    expect(
      tester.getSemantics(find.byKey(const Key('task-phase'))).label,
      contains('任务状态：等你批准'),
    );
    expect(
      tester.getSemantics(find.byKey(const Key('task-progress'))).label,
      contains('任务进度：第 1/4 步'),
    );
    expect(
      tester.getSemantics(find.byKey(const Key('task-approval'))).label,
      contains('待审批：vision_tap'),
    );
    expect(
      tester.getSemantics(find.byKey(const Key('task-stop'))).label,
      contains('停止等待，AgentLoop 可能继续运行'),
    );
    expect(
      tester.getSize(find.byKey(const Key('task-stop'))).height,
      greaterThanOrEqualTo(48),
    );

    await tester.tap(find.text('详情'));
    await tester.pump(const Duration(milliseconds: 300));
    expect(
      tester.getSemantics(find.byKey(const Key('task-screenshot'))).label,
      contains('任务截图'),
    );
    semantics.dispose();
  });

  testWidgets('窄屏 280dp 无溢出，审批与停止目标仍达 48dp', (tester) async {
    final feed = FakeFeed();
    await pumpScreen(tester, feed, width: 280, brightness: Brightness.light);
    feed.emit(
      const TaskSnapshot(
        phase: TaskPhase.awaitingApproval,
        lastAction: '这是一条很长很长的任务摘要，用来验证窄屏换行不会把状态徽标挤出去',
        pendingApproval: PendingApprovalInfo(
          id: 'narrow-1',
          tool: 'vision_tap',
          target: '一个非常长的目标名称，用来验证审批按钮在窄屏会正确换行',
        ),
      ),
    );
    await tester.pump();
    expect(tester.takeException(), isNull);
    expect(
      tester.getSize(find.byKey(const Key('approval-allow'))).height,
      greaterThanOrEqualTo(48),
    );
    expect(
      tester.getSize(find.byKey(const Key('approval-deny'))).height,
      greaterThanOrEqualTo(48),
    );
    expect(
      tester.getSize(find.byKey(const Key('task-stop'))).height,
      greaterThanOrEqualTo(48),
    );
  });

  testWidgets('disableAnimations 时加载与任务进度使用静态令牌值', (tester) async {
    final feed = FakeFeed();
    await pumpScreen(tester, feed, disableAnimations: true);
    expect(
      tester
          .widget<CircularProgressIndicator>(
            find.byType(CircularProgressIndicator),
          )
          .value,
      0.25,
    );
    feed.emit(const TaskSnapshot(phase: TaskPhase.thinking, lastAction: '准备中'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    final indicators = tester.widgetList<CircularProgressIndicator>(
      find.byType(CircularProgressIndicator),
    );
    expect(indicators, isNotEmpty);
    expect(indicators.every((indicator) => indicator.value == 0.25), isTrue);
    expect(
      tester
          .widget<LinearProgressIndicator>(find.byType(LinearProgressIndicator))
          .value,
      0.25,
    );
  });

  testWidgets('frozen terminal 不被后续任务快照覆盖且操作可用', (tester) async {
    final feed = FakeFeed();
    var returns = 0;
    var newTasks = 0;
    await tester.pumpWidget(
      MaterialApp(
        theme: AppTheme.dark(),
        home: TaskStatusScreen(
          feed: feed,
          initialSnapshot: const TaskSnapshot(
            phase: TaskPhase.done,
            taskId: 'a',
            runId: 'run-a',
            lastResultExcerpt: 'A 的结果',
          ),
          taskId: 'a',
          runId: 'run-a',
          onReturn: () async {
            returns++;
            return true;
          },
          onNewTask: () async {
            newTasks++;
          },
        ),
      ),
    );
    feed.emit(
      const TaskSnapshot(
        phase: TaskPhase.error,
        taskId: 'b',
        runId: 'run-b',
        errorMessage: 'B 的失败',
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('A 的结果'), findsOneWidget);
    expect(find.text('B 的失败'), findsNothing);
    expect(
      tester.widget<TextField>(find.byKey(const Key('task-input'))).enabled,
      isFalse,
    );
    await tester.tap(find.text('返回查看结果'));
    await tester.tap(find.text('新任务'));
    await tester.pump();
    expect(returns, 1);
    expect(newTasks, 1);
  });

  testWidgets('unknown 是终态且没有停止/加载控件', (tester) async {
    final feed = FakeFeed();
    await pumpScreen(tester, feed);
    feed.emit(
      const TaskSnapshot(
        phase: TaskPhase.unknown,
        taskId: 'u',
        errorMessage: '运行时已丢失',
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('状态未知'), findsOneWidget);
    expect(find.text('状态说明'), findsOneWidget);
    expect(find.text('运行时已丢失'), findsOneWidget);
    expect(find.byType(CircularProgressIndicator), findsNothing);
    expect(find.byKey(const Key('task-stop')), findsNothing);
  });
}
