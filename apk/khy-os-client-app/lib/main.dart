// khy-canary: Khy-20261101-105-PX5NXGAP
import 'dart:async';
import 'dart:io';
import 'dart:math' as math;
import 'dart:ui' show ImageFilter, PlatformDispatcher;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:path_provider/path_provider.dart';

import 'ui/theme/app_theme.dart';
import 'ui/theme/app_colors.dart';
import 'ui/theme/design_tokens.dart';
import 'ui/widgets/aurora.dart';
import 'ui/widgets/khy_pet.dart';
import 'ui/widgets/battery_prompt_sheet.dart';
import 'ui/screens/chat_screen_new.dart';
import 'ui/screens/console_screen.dart';
import 'ui/screens/file_manager_screen.dart';
import 'ui/screens/tools_hub_screen.dart';
import 'ui/screens/device_screen_new.dart';
import 'ui/screens/permission_center_screen.dart';
import 'ui/screens/settings_screen_new.dart';
import 'ui/screens/task_status_screen.dart';
import 'ui/widgets/vfs/vfs_elevation_guide.dart';
import 'core/gateway/khyos_api.dart';
import 'core/floating/floating_task_hub.dart';
import 'core/floating/task_state.dart';
import 'core/floating/terminal_handoff.dart';
import 'core/floating/terminal_navigation_coordinator.dart';
import 'core/ilink/ilink_wechat_gate.dart';
import 'core/services/app_logger.dart';
import 'core/services/device_control.dart';
import 'background_entry.dart' as background_entry;
import 'core/ui_agent/ui_risk_policy.dart';
import 'core/workspace/workspace_store.dart';

final khyOsApiProvider = Provider<KhyOsApi>((ref) => KhyOsApi());

final GlobalKey<KhyOsHomeState> khyHomeKey = GlobalKey<KhyOsHomeState>();
final GlobalKey<ChatScreenNewState> chatScreenKey =
    GlobalKey<ChatScreenNewState>();
TerminalNavigationCoordinator? _terminalNavigator;

void main() async {
  WidgetsFlutterBinding.ensureInitialized();
  UiRiskPolicy.current = await UiRiskPolicy.loadFromAssets();
  await AppLogger().init();
  _installCrashHandlers();
  // 工作空间自举：建通用工作空间（含 tmp/）+ 扫上一轮的孤儿临时项。
  //
  // 为什么不 await：启动路径不该被盘上操作拖住，而且工作空间建不起来也不该
  // 阻止 App 起来——它是增益，不是前提。失败由 WorkspaceStore 自己记日志。
  //
  // 为什么只建通用的：专用工作空间按需创建（有任务名才建）。启动时预建一堆空
  // 目录就是占位，而空占位正是要避免的东西。
  unawaited(_bootstrapWorkspace());
  unawaited(_ensureRuntimeDirs());
  // 微信 bot 通道冷启动恢复：读到已确认凭据且用户开关还开着，才拉起
  // 轮询 + 前台服务。通道是可选能力，任何失败不得拖住 App 启动。
  unawaited(IlinkWeChatGate.instance.resumeFromDisk());
  // 悬浮状态层冷启动：运行时常驻，是否画胶囊由保存的开关决定。它管
  // task_state.json 的写入与悬浮信箱的消费——没有它，悬浮窗输入会在重启后石沉大海。
  unawaited(FloatingTaskHub.instance.ensureStarted());
  // 出向链路（F-01 常驻化）：不在 UI isolate 的 main() 里起——UI 引擎随 Activity
  // 销毁，链路必须活在 Android 侧 LinkEngineHolder 创建的专用后台引擎里。
  // 本文件底部的 backgroundMain 是那个引擎执行的 Dart 入口。
  // 悬浮窗页脚「打开任务副屏」：导航必须由 UI 层做（core 不 import ui），
  // 这里把导航句柄交给 hub 的信箱分派。副屏热路径见 _openTaskStatus。
  FloatingTaskHub.instance.openStatusHandler = (request) =>
      _openTaskStatus(request);
  _terminalNavigator = TerminalNavigationCoordinator(
    hub: FloatingTaskHub.instance,
    isForeground: () async =>
        WidgetsBinding.instance.lifecycleState == AppLifecycleState.resumed &&
        await DeviceControl.isAppForeground(),
    navigate: _openTaskStatus,
  );
  unawaited(
    FloatingTaskHub.instance.ensureStarted().then((_) {
      _terminalNavigator?.start();
    }),
  );
  DeviceControl.onPendingTaskOpen.listen((raw) async {
    await _openTaskStatus(
      OpenStatusRequest(
        source: 'tap',
        taskId: raw['taskId'],
        runId: raw['runId'],
        terminalEventId: raw['terminalEventId'],
      ),
    );
  });
  runZonedGuarded(
    () => runApp(const ProviderScope(child: KhyOsApp())),
    (error, stack) => AppLogger().recordError(
      code: ErrorCode.crash,
      message: '未捕获的 Zone 异常',
      category: LogCategory.system,
      exception: error,
      stack: stack,
      severity: LogLevel.fatal,
    ),
  );
}

Future<void> _bootstrapWorkspace() async {
  final store = WorkspaceStore.instance;
  await store.ensure(store.paths());
  await store.sweepOrphanTemp();
}

/// 后台引擎入口（F-01/F-06）：由 Android `LinkEngineHolder` 用
/// `DartEntrypoint(bundlePath, 'backgroundMain')` 在专用 `FlutterEngine` 上执行。
///
/// 真正实现位于 `lib/background_entry.dart`（不 import UI、不 runApp）。这里
/// 保留根库同名顶层函数，因为 Flutter 引擎在 root library（main.dart）里按
/// 名字查找入口函数。
@pragma('vm:entry-point')
void backgroundMain() => background_entry.backgroundMain();

/// 执行器运行时目录自建（§5.3）：driver 脚本目录 + 会话导出目录。
///
/// 三条纪律写在这里的实现里：只建目录不建占位文件；不写任何用户专属标识
/// （无设备号、无账号）；不依赖网络。新建 App 装完第一次启动即有此结构，
/// 不需要外部会话或人工准备（T6 的机制面）。
Future<void> _ensureRuntimeDirs() async {
  try {
    final docs = await getApplicationDocumentsDirectory();
    await Directory('${docs.path}/drivers').create(recursive: true);
  } catch (_) {
    // 建不起来不阻止 App 起来：driver 首次真正使用时还会再试一次。
  }
}

/// 未捕获异常必须落盘。
///
/// 这是手机端日志规范里「错误优先」的底线：崩了但日志里没有等于没崩——
/// 用户报障时，第一份证据就没了。
void _installCrashHandlers() {
  final logger = AppLogger();

  FlutterError.onError = (details) {
    logger.recordError(
      code: ErrorCode.crash,
      message: '未捕获的界面异常',
      category: LogCategory.system,
      context: <String, dynamic>{'library': details.library},
      exception: details.exception,
      stack: details.stack,
      severity: LogLevel.fatal,
    );
    FlutterError.presentError(details);
  };

  PlatformDispatcher.instance.onError = (error, stack) {
    logger.recordError(
      code: ErrorCode.crash,
      message: '未捕获的异步异常',
      category: LogCategory.system,
      exception: error,
      stack: stack,
      severity: LogLevel.fatal,
    );
    return true;
  };
}

class KhyOsApp extends ConsumerWidget {
  const KhyOsApp({super.key});

  /// 悬浮窗「打开任务副屏」用的导航句柄：原生 startActivity 只把 App 带到
  /// 前台，副屏页面的落点由这里持有。
  static final GlobalKey<NavigatorState> navigatorKey =
      GlobalKey<NavigatorState>();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    return MaterialApp(
      navigatorKey: navigatorKey,
      title: 'khy-os',
      debugShowCheckedModeBanner: false,
      theme: AppTheme.light(),
      darkTheme: AppTheme.dark(),
      themeMode: ThemeMode.system,
      home: KhyOsHome(key: khyHomeKey),
    );
  }
}

/// 悬浮信箱 openStatus 与前台终态自动返回共用的导航动作。
final Map<String, DateTime> _claimedTaskOpens = <String, DateTime>{};
final Set<String> _inFlightTaskOpens = <String>{};

Future<bool> _openTaskStatus(OpenStatusRequest request) async {
  final key =
      request.terminalEventId != null && request.terminalEventId!.isNotEmpty
      ? request.terminalEventId!
      : '${request.taskId ?? ''}|${request.runId ?? ''}';
  final now = DateTime.now();
  _claimedTaskOpens.removeWhere(
    (_, at) => now.difference(at) > const Duration(seconds: 5),
  );
  if (request.source != 'retry' &&
      key.length > 1 &&
      _claimedTaskOpens.containsKey(key)) {
    return true;
  }
  if (key.length > 1 && _inFlightTaskOpens.contains(key)) return true;
  if (key.length > 1) {
    _claimedTaskOpens[key] = now;
    _inFlightTaskOpens.add(key);
  }
  bool ok;
  try {
    ok = await _openTaskStatusOnce(request);
  } finally {
    if (key.length > 1) _inFlightTaskOpens.remove(key);
  }
  if (!ok && key.length > 1) _claimedTaskOpens.remove(key);
  return ok;
}

Future<bool> _openTaskStatusOnce(OpenStatusRequest request) async {
  final nav = KhyOsApp.navigatorKey.currentState;
  if (nav == null) return false;
  final hub = FloatingTaskHub.instance;
  var handoff = request.handoff;
  if (handoff == null &&
      (request.taskId != null ||
          request.runId != null ||
          request.terminalEventId != null)) {
    handoff = hub.handoffs.consume(
      taskId: request.taskId,
      runId: request.runId,
      eventId: request.terminalEventId,
    );
  }
  var snapshot = handoff?.snapshot;
  if (snapshot == null) {
    final current = hub.controller?.current;
    final hasIdentity =
        request.taskId != null ||
        request.runId != null ||
        request.terminalEventId != null;
    if (hasIdentity &&
        current != null &&
        ((request.taskId != null && current.taskId != request.taskId) ||
            (request.runId != null && current.runId != request.runId) ||
            (request.terminalEventId != null &&
                current.terminalEventId != request.terminalEventId))) {
      return false;
    }
    snapshot = current;
  }
  if (snapshot == null) return false;
  final targetSnapshot = snapshot;
  final conversationId =
      handoff?.conversationId ?? targetSnapshot.conversationId;
  final chatOrigin = handoff?.origin != null
      ? const <TaskEntrypoint>{
          TaskEntrypoint.chat,
          TaskEntrypoint.remote,
          TaskEntrypoint.driver,
          TaskEntrypoint.amoo,
        }.contains(handoff!.origin)
      : const <TaskEntrypoint>{
          TaskEntrypoint.chat,
          TaskEntrypoint.remote,
          TaskEntrypoint.driver,
          TaskEntrypoint.amoo,
        }.contains(targetSnapshot.origin);
  if (chatOrigin &&
      conversationId != null &&
      conversationId.isNotEmpty &&
      (handoff != null || targetSnapshot.isTerminal)) {
    if (request.source == 'auto' &&
        chatScreenKey.currentState?.currentConversationId == conversationId) {
      nav.popUntil((route) => route.isFirst);
      khyHomeKey.currentState?.showChat();
      return true;
    }
    final opened =
        await chatScreenKey.currentState?.openConversation(
          conversationId,
          revealMessageId: handoff?.messageId ?? targetSnapshot.messageId,
        ) ??
        false;
    if (!opened) {
      nav.push(
        MaterialPageRoute(
          builder: (_) => TaskStatusScreen(
            initialSnapshot: targetSnapshot,
            taskId: targetSnapshot.taskId,
            runId: targetSnapshot.runId,
            onReturn: () => _openTaskStatus(
              OpenStatusRequest(
                source: 'retry',
                taskId: targetSnapshot.taskId,
                runId: targetSnapshot.runId,
                terminalEventId: targetSnapshot.terminalEventId,
                handoff: TerminalHandoff(
                  snapshot: targetSnapshot,
                  outcome: targetSnapshot.phase,
                ),
              ),
            ),
            onNewTask: _startNewTaskFromStatus,
          ),
        ),
      );
      return true;
    }
    nav.popUntil((route) => route.isFirst);
    khyHomeKey.currentState?.showChat();
    return true;
  }
  nav.push(
    MaterialPageRoute(
      builder: (_) => TaskStatusScreen(
        initialSnapshot: targetSnapshot.isTerminal ? targetSnapshot : null,
        taskId: targetSnapshot.taskId,
        runId: targetSnapshot.runId,
        onNewTask: _startNewTaskFromStatus,
      ),
    ),
  );
  return true;
}

Future<void> _startNewTaskFromStatus() async {
  final nav = KhyOsApp.navigatorKey.currentState;
  if (nav == null) return;
  final started = await chatScreenKey.currentState?.startNewTask() ?? false;
  if (!started) return;
  nav.popUntil((route) => route.isFirst);
  khyHomeKey.currentState?.showChat();
}

/// App 外入口（悬浮窗「点此恢复」）的页内路由请求：路由名暂存在原生侧
/// MainActivity.pendingRouteRequest，resumed 时领取。领取即清空——事件不是
/// 状态，重放旧路由会把用户拽回他不想去的页。导航器没起来时不消费，
/// 下一次 resumed 会再来。未知路由名丢弃不炸：旧 Flutter 树遇到新路由名
/// 是常态，不是异常。
Future<void> _openPendingRoute() async {
  final nav = KhyOsApp.navigatorKey.currentState;
  if (nav == null) return;
  final route = await DeviceControl.consumePendingRoute();
  if (route == 'permission-center') {
    unawaited(
      nav.push(
        MaterialPageRoute(builder: (_) => const PermissionCenterScreen()),
      ),
    );
  }
}

Future<void> _openNativePendingTask() async {
  final raw = await DeviceControl.consumePendingTaskOpen();
  if (raw == null) return;
  await _openTaskStatus(
    OpenStatusRequest(
      source: 'tap',
      taskId: raw['taskId'],
      runId: raw['runId'],
      terminalEventId: raw['terminalEventId'],
    ),
  );
}

/// Main home screen with bottom navigation
class KhyOsHome extends ConsumerStatefulWidget {
  const KhyOsHome({super.key});

  @override
  ConsumerState<KhyOsHome> createState() => KhyOsHomeState();
}

class KhyOsHomeState extends ConsumerState<KhyOsHome>
    with WidgetsBindingObserver, SingleTickerProviderStateMixin {
  int _tabIndex = 0;
  final KhyOsApi _api = KhyOsApi();
  bool _isLoading = true;

  /// 文件管理器的状态句柄。
  ///
  /// AI 悬浮按钮放在**外层** Scaffold：外层是 `extendBody: true`（内容延伸到底栏
  /// 之下），内层 Scaffold 的 FAB 会被压在玻璃底栏底下——真机上验证过，按钮根本不显示。
  final GlobalKey<FileManagerScreenState> _fileManagerKey =
      GlobalKey<FileManagerScreenState>();
  final GlobalKey<ConsoleScreenState> _consoleKey =
      GlobalKey<ConsoleScreenState>();

  /// AI 助手按钮是否可见（由文件管理器回报，AI 关掉时要把入口也收掉）。
  bool _assistantVisible = false;

  // 选中瞬间的一次性过冲（§5 spring 1→1.12→1），不循环。
  late final AnimationController _tabPulse = AnimationController(
    vsync: this,
    duration: AppDuration.spring,
  );

  // 上升 easeOut、回落 easeOutBack（带轻微回弹），合成 1→1.12→1。
  static final Animatable<double> _tabBounce = TweenSequence<double>(
    <TweenSequenceItem<double>>[
      TweenSequenceItem<double>(
        tween: Tween<double>(
          begin: 0,
          end: 1,
        ).chain(CurveTween(curve: Curves.easeOut)),
        weight: 40,
      ),
      TweenSequenceItem<double>(
        tween: Tween<double>(
          begin: 1,
          end: 0,
        ).chain(CurveTween(curve: Curves.easeOutBack)),
        weight: 60,
      ),
    ],
  );

  // 首启闸门（装机授权清单）。MANAGE_EXTERNAL_STORAGE 没有运行时弹窗，这一次
  // 系统页点击 APK 代劳不了——清单 + resumed 自动复测把它压成
  // 「打开 → 按清单点 → 回来自动确认」。完成（或明确跳过）后标记落
  // flutter_secure_storage，本装机的后续启动直接进主界面。
  static const _gateKey = 'khyos_bridge_gate_done';
  static const _gateStorage = FlutterSecureStorage();
  bool _gateDone = false;

  // The guide is shown once on a fresh install. A later paired -> unpaired
  // transition is a new event and may show it again; dismissing it while still
  // unpaired must not turn every resume into another prompt.
  static const _elevationGuideKey = 'khyos_elevation_guide_shown';
  bool _elevationGuideAsked = false;
  bool? _lastElevationPaired;

  /// 电池提示本会话是否已问过（防止两条触发路径各弹一次）。
  bool _batteryPromptAsked = false;

  // 页签顺序即产品定位：聊天是第一页签（AI 对话为主入口），文件管理是第二，
  // 控制台是命令与完整对话的统一工作面。
  static const _tabTitles = ['聊天', '文件', '控制台', '能力', '设备', '设置'];
  static const _tabIcons = [
    Icons.chat_bubble_outline,
    Icons.folder_outlined,
    Icons.terminal,
    Icons.bolt_outlined,
    Icons.devices_outlined,
    Icons.settings_outlined,
  ];
  static const _tabSelectedIcons = [
    Icons.chat_bubble,
    Icons.folder,
    Icons.terminal,
    Icons.bolt,
    Icons.devices,
    Icons.settings,
  ];

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _init();
  }

  Future<void> _init() async {
    AppLogger().setScreen(_tabTitles.first);
    await _api.loadConnection();
    String? marker;
    try {
      marker = await _gateStorage.read(key: _gateKey);
    } catch (_) {
      // 读不到标记就按「没做完」走闸门——宁可按清单看一遍，也不静默放过。
      marker = null;
    }
    if (!mounted) return;
    setState(() {
      _gateDone = marker != null;
      _isLoading = false;
    });
    if (_gateDone) {
      _maybeShowBatteryPrompt();
      unawaited(_maybeShowElevationGuide());
    }
  }

  Future<void> _maybeShowElevationGuide() async {
    if (!_gateDone || _elevationGuideAsked) return;
    _elevationGuideAsked = true;
    try {
      final elevation = await DeviceControl.getElevationStatus();
      if (!mounted) return;
      final wasPaired = _lastElevationPaired;
      _lastElevationPaired = elevation.isPaired;
      if (elevation.isPaired) return;
      final shown = await _gateStorage.read(key: _elevationGuideKey);
      if (!mounted) return;
      final action = elevationGuideAction(
        wasPaired: wasPaired,
        isPaired: elevation.isPaired,
        guideShown: shown != null,
      );
      if (action == ElevationGuideAction.none) return;
      await _showElevationGuide();
    } finally {
      _elevationGuideAsked = false;
    }
  }

  Future<void> _showElevationGuide() async {
    await WidgetsBinding.instance.endOfFrame;
    if (!mounted) return;
    final nav = KhyOsApp.navigatorKey.currentState;
    if (nav == null) return;
    await VfsElevationGuideSheet.show(nav.context);
    if (!mounted) return;
    final elevation = await DeviceControl.getElevationStatus();
    if (mounted) _lastElevationPaired = elevation.isPaired;
    try {
      await _gateStorage.write(key: _elevationGuideKey, value: 'shown');
    } catch (_) {
      // A failed marker write may cause another prompt next launch.
    }
  }

  Future<void> _recheckElevationGuide() async {
    if (!_gateDone || _elevationGuideAsked) return;
    _elevationGuideAsked = true;
    try {
      final elevation = await DeviceControl.getElevationStatus();
      if (!mounted) return;
      final wasPaired = _lastElevationPaired;
      _lastElevationPaired = elevation.isPaired;
      final action = elevationGuideAction(
        wasPaired: wasPaired,
        isPaired: elevation.isPaired,
        guideShown: true,
      );
      if (action != ElevationGuideAction.showAfterAuthorizationLoss) return;
      // Authorization was lost while this process knew the device was paired.
      // Clear the dismissal marker so a process restart also remembers that the
      // guide needs to be offered again.
      try {
        await _gateStorage.delete(key: _elevationGuideKey);
      } catch (_) {
        // The in-process prompt still works if the marker cannot be cleared.
      }
      await _showElevationGuide();
    } finally {
      _elevationGuideAsked = false;
    }
  }

  /// 电池白名单的非阻断式提示：首启、或检测到"还没放行"时弹一次底部面板。
  ///
  /// 为什么要延到首帧之后：MaterialApp 还没建起来时 showModalBottomSheet
  /// 找不到 Navigator，会直接抛——那会让提示层反过来变成启动故障。
  ///
  /// 为什么要一个会话内只问一次：闸门完成与 App 启动是两条路径，都可能触发
  /// 提示；两次判断之间"以后再说"还没落盘，会连弹两次面板。
  void _maybeShowBatteryPrompt() {
    if (_batteryPromptAsked) return;
    _batteryPromptAsked = true;
    WidgetsBinding.instance.addPostFrameCallback((_) async {
      final nav = KhyOsApp.navigatorKey.currentState;
      if (nav == null) return;
      await BatteryPromptSheet.maybeShow(nav.context);
    });
  }

  void showChat() {
    if (!mounted) return;
    setState(() => _tabIndex = 0);
    AppLogger().setScreen(_tabTitles[_tabIndex]);
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    // 从系统设置页回来：自动复测，置顶项就绪即过闸（闸门页自己也会复测，
    // 这里负责落标记与切换主界面）。
    if (state == AppLifecycleState.resumed) {
      // 悬浮窗点过「打开任务副屏」但当时导航器还没就绪的请求，回来补上。
      final pendingOpen = FloatingTaskHub.instance.takePendingOpenStatus();
      if (pendingOpen != null) unawaited(_openTaskStatus(pendingOpen));
      unawaited(_openNativePendingTask());
      // 悬浮窗「点此恢复」的页内路由请求（权限中心），同一条 resumed 通道。
      unawaited(_openPendingRoute());
      _recheckGate();
      unawaited(_recheckElevationGuide());
    }
  }

  Future<void> _recheckGate() async {
    if (_gateDone) return;
    final st = await DeviceControl.bridgeStatus();
    if (st.allFiles) {
      await _completeGate();
    }
  }

  Future<void> _completeGate() async {
    try {
      await _gateStorage.write(key: _gateKey, value: 'done');
    } catch (_) {
      // 写不进标记也不拦着用：本次进程内已放行。
    }
    if (mounted) setState(() => _gateDone = true);
    _maybeShowBatteryPrompt();
  }

  Future<void> _skipGate() async {
    // 用户明确选择暂不授权：闸门只弹一次，不重复打扰。设置页仍保留
    // 「所有文件访问」一行，随时可补授。
    try {
      await _gateStorage.write(key: _gateKey, value: 'skipped');
    } catch (_) {}
    if (mounted) setState(() => _gateDone = true);
    _maybeShowBatteryPrompt();
  }

  @override
  Widget build(BuildContext context) {
    if (_isLoading) {
      return _splash(context);
    }

    if (!_gateDone) {
      return _GateChecklistScreen(onGranted: _completeGate, onSkip: _skipGate);
    }

    final screens = [
      // 聊天是第一页签：AI 对话为主入口，直接打开就是对话。
      ChatScreenNew(
        key: chatScreenKey,
        api: _api,
        visibleTick: _tabIndex,
        embeddedInConsole: false,
      ),
      // 文件管理器是主界面：浏览、复制、移动、删除、重命名、压缩解压、搜索、
      // 书签、存储分析都在这里，AI 只是嵌在各操作环节里的可选增强。
      FileManagerScreen(
        key: _fileManagerKey,
        onAssistantVisibilityChanged: (bool visible) {
          if (mounted) setState(() => _assistantVisible = visible);
        },
      ),
      // 命令执行：纯命令工作台（对话已独立为第一页签，不再内嵌）。
      ConsoleScreen(
        key: _consoleKey,
        visibleTick: _tabIndex,
        currentConversationId: () =>
            chatScreenKey.currentState?.currentConversationId,
        currentFilePath: () => _fileManagerKey.currentState?.currentPath,
        selectedPaths: () =>
            _fileManagerKey.currentState?.selectedPaths ?? const [],
      ),
      // 工具、技能与智能体总览：底部统一叫「能力」，不只包含 skill。
      const ToolsHubScreen(),
      // visibleTick：宿主页签索引。IndexedStack 让四个页签同时活着，切页
      // 只换谁被画、不重建子 State，所以「变成可见」这件事必须由宿主显式
      // 告诉它们——否则在设备页开了无障碍，回来设置页的开关还显示关着。
      DeviceScreenNew(visibleTick: _tabIndex),
      // onExit 是必须的：设置页顶部那个 ← 在「设置」tab 上没有路由可弹，
      // 不给它一个去处，那一按就会把 App 退掉——用户看到的是整个黑屏。
      // 给它「切回控制台」，AI 面板可从控制台内继续打开。
      SettingsScreenNew(
        visibleTick: _tabIndex,
        onExit: () {
          if (!mounted) return;
          setState(() => _tabIndex = 0);
        },
      ),
    ];

    return Scaffold(
      // 内容延伸到底栏之下，滚动段落才从玻璃底栏下透出（§6.5.3）。
      extendBody: true,
      body: Stack(
        // expand 保住了原来 body 直接给 IndexedStack 的紧约束：页签内容
        // 仍然铺满整屏，桌宠层是 Positioned，不受这个 fit 影响。
        fit: StackFit.expand,
        children: [
          IndexedStack(index: _tabIndex, children: screens),
          // 桌宠浮层：Positioned 只让它占自己那个盒子，不铺满屏幕，
          // 因此不会吞掉页面的触摸。层级在内容之上、玻璃底栏之下。
          const Positioned(
            left: KhyPetAnchors.defaultLeft,
            bottom: KhyPetAnchors.defaultBottom,
            child: KhyPetOverlay(),
          ),
        ],
      ),
      floatingActionButton: _tabIndex == 1 && _assistantVisible
          ? FloatingActionButton.small(
              onPressed: () => _fileManagerKey.currentState?.openAiPanel(),
              tooltip: 'AI 助手',
              child: const Icon(Icons.auto_awesome),
            )
          : null,
      bottomNavigationBar: _GlassNavBar(
        child: NavigationBar(
          selectedIndex: _tabIndex,
          onDestinationSelected: (i) {
            setState(() => _tabIndex = i);
            _tabPulse.forward(from: 0);
            AppLogger().setScreen(_tabTitles[i]);
          },
          destinations: [
            // 可见页签由 _tabTitles / _tabIcons / _tabSelectedIcons 三处数组驱动。
            for (var i = 0; i < _tabTitles.length; i++)
              NavigationDestination(
                icon: _pulseIcon(i, Icon(_tabIcons[i])),
                selectedIcon: _pulseIcon(i, Icon(_tabSelectedIcons[i])),
                label: _tabTitles[i],
              ),
          ],
        ),
      ),
    );
  }

  /// 启动页：右上角 radial 光斑 + 96dp hero logo + 三点跳动（§6.5.1）。
  Widget _splash(BuildContext context) {
    final palette = AppPalette.of(context);
    final width = MediaQuery.sizeOf(context).width;
    return Scaffold(
      body: Stack(
        children: [
          Positioned(
            top: -width * 0.25,
            right: -width * 0.25,
            child: Container(
              width: width * 1.2,
              height: width * 1.2,
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                gradient: RadialGradient(
                  colors: <Color>[
                    palette.primary.withValues(alpha: AppAlpha.glowPeakDark),
                    palette.primary.withValues(alpha: 0),
                  ],
                ),
              ),
            ),
          ),
          Center(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                const GradientTile(
                  icon: Icons.smart_toy_outlined,
                  size: 96,
                  gradient: AppGradients.brand,
                ),
                const SizedBox(height: AppSpacing.section),
                Text(
                  'khy-os',
                  style: AppText.display.copyWith(color: palette.textPrimary),
                ),
                const SizedBox(height: AppSpacing.dense),
                Text(
                  '文件管理器 · AI 助手',
                  style: AppText.secondary.copyWith(
                    color: palette.textSecondary,
                  ),
                ),
                const SizedBox(height: AppSpacing.section),
                const _DotLoader(),
              ],
            ),
          ),
        ],
      ),
    );
  }

  /// 选中瞬间图标弹一下；outline/filled 成对切换仍由导航按状态分派。
  Widget _pulseIcon(int index, Widget icon) {
    return AnimatedBuilder(
      animation: _tabPulse,
      builder: (context, child) {
        final active = index == _tabIndex;
        final reduced = MediaQuery.maybeOf(context)?.disableAnimations ?? false;
        final w = !active || reduced
            ? 0.0
            : _tabBounce.transform(_tabPulse.value);
        return Transform.scale(scale: 1 + 0.12 * w, child: child);
      },
      child: icon,
    );
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _tabPulse.dispose();
    _api.dispose();
    super.dispose();
  }
}

/// 底栏玻璃底（§4 第 3 处）：blur + 顶部 1px stroke。半透明底色已由
/// navigationBarTheme 给出，blur 这一半只能在 shell 补，否则玻璃不成像。
class _GlassNavBar extends StatelessWidget {
  const _GlassNavBar({required this.child});

  final Widget child;

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    return DecoratedBox(
      position: DecorationPosition.foreground,
      decoration: BoxDecoration(
        border: Border(
          top: BorderSide(color: palette.stroke, width: AppStroke.thin),
        ),
      ),
      child: ClipRect(
        child: BackdropFilter(
          filter: ImageFilter.blur(
            sigmaX: AppGlass.sigma,
            sigmaY: AppGlass.sigma,
          ),
          child: child,
        ),
      ),
    );
  }
}

/// 三点跳动（§5 dots：400ms easeInOut、6dp 圆点、各 stagger 120ms）。
/// 常驻动画全 app 只批了运行中 breathe 与启动/检测两点，这里别再复用第三处。
class _DotLoader extends StatefulWidget {
  const _DotLoader();

  @override
  State<_DotLoader> createState() => _DotLoaderState();
}

class _DotLoaderState extends State<_DotLoader>
    with SingleTickerProviderStateMixin {
  late final AnimationController _controller = AnimationController(
    vsync: this,
    duration: AppDuration.dots,
  );

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    // 减弱动效直接停表而不是放慢：慢速循环仍是常驻运动。
    final reduced = MediaQuery.maybeOf(context)?.disableAnimations ?? false;
    if (reduced) {
      _controller.stop();
    } else if (!_controller.isAnimating) {
      _controller.repeat();
    }
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        for (var i = 0; i < 3; i++) ...[
          if (i > 0) const SizedBox(width: AppSpacing.dense),
          _BouncingDot(
            controller: _controller,
            phase: i * 0.3,
            color: palette.primary,
          ),
        ],
      ],
    );
  }
}

class _BouncingDot extends StatelessWidget {
  const _BouncingDot({
    required this.controller,
    required this.phase,
    required this.color,
  });

  final AnimationController controller;

  /// 相位偏移：stagger 120ms / 周期 400ms = 0.3。
  final double phase;
  final Color color;

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: controller,
      builder: (context, child) {
        // Dart 的 % 对负数返回非负值，相位回绕天然成立。
        final t = (controller.value - phase) % 1.0;
        return Transform.translate(
          offset: Offset(0, -math.sin(t * math.pi) * 6),
          child: child,
        );
      },
      child: Container(
        width: 6,
        height: 6,
        decoration: BoxDecoration(color: color, shape: BoxShape.circle),
      ),
    );
  }
}

/// 一页式装机授权清单。置顶项「所有文件访问」是令牌落盘的前提；从系统设置
/// 回到本页（resumed）自动复测并勾掉已完成项，置顶项勾完即过闸。
class _GateChecklistScreen extends StatefulWidget {
  const _GateChecklistScreen({required this.onGranted, required this.onSkip});

  final Future<void> Function() onGranted;
  final Future<void> Function() onSkip;

  @override
  State<_GateChecklistScreen> createState() => _GateChecklistScreenState();
}

class _GateChecklistScreenState extends State<_GateChecklistScreen>
    with WidgetsBindingObserver {
  bool _checking = true;
  BridgeStatus? _bridge;
  PermissionStatus? _perms;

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
    if (state == AppLifecycleState.resumed) {
      _recheck();
    }
  }

  Future<void> _recheck() async {
    final bridge = await DeviceControl.bridgeStatus();
    final perms = await DeviceControl.checkPermissions();
    if (!mounted) return;
    setState(() {
      _bridge = bridge;
      _perms = perms;
      _checking = false;
    });
    if (bridge.allFiles) {
      await widget.onGranted();
    }
  }

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    final bridge = _bridge;
    final perms = _perms;
    final items = <_GateItem>[
      _GateItem(
        icon: Icons.folder_off,
        title: '所有文件访问',
        why: '桥的令牌落盘与文件信箱前提。缺了它电脑拿不到令牌，手机连不上',
        granted: bridge?.allFiles ?? false,
        mustHave: true,
        onGrant: DeviceControl.requestAllFilesAccess,
      ),
      _GateItem(
        icon: Icons.accessibility_new,
        title: '无障碍服务',
        why: 'UI 自动化与截图需要它',
        granted: bridge?.uiReady ?? perms?.accessibility ?? false,
        onGrant: DeviceControl.requestAccessibility,
      ),
      _GateItem(
        icon: Icons.picture_in_picture_alt,
        title: '悬浮窗权限',
        why: '工作悬浮框需要它',
        granted: bridge?.overlayGranted ?? perms?.overlay ?? false,
        onGrant: DeviceControl.requestOverlay,
      ),
    ];
    final grantedCount = items.where((item) => item.granted).length;

    return Scaffold(
      body: SafeArea(
        child: ListView(
          padding: const EdgeInsets.all(AppSpacing.page),
          children: [
            Row(
              children: [
                const GradientTile(
                  icon: Icons.verified_user_outlined,
                  size: 48,
                  gradient: AppGradients.brand,
                ),
                const SizedBox(width: AppSpacing.inner),
                Expanded(
                  child: Text(
                    '装机授权',
                    style: AppText.title.copyWith(color: palette.textPrimary),
                  ),
                ),
              ],
            ),
            const SizedBox(height: AppSpacing.cardGap),
            Row(
              children: [
                for (var i = 0; i < items.length; i++) ...[
                  if (i > 0) const SizedBox(width: AppSpacing.dense),
                  _GateProgressSegment(lit: i < grantedCount, palette: palette),
                ],
              ],
            ),
            const SizedBox(height: AppSpacing.cardGap),
            Text(
              '手机桥要连上电脑，先完成下面 $grantedCount/${items.length} 项授权',
              style: AppText.cardTitle.copyWith(color: palette.textPrimary),
            ),
            const SizedBox(height: AppSpacing.dense),
            Text(
              '从系统设置回到本页会自动复测并勾掉已完成项；置顶项完成后即进入主界面',
              style: AppText.secondary.copyWith(
                color: palette.textSecondary,
                height: 1.5,
              ),
            ),
            const SizedBox(height: AppSpacing.cardPad),
            if (_checking)
              const Padding(
                padding: EdgeInsets.symmetric(vertical: AppSpacing.section),
                child: Center(child: _DotLoader()),
              )
            else
              for (final item in items) ...[
                _GateItemTile(item: item),
                const SizedBox(height: AppSpacing.dense),
              ],
            const SizedBox(height: AppSpacing.cardPad),
            Center(
              child: TextButton(
                onPressed: () => widget.onSkip(),
                style: TextButton.styleFrom(
                  foregroundColor: palette.textSecondary,
                ),
                child: const Text('暂不授权，直接进入'),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _GateItem {
  const _GateItem({
    required this.icon,
    required this.title,
    required this.why,
    required this.granted,
    this.mustHave = false,
    required this.onGrant,
  });

  final IconData icon;
  final String title;
  final String why;
  final bool granted;
  final bool mustHave;
  final Future<void> Function() onGrant;
}

class _GateItemTile extends StatelessWidget {
  const _GateItemTile({required this.item});

  final _GateItem item;

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    return Container(
      padding: const EdgeInsets.all(AppSpacing.cardPadNarrow),
      decoration: BoxDecoration(
        color: item.granted
            ? palette.success.withValues(alpha: AppAlpha.weakFill)
            : palette.surface,
        borderRadius: BorderRadius.circular(AppRadius.medium),
        border: Border.all(
          color: item.granted
              ? palette.success.withValues(alpha: AppAlpha.strokeWeak)
              : palette.stroke,
          width: AppStroke.thin,
        ),
      ),
      child: Row(
        children: [
          Icon(
            item.granted ? Icons.check_circle : item.icon,
            size: 22,
            color: item.granted ? palette.success : palette.textSecondary,
          ),
          const SizedBox(width: AppSpacing.inner),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    Flexible(
                      child: Text(
                        item.title,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: AppText.body.copyWith(
                          fontWeight: FontWeight.w600,
                          color: palette.textPrimary,
                        ),
                      ),
                    ),
                    if (item.mustHave) ...[
                      const SizedBox(width: AppSpacing.dense),
                      const StatusPill(
                        label: '必须',
                        tone: StatusPillTone.warning,
                      ),
                    ],
                  ],
                ),
                const SizedBox(height: AppSpacing.micro),
                Text(
                  item.granted ? '已授权' : item.why,
                  maxLines: 3,
                  overflow: TextOverflow.ellipsis,
                  style: AppText.secondary.copyWith(
                    color: item.granted
                        ? palette.success
                        : palette.textSecondary,
                    height: 1.5,
                  ),
                ),
              ],
            ),
          ),
          if (!item.granted) ...[
            const SizedBox(width: AppSpacing.dense),
            _GrantButton(onTap: item.onGrant),
          ],
        ],
      ),
    );
  }
}

/// 3 段 44×6dp pill 进度条：完成段 brandGradient2，未完成 surfaceHigh+stroke。
class _GateProgressSegment extends StatelessWidget {
  const _GateProgressSegment({required this.lit, required this.palette});

  final bool lit;
  final AppPalette palette;

  @override
  Widget build(BuildContext context) {
    return Container(
      width: 44,
      height: 6,
      decoration: BoxDecoration(
        color: lit ? null : palette.surfaceHigh,
        gradient: lit ? AppGradients.brand2 : null,
        borderRadius: BorderRadius.circular(AppRadius.pill),
        border: lit
            ? null
            : Border.all(color: palette.stroke, width: AppStroke.thin),
      ),
    );
  }
}

/// 「去授权」胶囊（§6.6.3）：高 32/pill/primary 14% 底/strokeWeak 边/primary 字 12 w600。
/// 2026-11 胶囊统一裁决后归入行尾动作胶囊基准，不再用 brandGradient2+glowSoft。
class _GrantButton extends StatelessWidget {
  const _GrantButton({required this.onTap});

  final Future<void> Function() onTap;

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    return PressableScale(
      onTap: () => onTap(),
      child: Container(
        height: 32,
        padding: const EdgeInsets.symmetric(horizontal: AppSpacing.cardPad),
        alignment: Alignment.center,
        decoration: BoxDecoration(
          color: palette.primary.withValues(alpha: AppAlpha.selectedFill),
          borderRadius: BorderRadius.circular(AppRadius.pill),
          border: Border.all(
            color: palette.primary.withValues(alpha: AppAlpha.strokeWeak),
            width: AppStroke.thin,
          ),
        ),
        child: Text(
          '去授权',
          style: AppText.secondary.copyWith(
            color: palette.primary,
            fontWeight: FontWeight.w600,
          ),
        ),
      ),
    );
  }
}
