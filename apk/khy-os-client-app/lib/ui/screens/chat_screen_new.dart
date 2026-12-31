// khy-canary: Khy-20261101-109-637JY477
import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:dio/dio.dart';

import '../../core/config/app_config.dart';
import '../../core/config/api_profiles.dart';
import '../../core/config/permission_mode.dart';
import '../../core/security/remote_approval_policy.dart';
import '../../core/drivers/app_driver_registry.dart';
import '../../core/drivers/driver.dart';
import '../../core/drivers/driver_event.dart';
import '../../core/drivers/driver_registry.dart';
import '../../core/toolhost/tool_host_client.dart';
import '../../core/ui_agent/ui_models.dart';
import '../../core/gateway/khyos_api.dart';
import '../../core/family_vault/profile/family_vault_runtime.dart';
import '../../core/family_vault/crypto/family_vault_crypto.dart';
import '../../core/family_vault/sync/family_vault_sync_client.dart';
import '../../core/gateway/zen_errors.dart';
import '../../core/gateway/zen_gate.dart';
import '../../core/gateway/zen_models.dart';
import '../../core/gateway/provider_adapter.dart';
import '../../core/services/app_logger.dart';
import '../../core/services/audit_log.dart';
import '../../core/services/amoo_stream_client.dart';
import '../../core/services/chat_destination.dart';
import '../../core/services/chat_target.dart';
import '../../core/services/error_translator.dart';
import '../../core/db/amoo_turn_store.dart';
import '../../core/services/keep_awake.dart';
import '../widgets/khy_brand_mark.dart';
import '../../core/config/built_in_keys.dart';
import '../../data/models/models.dart' hide Conversation;
import '../../core/agent/tool_verdict.dart';
import '../../core/tools/tool_engine.dart';
import '../../core/tools/builtin_tools.dart';
import '../../core/projects/project_prompt.dart';
import '../../core/projects/project_tools.dart';
import '../../core/tools/vision_tools.dart';
import '../../core/tasks/task_recorder.dart';
import '../../core/tasks/task_recording_store.dart';
import '../../core/tasks/ui_task_knowledge.dart';
import '../../core/tasks/ui_task_knowledge_store.dart';
import '../../core/tasks/ui_task_schedule.dart';
import '../../core/tasks/ui_task_scheduler.dart';
import '../../core/authz/dialog_approval_channel.dart';
import '../../core/wechat/wechat_approval_bridge.dart'
    show ApprovalGatedToolEngine;
import '../../core/wechat/wechat_file_transfer_sender.dart';
import '../../core/wechat/wechat_task_scope.dart';
import '../../core/tools/wechat_tools.dart';
import '../../core/tools/write_diff.dart';
import '../../core/tools/tool_protocol.dart';
import '../../core/services/conversation_db.dart';
import '../../core/services/conversation_message_id.dart';
import '../../core/services/conversation_sync.dart';
import '../../core/config/project_profile.g.dart';
import '../../core/workspace/conversation_workspace.dart';
import '../../core/workspace/workspace_choices.dart';
import '../../core/workspace/workspace_store.dart';
import '../widgets/workspace_pickers.dart';
import '../../core/services/device_control.dart';
import '../../core/services/shell_command_guard.dart';
import '../../core/services/file_service.dart';
import '../../core/agent/execution_log.dart';
import '../../core/agent/checker_agent.dart' show CheckVerdict;
import '../../core/agent/agent_step_budget.dart';
import '../../core/agent/amoo_native_turn_runner.dart';
import '../../core/agent/amoo_artifact_importer.dart';
import '../../core/agent/task_completion_guard.dart';
import '../../core/tasks/task_runtime_controller.dart';
import '../../core/ui_agent/accessibility_ui_adapter.dart';
import '../../core/ui_agent/hybrid_ui_adapter.dart';
import '../../core/ui_agent/p2_ui_execution_gateway.dart';
import '../../core/ui_agent/vision_ui_adapter.dart';
import '../../core/ui_agent/ui_agent_runner.dart';
import '../../core/ui_agent/ui_app_allowlist.dart';
import '../../core/ui_agent/ui_report_sink.dart';
import '../../core/tools/ui_agent_tool.dart';
import '../../core/floating/chat_overlay_status.dart';
import '../../core/floating/floating_task_hub.dart';
import '../../core/floating/task_state.dart';
import '../../core/floating/terminal_handoff.dart';
import '../../core/floating/ui_task_return_coordinator.dart';
import '../../ui/theme/app_colors.dart';
import '../../ui/theme/design_tokens.dart';
import '../../ui/widgets/aurora.dart';
import '../../ui/widgets/app_components.dart';
import '../../ui/widgets/tool_card.dart';
import '../../ui/widgets/chat_message_row.dart';
import '../../ui/widgets/thinking_block.dart';
import '../render/content_tier.dart';
import '../render/envelope_render.dart';
import '../render/envelope_reply_view.dart';
import '../../ui/widgets/model_picker_sheet.dart';
import '../../ui/widgets/wechat_send_approval_dialog.dart';
import '../../core/config/model_registry.dart';
import 'connection_screen.dart';
import 'settings_screen_new.dart';
import 'amoo_mirror_list_screen.dart';

/// App mode: standalone (direct API) or remote (via khy-os backend)
enum AppMode { remote, standalone }

/// 这一轮请求由谁执行。
///
/// 远程分支的模型由电脑挑（khyos_api 只发 question/history/sessionId），手机
/// 看不到电脑会用哪个模型，所以能承诺的只有一件事：**手机自己选中的 Zen 免费
/// 模型不发给电脑**。否则出口 IP 与设备身份都变成那台电脑的，手机上选的那个
/// 免费模型根本不会生效。
enum ZenSendMode { remote, standalone }

final class _ChatTurnContext {
  const _ChatTurnContext({
    required this.taskId,
    required this.origin,
    required this.conversationId,
    required this.userMessageId,
    required this.assistantMessageId,
    required this.generation,
  });

  final String taskId;
  final TaskEntrypoint origin;
  final String conversationId;
  final String userMessageId;
  final String assistantMessageId;
  final int generation;

  _ChatTurnContext remapConversation(String id) => _ChatTurnContext(
    taskId: taskId,
    origin: origin,
    conversationId: id,
    userMessageId: userMessageId,
    assistantMessageId: assistantMessageId,
    generation: generation,
  );
}

ZenSendMode resolveSendMode({required bool remote, required String? model}) {
  if (!remote) return ZenSendMode.standalone;
  // 配置还没读回来（_loadConfig 未完成）时无从判断，保持远程不动。
  if (model == null) return ZenSendMode.remote;
  return isZenFreeModelId(model) ? ZenSendMode.standalone : ZenSendMode.remote;
}

/// 把一段历史压成几行摘要（只取最后 4 条，不足 4 条就全取）。
///
/// 单独成函数是为了让「历史正好 9 条 → older 只有 3 条」这个病例有测试可钉：
/// 旧写法无条件 `sublist(msgs.length - 4)`，在 3 条时算出 -1 并抛
/// `RangeError (start): 0..3: -1`，用户看到的是一句莫名其妙的报错（2026-11-16 实机）。
String summarizeHistoryTail(List<Map<String, dynamic>> msgs) {
  final buf = StringBuffer();
  final tail = msgs.length <= 4 ? msgs : msgs.sublist(msgs.length - 4);
  for (final m in tail) {
    final role = m['role'] == 'user' ? '用户' : 'AI';
    final content = (m['content'] ?? '').toString();
    buf.writeln(
      '$role: ${content.length > 100 ? '${content.substring(0, 100)}...' : content}',
    );
  }
  return buf.toString().trim();
}

/// Preserve provider boundaries when mixed history is sent to either transport.
String chatHistoryContent(ChatMessage message) {
  final marker = message.source == 'amoo' ? '[Amoo]' : '[Provider]';
  return '$marker ${message.content}';
}

/// 快捷条 chip 上的「这一句话会由谁回答」。
///
/// 目标停在 driver 上时不能显示配置里的模型名：用户看到 mimo 就会以为
/// 是它在答，而这句话其实交给了 driver（2026-12-01 实拍：chip 与顶栏都
/// 写着 mimo，回复元数据却是 script）。旧写法只对 amoo 例外，其余 driver
/// 一律显示模型名——扩到第三个 driver 时就成了默认撒谎。
String chatTargetLabel(String targetId, String modelName) {
  if (targetId != ActiveDriverNotifier.kAssistantDriverId) {
    return AppDriverRegistry.shortName(targetId);
  }
  final m = modelName.trim();
  if (m.isEmpty) return '选模型';
  // 模型名动辄 40+ 字符（vendor/model:free），chip 宽度有限。
  // 保留头尾、中间省略：尾部常是版本/免费标记，是区分不同档位的依据。
  if (m.length <= 18) return m;
  return '${m.substring(0, 11)}…${m.substring(m.length - 6)}';
}

/// Redesigned chat screen - clean top bar, tool cards, quick actions
class ChatScreenNew extends ConsumerStatefulWidget {
  final KhyOsApi? api;

  /// 宿主页签索引，本页「变成可见」的信号。
  ///
  /// IndexedStack 让五个页签同时活着，切页只换谁被画、不重建 State——
  /// 于是用户在设置里禁用 amoo driver 后回到 AI 页，那一页还活着、
  /// 还画着 amoo 入口（要等 App 重启才消失）。visibleTick 每次变都触发
  /// didUpdateWidget，在那里重探——与前后台切换的 resume 探测同源。
  final int visibleTick;
  final bool embeddedInConsole;
  const ChatScreenNew({
    super.key,
    this.api,
    this.visibleTick = 0,
    this.embeddedInConsole = false,
  });

  @override
  ConsumerState<ChatScreenNew> createState() => ChatScreenNewState();
}

class ChatScreenNewState extends ConsumerState<ChatScreenNew>
    with SingleTickerProviderStateMixin, WidgetsBindingObserver {
  final _input = TextEditingController();
  final _inputFocus = FocusNode();
  final _scroll = ScrollController();
  final List<ChatMessage> _msgs = [];
  final List<MessageAttachment> _pendingAttachments = [];
  static const _deviceChannel = MethodChannel('com.khyos.khy_os_client/device');
  bool _busy = false;
  bool _mainSendInFlight = false;
  int _loadGeneration = 0;
  int _turnGeneration = 0;
  _ChatTurnContext? _activeTurn;
  ChatOverlayStatus? _activeStatus;
  CancelToken? _activeCancelToken;
  ExecutionLog? _activeExecutionLog;
  UiAgentTransport? _uiTransportOverride;
  Future<TaskRuntimeController>? _uiRuntimeFuture;
  TaskRuntimeController? _uiRuntime;
  UiTaskReturnCoordinator? _uiReturnCoordinator;
  final TaskRecordingStore _taskRecordingStore = TaskRecordingStore();
  final UiTaskKnowledgeStore _uiKnowledgeStore = UiTaskKnowledgeStore();

  /// Scope of the last UI task, used to resolve pronouns ("它/那个 App") in a
  /// follow-up sentence. Seeded from the newest knowledge entry so it survives
  /// an app restart.
  List<String> _lastUiPackages = const <String>[];

  static final RegExp _uiPronounPattern = RegExp(
    r'它|他|她|这个\s*[Aa]pp|那个\s*[Aa]pp|同一个应用',
  );
  final StreamController<UiTaskReturnLifecycle> _uiLifecycleController =
      StreamController<UiTaskReturnLifecycle>.broadcast();
  final AmooStreamClient _amooStreamClient = AmooStreamClient();
  String _pendingSharedText = '';
  String _currentAction = '';

  /// 消息行的局部重建通路。见 [ChatRowStore]：正文/思维链/工具卡的每一次改动都
  /// 只通知受影响的那一行（那一组），不走整屏 setState——流式期间每个 chunk 的
  /// 重建范围因此从「整个聊天屏」缩到「ListView 里那一行」。
  ///
  /// 在 initState 里建而不是字段初始化式：要把 [_msgs] 这个列表交给它托管，
  /// 而字段初始化式拿不到 this。
  late final ChatRowStore _rows;

  /// 服务端结构化回复的跨轮缓冲与「气泡 id → 渲染现场」映射。
  ///
  /// 去重键是信封 msg_id（同一 msg_id 只渲染一次，重放投递摘占位气泡）；
  /// 映射键是本地气泡 id（_rowFor 按它切到结构化视图）。会话切换时两者都要
  /// 清：turn 归属会话，残留的话新会话会撞上旧 id 的渲染现场。
  final EnvelopeReplyBuffer _envelopeBuffer = EnvelopeReplyBuffer();
  final Map<String, EnvelopeTurn> _structuredTurns = <String, EnvelopeTurn>{};

  AppConfigData? _cfg;
  FamilyStandaloneCredential? _familyCredential;
  String _familyProfileId = '';

  /// 底部输入框发给谁。见 [ChatTargetNotifier]：为的是消掉"两个输入框"。
  final ChatTargetNotifier _chatTarget = ChatTargetNotifier();

  /// Capability probes. Accessibility is refreshed whenever this page becomes
  /// visible or the app resumes; screen capture retains its one-shot probe.
  AccessibilityStatus _a11yStatus = AccessibilityStatus.unknown;
  int _a11yRequestGeneration = 0;
  Timer? _a11yPollTimer;
  bool _appResumed = true;

  /// 屏幕捕获是运行态：late final 只会问一次，启动成功后这里会永远显示
  /// 「启动」。改成可重置，并在每次打开能力面板时重问（低频入口，值得）。
  Future<bool> _screenReady = DeviceControl.isScreenCaptureReady();

  String get _a11yLabel => switch (_a11yStatus) {
    AccessibilityStatus.ready => '无障碍已就绪',
    AccessibilityStatus.notReady => '无障碍未就绪',
    AccessibilityStatus.enabledDisconnected => '无障碍已启用但未连接',
    AccessibilityStatus.unknown => '无障碍状态未知',
  };

  Color _a11yColor(AppPalette palette) => switch (_a11yStatus) {
    AccessibilityStatus.ready => palette.success,
    AccessibilityStatus.notReady => palette.warning,
    AccessibilityStatus.enabledDisconnected => palette.warning,
    AccessibilityStatus.unknown => palette.textSecondary,
  };

  Future<void> _refreshAccessibilityStatus() async {
    final generation = ++_a11yRequestGeneration;
    final status = await DeviceControl.accessibilityStatus();
    if (!mounted || generation != _a11yRequestGeneration) return;
    setState(() => _a11yStatus = status);
    _syncA11yPolling();
  }

  void _syncA11yPolling() {
    if (!mounted || !_appResumed || _a11yStatus == AccessibilityStatus.ready) {
      _a11yPollTimer?.cancel();
      _a11yPollTimer = null;
      return;
    }
    _a11yPollTimer ??= Timer.periodic(const Duration(seconds: 2), (_) {
      _refreshAccessibilityStatus();
    });
  }

  KhyOsApi? _api;
  AppMode _mode = AppMode.standalone;
  String? _connStatus;
  // 规范 §6.1.3：_pulseAnim 常驻缩放循环删除，改 enter 一次性进场。
  late AnimationController _enterAnim;
  final _logger = AppLogger();
  late final ToolEngine _toolEngine;
  // driver 路径单独用带门引擎：手动工具循环已在 UI 层过 _needsApproval，
  // 若共用同一个带门引擎会被问两次。host client 包这个引擎，ask 工具与危险
  // 命令在 driver 路径也过同一道门（E-A03）。
  late final ToolEngine _driverToolEngine;
  late final WechatFileTransferSender _wechatSender;
  late final ToolDef _wechatSendTool;
  late final ToolEngine _wechatScopedEngine;

  // Session
  String _currentConvId = 'default';
  String _currentTitle = '新对话';

  /// 当前对话挑的工作空间根。null = 没挑 = 用 App 既有默认。
  ///
  /// 跟着会话走而不是全局：一个对话在写游戏、另一个在整理下载目录时，
  /// 共用一个根会让两者的成果和临时文件混在一起，于是谁都不敢删。
  String? _currentWorkspaceRoot;

  /// 当前对话的同步覆盖。null = 跟随设置页里的全局默认；true/false = 单独选过。
  ///
  /// 存在对话记录里而不是全局配置里：同一个用户完全可能"客户答疑同步到电脑、
  /// 私人备忘只留手机"，而全局开关只能表达一个意思。
  bool? _currentSyncOverride;

  /// 最近一轮同步的实际结果：'synced' / 'failed' / null。
  ///
  /// 只认后端 `sync` 事件回的结果，不在本机猜——请求发出去不等于写进去了。
  String? _currentSyncState;
  List<ConversationSummary> _conversations = [];
  final GlobalKey<ScaffoldState> _scaffoldKey = GlobalKey<ScaffoldState>();

  /// 工具许可模式。与桌面/终端同一套词汇，见 PermissionMode。
  ///
  /// 存在 AppConfig 里而不是本地字段：换对话、杀进程都不该把它重置——
  /// 用户选「一律不问」是一次决定，不是一次会话的心情。
  PermissionMode _permissionMode = PermissionMode.prompt;

  /// auto 档下，本次会话已经批准过的工具名。
  ///
  /// 故意不做成持久化的：auto 的语义是「这次别再问我」，不是「以后也别问」。
  /// 后者是 bypass，两件事必须能分开表达，混成一个就让「别再烦我」和
  /// 「永远别问」变成同一个开关。
  final Set<String> _approvedThisSession = <String>{};

  // Debounce: last connection test time
  DateTime _lastTestTime = DateTime.fromMillisecondsSinceEpoch(0);
  static const _testDebounce = Duration(seconds: 10);

  // 429 backoff: track failures for auto-failover
  int _consecutive429 = 0;
  // Auto-failover: track tried providers to avoid cycles
  final List<String> _triedProviders = [];

  @override
  void initState() {
    super.initState();
    // 欢迎页进场只播一次；系统减弱动效时直接落在终帧。取 platformDispatcher
    // 而非 MediaQuery，是因为 initState 里不允许依赖 inherited widget。
    _enterAnim = AnimationController(duration: AppDuration.enter, vsync: this);
    if (WidgetsBinding
        .instance
        .platformDispatcher
        .accessibilityFeatures
        .disableAnimations) {
      _enterAnim.value = 1;
    } else {
      _enterAnim.forward();
    }
    // _input / _inputFocus 不再整屏 setState。原来两个监听器都是
    // `() => setState(() {})`：每敲一个键就重建整个聊天屏（头部 slab、能力条、
    // 全部消息、输入坞），而那次重建里真正变的只有发送按钮的禁用态和输入框的
    // 聚焦描边。改成 _sendButton / 输入框容器里的局部订阅，见那两处。
    _api = widget.api;
    if (_api != null && _api!.isConnected) _mode = AppMode.remote;
    _rows = ChatRowStore(_msgs);
    _loadConfig();
    _refreshAccessibilityStatus();
    _syncA11yPolling();
    _toolEngine = ToolEngine();
    _toolEngine.registerAll(createBuiltinTools(includeArtifactWrites: true));
    _toolEngine.registerAll(createProjectTools());
    _toolEngine.register(
      createUiAgentTool(
        runnerFactory: _buildUiAgentRunner,
        sessionIdFactory: () => _currentConvId,
        cancelTokenFactory: () => _activeCancelToken,
      ),
    );
    gateDangerousTools(_toolEngine);
    unawaited(_ensureUiAgentRuntime());
    _wechatSender = WechatFileTransferSender(
      onStage: _onWechatDisplayStage,
      bridgeSend: _sendWechatViaBridge,
    );
    _wechatSendTool = createWechatSendFileTransferTool(_wechatSender);
    _wechatScopedEngine = ToolEngine()..register(_wechatSendTool);
    _driverToolEngine = ApprovalGatedToolEngine(
      approval: DialogApprovalChannel(confirm: _confirmDriverTool),
    );
    _driverToolEngine.registerAll(
      createBuiltinTools(includeArtifactWrites: true),
    );
    _driverToolEngine.registerAll(createProjectTools());
    gateDangerousTools(_driverToolEngine);
    _loadConversations();
    // 系统分享／「选中文字后」送进来的文字。放在最后：它可能新建一个对话，
    // 而那不该抢在 _loadConversations 之前把列表状态搅乱。
    _drainSharedText();
    // onResume 也要排一次：用户从别的 App 分享完回到这里时，文字是那次
    // onNewIntent 送到的，而 initState 早跑完了。没有这一条，第二次起的分享
    // 会静默丢掉——症状是"我分享了但什么都没发生"。
    WidgetsBinding.instance.addObserver(this);
    visionStageObserver = _onVisionStage;
    // Recovery only settles stale local rows; it never replays a request.
    unawaited(AmooTurnStore.instance.recoverInterrupted());
  }

  Future<void> _ensureUiAgentRuntime() async {
    if (_uiRuntimeFuture != null) return;
    final approval = DialogApprovalChannel(confirm: _confirmUiAgentTool);
    final future = TaskRuntimeController.openDefault(approvalChannel: approval);
    _uiRuntimeFuture = future;
    try {
      final runtime = await future;
      if (!mounted) return;
      _uiRuntime = runtime;
      await FloatingTaskHub.instance.ensureStarted();
      if (!mounted) return;
      final hub = FloatingTaskHub.instance;
      _uiReturnCoordinator = UiTaskReturnCoordinator(
        offerHandoff: (handoff) {
          final current = hub.handoffs.current;
          if (current?.terminalEventId == handoff.terminalEventId) return true;
          return hub.handoffs.offer(handoff);
        },
        bringToForeground: DeviceControl.bringAppToForeground,
        isForeground: DeviceControl.isAppForeground,
        lifecycle: _uiLifecycleController.stream,
        openTask: (snapshot) async {
          await hub.requestOpenStatus(
            OpenStatusRequest(
              source: 'ui_agent',
              taskId: snapshot.taskId,
              runId: snapshot.runId,
              terminalEventId: snapshot.terminalEventId,
            ),
          );
          return true;
        },
      );
      _toolEngine.register(
        createUiAgentTool(
          runnerFactory: _buildUiAgentRunner,
          sessionIdFactory: () => _currentConvId,
          cancelTokenFactory: () => _activeCancelToken,
        ),
      );
      // The scheduler is app-wide, but its executor needs this chat's runtime
      // and approval channel. Registering here is what makes "每天签到" run
      // through the same safety envelope as a typed request.
      final scheduler = UiTaskScheduler.instance;
      scheduler.executor = _runScheduledUiTask;
      scheduler.armAlarm ??= DeviceControl.scheduleUiTaskAlarm;
      scheduler.cancelAlarm ??= DeviceControl.cancelUiTaskAlarm;
      scheduler.consumePendingAlarm ??=
          DeviceControl.consumePendingUiTaskScheduleId;
      scheduler.start();
      // The status screen's "我已处理，继续" reaches this closure through the
      // hub. It starts a NEW run and re-observes; it never replays the action
      // that paused.
      hub.uiResumeHandler = (goal) => _runUiGoal(goal);
      hub.uiScopedResumeHandler = (goal, packages) =>
          _runUiGoal(goal, allowedPackages: packages);
    } on Object catch (error) {
      _logger.i(
        LogCategory.system,
        'UI Agent 初始化失败',
        details: {'error': '$error'},
      );
    }
  }

  UiAgentRunner _buildUiAgentRunner({bool standalone = false}) {
    final runtime = _uiRuntime;
    if (runtime == null) throw StateError('UI Agent 运行时尚未就绪');
    final transport = standalone
        ? _buildUiAgentTransport()
        : (_uiTransportOverride ?? _buildUiAgentTransport());
    // The gateway and runner must observe/execute through the same adapter
    // instance so a pre-dispatch re-observation uses one coherent device lane.
    final accessibility = AccessibilityUiAdapter();
    final adapter = HybridUiAdapter(
      accessibility: accessibility,
      vision: VisionUiAdapter(accessibility: accessibility),
    );
    return UiAgentRunner(
      runtime: runtime,
      gateway: P2UiExecutionGateway(
        repository: runtime.repository,
        adapter: adapter,
        approvals: runtime.approvals,
      ),
      adapter: adapter,
      transport: transport,
      approvalChannel: runtime.approvals.channel,
      reportSink: UiReportSink(
        executionLog: standalone ? null : _activeExecutionLog,
        overlay: _activeStatus,
        onProgress: (message) {
          if (!mounted) return;
          setState(() => _currentAction = message);
          _activeStatus?.toolProgress(message);
        },
      ),
      returnCoordinator: _uiReturnCoordinator,
      // "来回切 App" is a normal sentence, not a package list. Derive the
      // authorised packages from the apps the user named; the approval dialog
      // still shows every package, and the resolver never widens beyond
      // installed apps that appear next to a launch cue.
      allowlistResolver:
          ({
            required String goal,
            required String currentPackage,
            String? appQuery,
            AppInfo? targetApp,
          }) async {
            final allowlist =
                await UiAppAllowlistResolver(
                  loadInstalledApps: DeviceControl.listApps,
                ).resolve(
                  goal: goal,
                  currentPackage: currentPackage,
                  appQuery: appQuery,
                  targetApp: targetApp,
                );
            _logger.i(
              LogCategory.system,
              'UI 任务授权包名',
              details: {'goal': goal, 'packages': allowlist.summary},
            );
            return allowlist.packages;
          },
      knowledgeHints:
          ({
            required List<String> packages,
            required String goal,
            String? siteHost,
          }) => _uiKnowledgeStore.hintsFor(
            packages: packages,
            goal: goal,
            siteHost: siteHost,
          ),
      recorderFactory: (taskId, runId, sessionId, goal) => TaskRecorder(
        store: _taskRecordingStore,
        taskId: taskId.value,
        runId: runId.value,
        sessionId: sessionId,
        goal: goal,
        // Successful runs feed the local knowledge base. A failed knowledge
        // write never fails the task (TaskRecorder is fail-soft).
        onFinished: (recording) async {
          final knowledge = UiTaskKnowledge.fromRecording(recording);
          if (knowledge != null) await _uiKnowledgeStore.upsert(knowledge);
          final latest = await _uiKnowledgeStore.latest();
          if (latest != null && latest.packages.isNotEmpty) {
            _lastUiPackages = latest.packages;
          }
        },
        capture: (displayId) async {
          final frame = await captureVisionFrame(
            displayId: displayId <= 0 ? null : displayId,
            displayLabel: displayId <= 0 ? '主屏' : '副屏 #$displayId',
          );
          if (frame.problem != null || frame.base64.isEmpty) return null;
          return frame.base64;
        },
      ),
    );
  }

  /// Runs one due schedule through the normal UI-task runner.
  ///
  /// Fail-closed outcomes are returned as strings so the schedule screen can
  /// show them: `missed` when this screen/runtime is gone, `busy` when another
  /// task owns the device, `failed` when the runner throws. A scheduled run
  /// never bypasses the approval gate — a payment/login screen pauses it.
  Future<String> _runScheduledUiTask(UiTaskSchedule schedule) =>
      _runUiGoal(schedule.goal, appQuery: schedule.appQuery);

  Future<String> _runUiGoal(
    String goal, {
    String appQuery = '',
    List<String>? allowedPackages,
  }) async {
    if (!mounted || _uiRuntime == null) return 'missed';
    if (_busy) return 'busy';
    final active = FloatingTaskHub.instance.controller?.current;
    if (active != null && active.isActive) return 'busy';
    if (goal.trim().isEmpty) return 'failed';
    // Pronouns refer to the apps of the previous task. Resolve them against the
    // newest knowledge entry (persisted), so "再帮它签到" keeps the same scope
    // after a restart. Ambiguity still falls to the model watching the screen.
    if (_lastUiPackages.isEmpty) await _seedUiKnowledgeContext();
    var effectiveGoal = goal.trim();
    var effectivePackages = allowedPackages;
    var effectiveAppQuery = appQuery.trim();
    if (_uiPronounPattern.hasMatch(effectiveGoal) &&
        (effectivePackages == null || effectivePackages.isEmpty) &&
        _lastUiPackages.isNotEmpty) {
      effectivePackages = _lastUiPackages;
      effectiveGoal = _expandUiPronouns(effectiveGoal, _lastUiPackages);
      if (effectiveAppQuery.isEmpty) effectiveAppQuery = _lastUiPackages.first;
    }
    try {
      final result = await _buildUiAgentRunner(standalone: true).run(
        UiTaskSpec(goal: effectiveGoal, maxSteps: 24, maxWrites: 8),
        sessionId: _currentConvId.trim().isEmpty ? 'scheduled' : _currentConvId,
        appQuery: effectiveAppQuery.isEmpty ? null : effectiveAppQuery,
        allowedPackages: effectivePackages,
      );
      return result.verdict.name;
    } on Object catch (error) {
      _logger.i(
        LogCategory.system,
        '后台 UI 任务失败',
        details: {'goal': goal, 'error': '$error'},
      );
      return 'failed';
    }
  }

  Future<void> _seedUiKnowledgeContext() async {
    try {
      final latest = await _uiKnowledgeStore.latest();
      if (latest == null || latest.packages.isEmpty) return;
      _lastUiPackages = latest.packages;
    } on Object {
      // No context is a valid state; the sentence simply stays unresolved.
    }
  }

  String _expandUiPronouns(String goal, List<String> packages) {
    final label = packages.length == 1 ? '应用 ${packages.first}' : '上次授权的应用';
    return goal.replaceAll(_uiPronounPattern, label);
  }

  UiAgentTransport _buildUiAgentTransport() {
    final config = _cfg;
    if (config == null) throw StateError('模型配置尚未加载');
    final destination = ChatDestinationResolver.resolve(
      config,
      _chatTarget.value,
    );
    final key = destination.isAmoo ? '' : config.effectiveApiKey;
    final dio = Dio();
    return (body) async {
      final requestBody = <String, dynamic>{
        ...body,
        'model': destination.model,
      };
      if (destination.isAmoo) {
        final cancel = _activeCancelToken ??= CancelToken();
        return _amooStreamClient.postChatCompletion(
          baseUrl: destination.baseUrl,
          apiKey: key,
          body: requestBody,
          cancelToken: cancel,
        );
      }
      return ZenGate.postChatCompletion(
        dio: dio,
        baseUrl: destination.baseUrl,
        apiKey: key,
        body: requestBody,
      );
    };
  }

  Future<bool> _confirmUiAgentTool({
    required String toolName,
    required Map<String, dynamic> params,
    String? reasoning,
  }) => _showApprovalDialog(
    toolName,
    params,
    toolName == 'ui.authorize_task' ? 'UI 任务授权' : '高风险 UI 动作',
  );

  void _onVisionStage(VisionStage stage, String detail) {
    if (!mounted || !_busy) return;
    setState(() => _currentAction = detail);
    _activeStatus?.toolProgress(detail);
  }

  void _onWechatDisplayStage(String stage) {
    if (!mounted) return;
    setState(() {
      _currentAction = switch (stage) {
        'acquiring_display' => '正在创建微信后台显示…',
        'releasing_display' => '正在释放微信后台显示…',
        'released_display' => '微信后台显示已释放',
        _ => _currentAction,
      };
    });
  }

  Future<Map<String, Object?>> _sendWechatViaBridge(String body) async {
    try {
      final raw = await const MethodChannel('com.khyos.khy_os_client/device')
          .invokeMethod('consoleExec', {
            'origin': 'manual',
            'json': jsonEncode({
              'tool': 'wechat_send',
              'args': {
                'contact': '文件传输助手',
                'text': body,
                'allow_create': false,
              },
            }),
          });
      return raw is Map ? Map<String, Object?>.from(raw) : {};
    } catch (_) {
      return {};
    }
  }

  @override
  void dispose() {
    _activeCancelToken?.cancel();
    _activeCancelToken = null;
    _amooStreamClient.dispose();
    unawaited(_uiReturnCoordinator?.dispose());
    unawaited(_uiLifecycleController.close());
    if (visionStageObserver == _onVisionStage) visionStageObserver = null;
    _a11yPollTimer?.cancel();
    WidgetsBinding.instance.removeObserver(this);
    _input.dispose();
    _inputFocus.dispose();
    _scroll.dispose();
    _enterAnim.dispose();
    _autoScrollTimer?.cancel();
    _rows.dispose();
    _envelopeBuffer.dispose();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _appResumed = state == AppLifecycleState.resumed;
    final uiState = switch (state) {
      AppLifecycleState.resumed => UiTaskReturnLifecycle.resumed,
      AppLifecycleState.inactive => UiTaskReturnLifecycle.inactive,
      AppLifecycleState.paused => UiTaskReturnLifecycle.paused,
      AppLifecycleState.hidden => UiTaskReturnLifecycle.hidden,
      AppLifecycleState.detached => UiTaskReturnLifecycle.detached,
    };
    if (!_uiLifecycleController.isClosed) {
      _uiLifecycleController.add(uiState);
    }
    if (_appResumed) {
      _refreshAccessibilityStatus();
      _drainSharedText();
    }
    _syncA11yPolling();
  }

  @override
  void didUpdateWidget(covariant ChatScreenNew oldWidget) {
    super.didUpdateWidget(oldWidget);
    // The destination remains resolved from the latest config on every send.
    if (widget.visibleTick != oldWidget.visibleTick) {
      _refreshAccessibilityStatus();
      _loadConfig();
    }
  }

  /// 把系统分享进来的文字开成一个新对话。
  ///
  /// 为什么是"新对话"而不是塞进当前对话：分享是一个独立的意图，用户此刻在
  /// 看的话题跟它通常无关。塞进当前会话会让模型拿一段没头没尾的文字去接上文，
  /// 而那段上文它并没看到。
  ///
  /// 文字**只是放进输入框**，不自动发送。自动发送会在用户没打算问的时候
  /// 花掉一次模型调用，而且屏幕上刚出现一段他没打过的字就被发出去了——
  /// 那是把人从自己的设备上挤下去。
  Future<void> _drainSharedText() async {
    final text = await DeviceControl.consumeSharedText();
    if (text.trim().isEmpty) return;
    if (!mounted) return;
    if (_busy) {
      _pendingSharedText = text;
      return;
    }
    setState(() {
      _rows.clear();
      _rows.clearToolCards();
      // turn 归属会话：换会话（新建/载入/分享开新）一并清渲染现场。
      _structuredTurns.clear();
      _envelopeBuffer.reset();
      _currentConvId = 'conv_${DateTime.now().millisecondsSinceEpoch}';
      _currentTitle = '分享的内容';
      _currentWorkspaceRoot = null;
      _currentSyncOverride = null;
      _currentSyncState = null;
      _input.text = text;
    });
  }

  Future<void> _loadConfig() async {
    final stored = await AppConfig.load();
    // Effective-key fallback is for cloud providers only. A keyless Amoo config
    // must remain Amoo even when this build has a default cloud credential.
    final c = stored.isAmooLocalProvider ? stored : stored.effective;
    if (mounted) {
      setState(() {
        _cfg = c;
        _permissionMode = PermissionMode.fromWire(c.permissionMode);
        // 模式跟着配置走。以前只活在内存，冷启动后用户选过的「独立」默默变回
        // 远程，「Zen 免费档由手机直连」也跟着失效（2026-11-16 实机）。
        _mode = c.remoteMode ? AppMode.remote : AppMode.standalone;
      });
    }
  }

  Future<void> _loadConversations() async {
    final list = await ConversationDB.listAll();
    if (mounted) setState(() => _conversations = list);
  }

  /// 全局默认。配置还没读回来时按"开"算——那是出厂值，也是用户选过的默认。
  bool get _globalSyncEnabled => _cfg?.sessionSyncEnabled ?? true;

  bool get _effectiveSyncEnabled => ConversationSync.effectiveEnabled(
    override: _currentSyncOverride,
    globalDefault: _globalSyncEnabled,
  );

  ConversationSyncStatus get _currentSyncStatus => _syncStatusOf(
    override: _currentSyncOverride,
    lastState: _currentSyncState,
  );

  /// 抽屉里每一条各自算：摘要带着自己的覆盖和上一次结果。
  ConversationSyncStatus _syncStatusOf({bool? override, String? lastState}) =>
      ConversationSync.status(
        override: override,
        globalDefault: _globalSyncEnabled,
        remoteMode: _mode == AppMode.remote,
        lastState: lastState,
      );

  IconData _syncIcon(ConversationSyncStatus status) => switch (status) {
    ConversationSyncStatus.off => Icons.cloud_off,
    ConversationSyncStatus.standalone => Icons.phone_android,
    ConversationSyncStatus.pending => Icons.cloud_upload_outlined,
    ConversationSyncStatus.synced => Icons.cloud_done,
    ConversationSyncStatus.failed => Icons.cloud_off,
  };

  Color _syncColor(ConversationSyncStatus status, AppPalette palette) =>
      switch (status) {
        ConversationSyncStatus.synced => palette.success,
        ConversationSyncStatus.failed => palette.error,
        ConversationSyncStatus.pending => palette.primary,
        ConversationSyncStatus.off ||
        ConversationSyncStatus.standalone => palette.textSecondary,
      };

  // ==================== Send ====================

  void _stopActiveAmooTurn() {
    final token = _activeCancelToken;
    if (token == null) return;
    const message = '已停止等待；本地助手可能仍在处理，未自动重发。';
    token.cancel();
    _activeCancelToken = null;
    _turnGeneration += 1; // Late stream events belong to the abandoned turn.
    final turn = _activeTurn;
    final status = _activeStatus;
    if (turn != null) _rows.setContent(turn.assistantMessageId, message);
    status?.finish(errorMessage: message, outcome: TaskPhase.unknown);
    if (mounted) {
      setState(() {
        _busy = false;
        _currentAction = '';
        _activeTurn = null;
        _activeStatus = null;
      });
    }
  }

  Future<ChatOverlayStatus?> _beginChatTurn({
    required TaskEntrypoint origin,
    required String conversationId,
    required String userMessageId,
    required String assistantMessageId,
    required String text,
  }) async {
    // A replaced turn must never keep downloading into the old assistant row.
    _activeCancelToken?.cancel();
    _activeCancelToken = null;
    await FloatingTaskHub.instance.ensureStarted();
    final controller = FloatingTaskHub.instance.controller;
    if (controller == null || controller.current.isActive) return null;
    final turn = _ChatTurnContext(
      taskId: 'chat-${DateTime.now().microsecondsSinceEpoch}',
      origin: origin,
      conversationId: conversationId,
      userMessageId: userMessageId,
      assistantMessageId: assistantMessageId,
      generation: ++_turnGeneration,
    );
    final status = ChatOverlayStatus(
      controller: controller,
      taskId: turn.taskId,
      origin: origin,
      conversationId: conversationId,
      messageId: userMessageId,
    );
    status.start(text);
    if (status.identity == null) return null;
    _activeTurn = turn;
    _activeStatus = status;
    return status;
  }

  Future<void> _completeChatTurn(
    _ChatTurnContext turn,
    ChatOverlayStatus? status, {
    String? result,
    String? error,
    TaskPhase? outcome,
  }) async {
    if (error != null && error.isNotEmpty) {
      _rows.setContent(turn.assistantMessageId, '错误：$error');
    } else if (result != null) {
      _rows.setContent(turn.assistantMessageId, result);
    }
    await _saveConversation(conversationId: turn.conversationId);
    if (mounted && turn.generation == _turnGeneration) {
      setState(() {
        _busy = false;
        _currentAction = '';
        _activeTurn = null;
        _activeStatus = null;
      });
      final pending = _pendingSharedText;
      _pendingSharedText = '';
      if (pending.trim().isNotEmpty) _input.text = pending;
    }
    status?.finish(
      resultExcerpt: result,
      errorMessage: error,
      outcome: outcome,
    );
  }

  String get currentConversationId => _currentConvId;

  void _sendMessage() {
    final text = _input.text.trim();
    final hasAttachments = _pendingAttachments.isNotEmpty;
    if ((text.isEmpty && !hasAttachments) ||
        _busy ||
        _activeTurn != null ||
        _mainSendInFlight) {
      return;
    }
    _mainSendInFlight = true;
    final target = _chatTarget.value;
    final attachments = List<MessageAttachment>.of(_pendingAttachments);
    _reloadConfigThenSend(
      text.isEmpty ? '请查看附件' : text,
      target,
      attachments,
    ).whenComplete(() => _mainSendInFlight = false);
  }

  /// 中途插话（steer）：回合进行中把纠偏文本注入当前回合，走 /api/ai/chat/steer。
  /// 与桌面 host 同语义（下一个模型调用边界消费；模型调用进行中时后端 preempt）。
  /// 成功即清空输入框可继续输入；失败按 code 如实提示（不假装已生效）。
  Future<void> _sendSteer() async {
    final text = _input.text.trim();
    if (text.isEmpty) return;
    final sid = _activeTurn?.conversationId.isNotEmpty == true
        ? _activeTurn!.conversationId
        : _currentConvId.trim();
    if (sid.isEmpty) {
      _showError('无法插话', '当前回合没有共享会话 id：请等本轮结束后直接发送');
      return;
    }
    _input.clear();
    FocusScope.of(context).unfocus();
    Map<String, dynamic> res;
    try {
      res = await _api!.steer(text: text, sessionId: sid);
    } catch (e) {
      _showError('插话发送失败', e.toString());
      return;
    }
    if (res['success'] == true) {
      _appendSteerLine(text);
    } else {
      final code = (res['code'] ?? '').toString();
      final message = (res['message'] ?? '').toString();
      if (code == 'no_active_turn') {
        _showError('回合已结束', '这条消息可以直接重新发送');
      } else if (code == 'blocked') {
        _showError('插话被安全策略拦截', message.isEmpty ? '请调整措辞后重试' : message);
      } else {
        _showError('插话未送达', message.isEmpty ? '请稍后重试' : message);
      }
    }
  }

  /// 插话以 system 角色独立行显示在消息流（与桌面 timeline interjection 项同形）。
  /// system 角色不进上送后端的历史（_compactHistory 处过滤），只作界面记录。
  void _appendSteerLine(String text) {
    setState(() {
      _msgs.add(
        ChatMessage(
          id: 'steer-${DateTime.now().microsecondsSinceEpoch}',
          conversationId: _currentConvId,
          role: MessageRole.system,
          content: '↳ 插话：$text',
          timestamp: DateTime.now(),
        ),
      );
    });
  }

  Future<void> _reloadConfigThenSend(
    String text,
    String target,
    List<MessageAttachment> attachments,
  ) async {
    await _loadConfig();
    if (!mounted) return;
    final ChatDestination destination;
    try {
      destination = ChatDestinationResolver.resolve(_cfg!, target);
    } on ChatDestinationException catch (error) {
      _showError('无法发送', error.message);
      return;
    }
    await _dispatchSend(text, destination, attachments);
  }

  /// Driver events are rendered into the message pair created by [_dispatchSend].
  Future<void> _sendViaDriver(
    ChatDestination destination,
    String text,
    List<MessageAttachment> attachments,
    String placeholderId,
    _ChatTurnContext chatTurn,
    ChatOverlayStatus status,
  ) async {
    final cfg = _cfg!;
    final driverId = destination.targetId;
    final reg = AppDriverRegistry.instance.registryFor(
      cfg,
      ToolEngineHostClient(_driverToolEngine),
      api: _api,
    );
    final driverTurn = UserTurn(
      sessionId: _currentConvId,
      turnId: placeholderId,
      text: text,
      attachments: attachments.isEmpty
          ? null
          : attachments
                .map(
                  (a) => <String, Object?>{
                    'id': a.id,
                    'type': a.type.value,
                    'path': a.path,
                    'mimeType': a.mimeType,
                    'size': a.size,
                    'name': a.name,
                    'itemCount': a.itemCount,
                  },
                )
                .toList(growable: false),
    );
    await _consumeDriverEvents(
      reg,
      driverId,
      driverTurn,
      placeholderId,
      chatTurn,
      status,
    );
  }

  Future<void> _consumeDriverEvents(
    DriverRegistry reg,
    String driverId,
    UserTurn turn,
    String placeholderId,
    _ChatTurnContext chatTurn,
    ChatOverlayStatus status,
  ) async {
    final content = StringBuffer();
    String? driverError;
    var sawFinish = false;
    try {
      await for (final ev in reg.safeSend(driverId, turn)) {
        if (!mounted) return;
        switch (ev) {
          case DriverDelta():
            if (ev.kind == 'content') {
              content.write(ev.text);
              _rows.setContent(placeholderId, content.toString());
            }
          // reasoning 不画进气泡正文（思维链有专属 widget 时再接）。
          case DriverStatus():
            // 状态行走渲染层映射器（T16）：屏幕不自己拼 driver 状态文案。
            // 自己拼一次的代价是 driver 带来的 detail 在这一跳被丢掉——
            // 而降级提示（route_degraded）与每个 driver 的状态目标本来就写在
            // detail 里。映射器认不出的 code 走 default 原样出 detail。
            final line = driverStatusLine(ev).text;
            setState(() => _currentAction = line);
            status.modelRequest(stepNo: 1, hint: line);
          case DriverFailed():
            driverError = ev.error.toString();
            _rows.setContent(
              placeholderId,
              '本轮失败${ev.retryable ? '（可重试）' : ''}：$driverError',
            );
          case DriverFinished():
            sawFinish = true;
          default:
            break;
        }
        _scrollToBottom();
      }
    } catch (e) {
      driverError = '$e';
      _rows.setContent(placeholderId, '本轮失败：$e');
    } finally {
      final reply = content.toString();
      if (driverError != null) {
        await _completeChatTurn(chatTurn, status, error: driverError);
      } else if (sawFinish) {
        await _completeChatTurn(chatTurn, status, result: reply);
      } else {
        await _completeChatTurn(
          chatTurn,
          status,
          error: 'driver 流已结束，但没有收到明确完成信号',
          outcome: TaskPhase.unknown,
        );
      }
    }
  }

  /// Integration seam for Amoo's native-agent runner. Returning false keeps the
  /// existing OpenAI-compatible provider path; a runner must return true only
  /// after it has taken ownership of the turn.
  Future<bool> _tryDispatchAmooNativeAgent(
    String text,
    ChatDestination destination,
    List<MessageAttachment> attachments,
  ) async {
    if (!destination.isAmoo || _mode != AppMode.standalone) return false;
    final cfg = _cfg;
    final turn = _activeTurn;
    final status = _activeStatus;
    if (cfg == null ||
        !cfg.isAmooLocalProvider ||
        turn == null ||
        status == null) {
      return false;
    }

    final workDir = await FileService.getWorkDir();
    final workspacePath = (workDir['path'] ?? '').toString().trim();
    if (workspacePath.isEmpty) return false;
    final artifactRoot = await _amooArtifactRoot();
    if (artifactRoot == null) return false;
    final artifactDate = DateTime.now().toUtc().toIso8601String().substring(0, 10);

    final runner = AmooNativeTurnRunner(
      transport: _amooStreamClient.postChatCompletion,
      importer: AmooArtifactImporter(
        artifactRoot: Directory(artifactRoot),
        workspaceRoot: Directory('$artifactRoot/$artifactDate'),
      ),
    );
    final cancelToken = CancelToken();
    _activeCancelToken = cancelToken;
    final execLog = ExecutionLog(
      conversationId: turn.conversationId,
      userMessage: '',
    );

    try {
      final fileNotes = await _fileAttachmentNotes(attachments);
      final userText = fileNotes.isEmpty ? text : '$text\n\n$fileNotes';
      final history = _compactHistory(
        _msgs
            .where(
              (message) =>
                  message.id != turn.userMessageId &&
                  message.id != turn.assistantMessageId &&
                  message.content.isNotEmpty &&
                  // steer 行（system 角色）只作界面记录，不进后端历史
                  message.role != MessageRole.system,
            )
            .map(
              (message) => <String, dynamic>{
                'role': message.role == MessageRole.user ? 'user' : 'assistant',
                'content': chatHistoryContent(message),
              },
            )
            .toList(),
      );
      if (mounted) {
        setState(() => _currentAction = '$_assistantDisplayName 原生代理执行中');
      }
      status.modelRequest(stepNo: 1, hint: '$_assistantDisplayName 原生代理执行中');

      final result = await runner.run(
        baseUrl: destination.baseUrl,
        apiKey: '',
        model: destination.model,
        userText: userText,
        history: history,
        cancelToken: cancelToken,
        onTextDelta: (delta) {
          if (!mounted || turn.generation != _turnGeneration) return;
          _appendContent(turn.assistantMessageId, delta);
        },
        onTextReset: () {
          if (!mounted || turn.generation != _turnGeneration) return;
          _rows.setContent(turn.assistantMessageId, '');
          _scrollToBottom();
        },
        onNativeTools: (tools) {
          if (!mounted || turn.generation != _turnGeneration) return;
          final names = tools.map((tool) => tool.name).join('、');
          final action = names.isEmpty
              ? '$_assistantDisplayName 原生执行中'
              : '$_assistantDisplayName 原生工具：$names';
          setState(() => _currentAction = action);
          status.toolProgress(action);
        },
      );
      if (!mounted || turn.generation != _turnGeneration) return true;

      // Native tools only surface once history is quiescent, so there is no
      // per-call timing to show. The card reports the observed tool and the
      // group's outcome instead of inventing a duration.
      if (result.tools.isNotEmpty) {
        for (var i = 0; i < result.tools.length; i++) {
          final tool = result.tools[i];
          final name = tool.name;
          final label = 'Amoo 原生工具: $name';
          switch (tool.evidence.verdict) {
            case NativeToolVerdict.verified:
              _rows.toolCards.add(ToolCardData.success(
                index: i + 1,
                toolName: name,
                label: label,
                args: const {},
                output: tool.evidence.detail,
                durationMs: 0,
              ));
              break;
            case NativeToolVerdict.pending:
              _rows.toolCards.add(ToolCardData.pending(
                index: i + 1,
                toolName: name,
                label: label,
                args: const {},
                output: '待确认 · Amoo 声称已执行，未回执',
              ));
              break;
            case NativeToolVerdict.failed:
              _rows.toolCards.add(ToolCardData.failed(
                index: i + 1,
                toolName: name,
                label: label,
                args: const {},
                error: tool.evidence.detail,
                durationMs: 0,
              ));
              break;
          }
        }
        _rows.notifyToolCards();
        if (mounted) setState(() {});
      }

      final verified = result.artifacts.where((item) => item.verified).length;
      final unverified = result.artifacts.length - verified;
      final conflicts = result.artifacts.where((item) => item.conflict).length;
      // Native imports otherwise leave only a text note and execLog metadata, so
      // reopening the conversation shows "imported N files" with nothing to open.
      // Persist verified copies onto the assistant message through the same store
      // the generic tool loop uses; the fallback guard reads them from there too.
      final nativeArtifactAttachments = result.artifacts
          .where((item) => item.verified && item.absolutePath.isNotEmpty)
          .map(
            (item) => MessageAttachment(
              id: 'amoo_native:${item.sha256}:${item.relativePath}',
              type: AttachmentType.file,
              path: item.absolutePath,
              size: item.size,
              name: item.relativePath.split('/').last,
              sha256: item.sha256,
              sourceTool: 'amoo_native',
              origin: 'amoo_native',
              verified: true,
            ),
          )
          .toList();
      if (nativeArtifactAttachments.isNotEmpty) {
        _rows.addArtifacts(turn.assistantMessageId, nativeArtifactAttachments);
        try {
          await _deviceChannel.invokeMethod('scanMedia', {
            'paths': result.artifacts
                .where((item) => item.verified && item.absolutePath.isNotEmpty)
                .map((item) => item.absolutePath)
                .toList(),
            'mimes': result.artifacts
                .where((item) => item.verified && item.absolutePath.isNotEmpty)
                .map((item) => item.mime)
                .toList(),
          });
        } catch (_) {}
      }
      final artifactMetadata = result.artifacts
          .map(
            (item) => <String, dynamic>{
              'relative_path': item.relativePath,
              'size': item.size,
              'sha256': item.sha256,
              'mime': item.mime,
              'verified': item.verified,
              'conflict': item.conflict,
              if (item.error != null) 'error': item.error,
            },
          )
          .toList();
      final artifactStepIndex = execLog.addStep('amoo_native_artifacts', {
        'run_id': result.runId,
        'verdict': result.decision.verdict.name,
        'reason': result.decision.reason,
        'artifact_count': result.artifacts.length,
        'verified_count': verified,
        'unverified_count': unverified,
        'conflict_count': conflicts,
        'native_tools': result.tools.map((tool) => tool.name).toList(),
      });
      final artifactStep = execLog.steps[artifactStepIndex];
      if (unverified == 0) {
        artifactStep.complete(
          'artifact import recorded',
          extra: {'artifacts': artifactMetadata},
        );
      } else {
        artifactStep.fail(
          '$unverified artifact(s) unverified',
          extra: {'artifacts': artifactMetadata},
        );
      }

      final display = StringBuffer(result.text.trim());
      void appendNote(String note) {
        if (display.isNotEmpty) display.write('\n\n');
        display.write(note);
      }

      if (verified > 0) appendNote('已导入并验证 $verified 个文件。');
      if (unverified > 0) appendNote('有 $unverified 个工件未通过验证。');
      final verdict = result.transportUnknown
          ? TaskCompletionVerdict.unknown
          : result.decision.verdict;
      switch (verdict) {
        case TaskCompletionVerdict.done:
          execLog.finish('Amoo native turn done');
          _logExecution(execLog);
          await _completeChatTurn(
            turn,
            status,
            result: display.toString(),
            outcome: TaskPhase.done,
          );
        case TaskCompletionVerdict.failed:
          final failure = result.errorMessage ?? 'Amoo 原生执行失败';
          if (display.isNotEmpty) display.write('\n\n');
          display.write(failure);
          execLog.fail('Amoo native turn failed');
          _logExecution(execLog);
          await _completeChatTurn(
            turn,
            status,
            error: display.toString(),
            outcome: TaskPhase.error,
          );
        case TaskCompletionVerdict.incomplete:
          appendNote('任务尚未完成。');
          execLog.finish('Amoo native turn incomplete');
          _logExecution(execLog);
          await _completeChatTurn(
            turn,
            status,
            result: display.toString(),
            outcome: TaskPhase.unknown,
          );
        case TaskCompletionVerdict.unknown:
          appendNote(result.errorMessage ?? '执行结果未知，未自动重发。');
          execLog.finish('Amoo native turn unknown');
          _logExecution(execLog);
          await _completeChatTurn(
            turn,
            status,
            result: display.toString(),
            outcome: TaskPhase.unknown,
          );
      }
    } on AmooStreamException catch (error) {
      if (!mounted || turn.generation != _turnGeneration) return true;
      execLog.fail('Amoo native stream failure: unknown=${error.unknown}');
      _logExecution(execLog);
      await _completeChatTurn(
        turn,
        status,
        error: error.message,
        outcome: error.unknown ? TaskPhase.unknown : TaskPhase.error,
      );
    } on DioException catch (error) {
      if (!mounted || turn.generation != _turnGeneration) return true;
      execLog.fail('Amoo native transport error: ${error.type.name}');
      _logExecution(execLog);
      await _completeChatTurn(
        turn,
        status,
        error: '$_assistantDisplayName 原生执行连接异常，结果未知，未自动重发。',
        outcome: TaskPhase.unknown,
      );
    } catch (error, stackTrace) {
      if (!mounted || turn.generation != _turnGeneration) return true;
      _logger.recordError(
        code: ErrorCode.unknown,
        message: 'Amoo native execution exception',
        category: LogCategory.api,
        context: {
          'mode': _mode.name,
          'model': cfg.model,
          'error': error.toString(),
          'stack': stackTrace.toString(),
        },
        exception: error,
      );
      execLog.fail('Amoo native exception: ${error.runtimeType}');
      _logExecution(execLog);
      await _completeChatTurn(
        turn,
        status,
        error:
            '$_assistantDisplayName 原生执行异常，结果未知（${error.runtimeType}），未自动重发。',
        outcome: TaskPhase.unknown,
      );
    } finally {
      if (identical(_activeCancelToken, cancelToken)) {
        _activeCancelToken = null;
      }
    }
    return true;
  }

  /// The artifact root has one owner: the native writer. Asking it over the
  /// channel is what keeps the importer from silently reading a directory the
  /// writer never used. An unknown root means native execution cannot be
  /// verified, so the turn is not taken over.
  Future<String?> _amooArtifactRoot() async {
    try {
      final root = await _deviceChannel.invokeMethod<String>(
        'amooArtifactRoot',
      );
      final value = root?.trim() ?? '';
      return value.isEmpty ? null : value;
    } catch (_) {
      return null;
    }
  }

  Future<void> _dispatchSend(
    String text,
    ChatDestination destination,
    List<MessageAttachment> attachments,
  ) async {
    if (_mode == AppMode.remote && attachments.isNotEmpty) {
      _showError('附件发送需要独立模式', '请切换到独立模式后再发送附件。');
      return;
    }
    final isDriver = destination.kind == ChatDestinationKind.driver;
    if (destination.isAmoo) {
      // Amoo is local-only and never borrows family-vault or remote credentials.
      _mode = AppMode.standalone;
      _connStatus = null;
      _familyCredential = null;
      _familyProfileId = '';
    }
    if (!isDriver &&
        _mode == AppMode.remote &&
        WechatTaskScope.isFileTransferSendTask(text)) {
      _showError('请切换到独立模式', '微信文件传输助手发送由手机本地执行，远程模式暂不支持。');
      return;
    }
    DriverRegistry? driverRegistry;
    if (isDriver) {
      driverRegistry = AppDriverRegistry.instance.registryFor(
        _cfg!,
        ToolEngineHostClient(_driverToolEngine),
        api: _api,
      );
      if (!driverRegistry.enabledIds.contains(destination.targetId)) {
        _showError('${destination.targetId} 未出场', '它可能被设置禁用，或本机不支持');
        return;
      }
    }
    if (!destination.isAmoo) {
      _familyCredential = null;
      _familyProfileId = '';
      final familyRuntime = FamilyVaultRuntime.instance;
      final vaultStatus = await familyRuntime.status();
      _familyProfileId = vaultStatus.activeProfileId;

      // 远程模式：家庭 Profile 只允许发到已配对且 vault 解锁的可信节点。
      // 检查发生在写入用户气泡之前；失败不留下“已发送”的假象。
      if (_mode == AppMode.remote) {
        if (_api == null || !_api!.isConnected) {
          _showError('未连接到 khy-os 后端', '请先连接远程后端，或切换到独立模式');
          return;
        }
        if (_familyProfileId.isNotEmpty) {
          final connection = await _api!.loadConnection();
          final deviceId = connection?.deviceId ?? '';
          if (deviceId.isEmpty) {
            _showError('可信节点未连接', '配对内容缺少 deviceId；请重新配对支持家庭保险库的可信节点。');
            return;
          }
          final client = FamilyVaultSyncClient(
            baseUrl: connection!.apiBaseUrl,
            token: connection.accessToken ?? '',
            deviceId: familyRuntime.store.deviceId,
          );
          familyRuntime.configureRemote(
            client: client,
            gate: RemoteVaultGate(
              probe: HttpRemoteVaultStatusProbe(client),
              isTrustedDevice: (candidate) => candidate == deviceId,
            ),
          );
          try {
            await familyRuntime.assertRemoteNodeReady(deviceId);
          } on RemoteVaultReadyException catch (error) {
            _showError('远程家庭保险库不可用', error.message);
            return;
          } catch (_) {
            _showError('远程家庭保险库不可用', '可信节点未连接');
            return;
          }
        } else if (resolveSendMode(remote: true, model: _cfg?.model) ==
            ZenSendMode.standalone) {
          _mode = AppMode.standalone;
          _connStatus = null;
          _addSystemMsg('已切到独立模式：Zen 免费档由手机直连（出口 IP = 本机）。');
        }
      }
      if (_mode == AppMode.standalone) {
        if (_familyProfileId.isNotEmpty) {
          try {
            _familyCredential = await familyRuntime
                .resolveStandaloneCredential();
          } on FamilyVaultException catch (error) {
            _showError('家庭保险库不可用', error.message);
            return;
          } catch (_) {
            _showError('家庭保险库不可用', '请先解锁家庭保险库并绑定可用 Key。');
            return;
          }
          if (_familyCredential!.endpoint.isEmpty ||
              _familyCredential!.model.isEmpty) {
            _showError('家庭 Profile 未配置完整', '请设置 Endpoint 与默认模型。');
            return;
          }
        } else if (_cfg == null || !_cfg!.isConfigured) {
          _showError('API 未配置', '请先到设置页选择提供商和模型');
          return;
        }
      }
    }

    // 第一次发送前定下会话 id：'default' 是所有新装 App 共用的占位值，拿它
    // 落盘会让两台设备的第一个对话挤进同一个共享会话。
    if (_currentConvId == 'default') {
      _currentConvId = 'conv_${DateTime.now().millisecondsSinceEpoch}';
    }
    _updateTitleFromFirstMessage(text);
    // 用户消息 + 空 assistant 占位合并成一次 setState。原来是两次（中间还夹着
    // 一次 _scrollToBottom），同帧两次全屏重建没有任何收益；而且旧写法里第二次
    // setState 之后没有再贴底，刚追加的占位符可能落在视口外。
    final source = destination.isAmoo
        ? 'amoo'
        : isDriver
        ? destination.targetId
        : 'model';
    final userTimestamp = DateTime.now();
    final userMsg = ChatMessage(
      id: userTimestamp.millisecondsSinceEpoch.toString(),
      conversationId: _currentConvId,
      role: MessageRole.user,
      content: text,
      timestamp: userTimestamp,
      source: source,
      attachments: attachments.isEmpty ? null : attachments,
    );
    final aid = 'a_${DateTime.now().millisecondsSinceEpoch}';
    final placeholder = ChatMessage(
      id: aid,
      conversationId: _currentConvId,
      role: MessageRole.assistant,
      content: '',
      timestamp: DateTime.now(),
      source: source,
    );
    setState(() {
      _msgs.add(userMsg);
      _rows.clearToolCards();
      _currentAction = isDriver ? '等待 ${destination.targetId} 回复' : '';
      _busy = true;
      _msgs.add(placeholder);
      _pendingAttachments.clear();
    });
    _input.clear();
    _scrollToBottom();

    final status = await _beginChatTurn(
      origin: isDriver
          ? TaskEntrypoint.driver
          : (_mode == AppMode.remote
                ? TaskEntrypoint.remote
                : TaskEntrypoint.chat),
      conversationId: _currentConvId,
      userMessageId: userMsg.id,
      assistantMessageId: aid,
      text: text,
    );
    final turn = _activeTurn;
    if (status == null || turn == null) {
      _rows.setContent(aid, '错误：已有任务正在执行，请等待完成');
      if (mounted) setState(() => _busy = false);
      await _saveConversation();
      return;
    }
    if (destination.isAmoo &&
        await _tryDispatchAmooNativeAgent(text, destination, attachments)) {
      return;
    }
    if (isDriver) {
      _sendViaDriver(destination, text, attachments, aid, turn, status);
    } else if (_mode == AppMode.remote) {
      _sendRemote(text, aid, turn, status);
    } else {
      _sendWithAgentLoop(aid, text, attachments, turn, status, destination);
    }
  }

  Future<String> _projectAttachmentSummary(MessageAttachment attachment) async {
    final root = Directory(attachment.path);
    if (!await root.exists()) {
      return '项目文件夹「${attachment.name ?? 'project'}」不存在：${attachment.path}';
    }
    final lines = <String>[];
    var files = 0;
    var bytes = 0;
    try {
      await for (final entity in root.list(
        recursive: true,
        followLinks: false,
      )) {
        if (entity is File) {
          files++;
          bytes += await entity.length();
          if (lines.length < 200) {
            final relative = entity.path
                .substring(root.path.length)
                .replaceAll('\\', '/');
            lines.add(
              relative.startsWith('/') ? relative.substring(1) : relative,
            );
          }
        }
      }
    } catch (_) {
      return '项目文件夹「${attachment.name ?? 'project'}」读取不完整：${attachment.path}';
    }
    final buffer = StringBuffer();
    buffer.writeln(
      '项目文件夹「${attachment.name ?? 'project'}」：$files 个文件，$bytes bytes，根目录：${attachment.path}',
    );
    if (lines.isNotEmpty) buffer.writeln('目录预览：\n${lines.join('\n')}');
    if (files > lines.length) buffer.writeln('[仅展示前 ${lines.length} 个文件]');
    return buffer.toString();
  }

  Future<String> _fileAttachmentNotes(
    List<MessageAttachment> attachments,
  ) async {
    final notes = <String>[];
    for (final attachment in attachments) {
      if (attachment.type == AttachmentType.image) continue;
      final name = attachment.name?.isNotEmpty == true
          ? attachment.name!
          : attachment.path.split(RegExp(r'[\\/]')).last;
      final mime = attachment.mimeType ?? 'application/octet-stream';
      final size = attachment.size ?? 0;
      if (attachment.type == AttachmentType.project) {
        notes.add(await _projectAttachmentSummary(attachment));
        continue;
      }
      if (attachment.type == AttachmentType.archive) {
        notes.add('压缩包「$name」：$mime，$size bytes，路径：${attachment.path}；未自动解压。');
        continue;
      }
      final textLike =
          mime.startsWith('text/') ||
          const {
            '.txt',
            '.md',
            '.json',
            '.csv',
            '.log',
            '.xml',
            '.yaml',
            '.yml',
          }.contains(
            name.contains('.')
                ? name.substring(name.lastIndexOf('.')).toLowerCase()
                : '',
          );
      if (textLike && size > 0 && size <= 64 * 1024) {
        try {
          final text = await File(attachment.path).readAsString();
          notes.add('附件「$name」文本：\n$text');
        } catch (_) {
          notes.add('附件「$name」无法读取文本；文件：${attachment.path}');
        }
      } else {
        notes.add(
          '附件「$name」：${attachment.type.label}，$mime，$size bytes，路径：${attachment.path}',
        );
      }
    }
    final joined = notes.join('\n\n');
    return joined.length <= 20000
        ? joined
        : '${joined.substring(0, 20000)}\n[附件文本已截断]';
  }

  Future<void> _sendWithAgentLoop(
    String id,
    String userText,
    List<MessageAttachment> attachments,
    _ChatTurnContext turn,
    ChatOverlayStatus overlay,
    ChatDestination destination,
  ) async {
    final wechatScoped = WechatTaskScope.isFileTransferSendTask(userText);
    final quotedWechatBody = wechatScoped
        ? WechatTaskScope.extractQuotedBody(userText)
        : null;
    final activeEngine = wechatScoped ? _wechatScopedEngine : _toolEngine;
    final familyCredential = _familyCredential;
    final requestConfig = destination.isAmoo
        ? _cfg!.copyWith(
            baseUrl: destination.baseUrl,
            apiKey: '',
            model: destination.model,
          )
        : familyCredential == null
        ? _cfg!
        : _cfg!.copyWith(
            baseUrl: familyCredential.endpoint,
            model: familyCredential.model,
          );
    // The transport resolves the native bearer only for the exact Amoo URL.
    // A user-entered key is never inherited by the Amoo provider destination.
    final requestKey = destination.isAmoo
        ? ''
        : familyCredential?.secret ?? _cfg!.effectiveApiKey;
    final execLog = ExecutionLog(
      conversationId: _currentConvId,
      userMessage: userText,
    );
    _activeExecutionLog = execLog;
    CancelToken? turnCancelToken;
    var wechatTaskAcquired = false;
    if (wechatScoped && !_wechatSender.beginTask()) {
      _rows.setContent(id, '错误：已有微信发送任务正在执行，请勿重复调用');
      await _completeChatTurn(turn, overlay, error: '已有微信发送任务正在执行，请勿重复调用');
      return;
    }
    if (wechatScoped) wechatTaskAcquired = true;

    try {
      final fileNotes = await _fileAttachmentNotes(attachments);
      ChatMessage? currentUser;
      for (final message in _msgs.reversed) {
        if (message.role == MessageRole.user) {
          currentUser = message;
          break;
        }
      }
      final h = await Future.wait(
        _msgs.where((m) => m.content.isNotEmpty && m.id != id).map((m) async {
          var content = chatHistoryContent(m);
          if (fileNotes.isNotEmpty && currentUser?.id == m.id) {
            content = '$content\n\n$fileNotes';
          }
          final images = m.imageAttachments;
          final wireContent = _mode == AppMode.standalone && images.isNotEmpty
              ? await buildMultimodalUserContent(content, images)
              : content;
          return <String, dynamic>{
            'role': m.role == MessageRole.user ? 'user' : 'assistant',
            'content': wireContent,
          };
        }),
      );
      // 系统提示分三段拼：身份 → 项目画像 → 技能与协议。
      //
      // 画像只在**用户没自己写系统提示**时才接。用户写了就整段照用，不把画像偷偷
      // 续在后面——那会让他写的"只准用中文"变成一句假话。PC 侧
      // stepneoCloud/agentLoop.js 是同一条规则，两边必须一致。
      //
      // 画像带上了这个对话绑定的工作目录：不带上，模型就只知道"能操作手机"，
      // 不知道自己在维护 khy-os、也不知道文件会落到哪——那种 agent 下次就可能
      // 自动 commit 或把密钥写进源码，不是它坏，是没人告诉它不许。
      final blocks = <String>[];
      if (requestConfig.systemPrompt.isNotEmpty) {
        blocks.add(requestConfig.systemPrompt);
      } else {
        blocks.add(
          '你是 khy-os AI 助手，运行在用户的 Android 手机上。'
          '你可以帮用户打开应用、管理剪贴板、计算数学表达式、执行无障碍操作等。'
          '使用工具完成用户请求。',
        );
        blocks.add(
          ProjectProfileText.section(workspaceRoot: _currentWorkspaceRoot),
        );
      }
      blocks.add(projectPromptSection());
      if (wechatScoped) {
        blocks.add(
          '当前是微信文件传输助手发送任务。只允许调用 '
          'wechat_send_file_transfer。message 必须是用户请求中连续出现的精确正文，'
          '不得改写、删减空格或标点，也不要添加解释。'
          '${quotedWechatBody == null ? '' : '用户引号中的正文是：\n$quotedWechatBody\n'}\n'
          '禁止使用 shell、amoo_ask 或任何分步无障碍工具。',
        );
      } else {
        blocks.add(_buildSkillsSummary());
      }
      blocks.add(ToolProtocol.textProtocolInstructions);
      final sysPrompt = blocks.where((b) => b.trim().isNotEmpty).join('\n\n');
      final tools = toolSchemasForDestination(
        activeEngine,
        isAmoo: destination.isAmoo,
      );
      final dio = Dio(
        BaseOptions(
          connectTimeout: const Duration(seconds: 30),
          receiveTimeout: const Duration(minutes: 5),
        ),
      );
      _uiTransportOverride = (body) async {
        if (destination.isAmoo) {
          final cancel = turnCancelToken ??= CancelToken();
          _activeCancelToken = cancel;
          return _amooStreamClient.postChatCompletion(
            baseUrl: requestConfig.baseUrl,
            apiKey: requestKey,
            body: body,
            cancelToken: cancel,
          );
        }
        return ZenGate.postChatCompletion(
          dio: dio,
          baseUrl: requestConfig.baseUrl,
          apiKey: requestKey,
          body: body,
        );
      };

      final messages = <Map<String, dynamic>>[
        {'role': 'system', 'content': sysPrompt},
        ..._compactHistory(h),
      ];

      // 免费档模型指到非官方根时直接说清，不发一条注定被拒的请求。
      final endpointProblem = freeModelEndpointProblem(
        requestConfig.baseUrl,
        requestConfig.model,
      );
      if (endpointProblem != null) {
        await _completeChatTurn(turn, overlay, error: endpointProblem);
        return;
      }
      if (destination.isAmoo) {
        turnCancelToken = CancelToken();
        _activeCancelToken = turnCancelToken;
      }

      Future<void> finishWechatTask({
        required bool success,
        required String message,
      }) async {
        if (success) {
          execLog.finish(message);
        } else {
          execLog.fail(message);
        }
        _logExecution(execLog);
        await _completeChatTurn(
          turn,
          overlay,
          result: success ? message : null,
          error: success ? null : message,
        );
      }

      final health = AgentRunHealth();
      var promptTokens = 0;

      for (var loop = 0; ; loop++) {
        if (loop > 0) {
          final stop = health.check(promptTokens: promptTokens);
          if (stop != null) {
            execLog.fail(stop.message);
            _logExecution(execLog);
            await _completeChatTurn(
              turn,
              overlay,
              error: stop.message,
              outcome: TaskPhase.unknown,
            );
            return;
          }
        }
        _currentAction = loop == 0 ? '分析请求' : '继续执行 (第 ${loop + 1} 步)';
        overlay.modelRequest(stepNo: loop + 1);
        if (mounted) setState(() {});
        final requestData = {
          'model': requestConfig.model,
          'messages': messages,
          'temperature': 0.7,
          'max_tokens': 4096,
        };
        if (tools.isNotEmpty) requestData['tools'] = tools;

        final data = destination.isAmoo
            ? await _amooStreamClient.postChatCompletion(
                baseUrl: requestConfig.baseUrl,
                apiKey: requestKey,
                body: requestData,
                cancelToken: turnCancelToken!,
                onEvent: (event) {
                  if (event['type'] == 'chunk' || event['choices'] is List) {
                    final choices = event['choices'];
                    final delta = choices is List && choices.isNotEmpty
                        ? choices.first['delta']
                        : null;
                    if (delta is Map) {
                      final contentDelta = delta['content'];
                      if (contentDelta is String && contentDelta.isNotEmpty) {
                        _rows.appendContent(id, contentDelta);
                      }
                      final thought =
                          delta['reasoning_content'] ?? delta['reasoning'];
                      if (thought is String && thought.isNotEmpty) {
                        _rows.appendReasoning(id, thought);
                      }
                    }
                  }
                },
              )
            : await ZenGate.postChatCompletion(
                dio: dio,
                baseUrl: requestConfig.baseUrl,
                apiKey: requestKey,
                body: requestData,
              );

        final choice = data['choices']?[0];
        final msg = choice?['message'];
        final usageRaw = data['usage'];
        if (usageRaw is Map) {
          final prompt = usageRaw['prompt_tokens'] ?? usageRaw['promptTokens'];
          final completion =
              usageRaw['completion_tokens'] ?? usageRaw['completionTokens'];
          final total = usageRaw['total_tokens'] ?? usageRaw['totalTokens'];
          if (prompt is num && completion is num && total is num) {
            promptTokens = prompt.toInt();
            _rows.patch(
              id,
              (message) => message.copyWith(
                usage: TokenUsage(
                  promptTokens: prompt.toInt(),
                  completionTokens: completion.toInt(),
                  totalTokens: total.toInt(),
                ),
              ),
            );
          }
        }
        final rawContent = (msg?['content'] ?? '').toString();
        // 兼容层要求「无工具时返回 {"content":"…"}」，个别模型把这层 JSON
        // 原样吐进正文，界面上就是一串转义引号。这里只拆整段恰好是
        // {"content":"…"} 的外壳，并把已流式显示的原文换掉。
        final content = ToolProtocol.unwrapContentEnvelope(rawContent);
        if (content != rawContent) {
          _setContent(id, content);
        }
        final nativeToolCalls = msg?['tool_calls'] as List?;

        // 本地（非流式）分支的思维链来源：reasoning_content / reasoning。
        // 原来只读 content，这一段被静默丢弃——DeepSeek / GLM 这类模型默认就吐。
        // 走整段替换而不是累加：非流式一次拿完，没有增量可言。
        final reasoningRaw = msg?['reasoning_content'] ?? msg?['reasoning'];
        if (reasoningRaw != null) {
          _rows.setReasoning(id, reasoningRaw.toString());
          overlay.modelRequest(stepNo: loop + 1, hint: reasoningRaw.toString());
        }

        // 检测是否需要文本协议（模型不支持原生 function calling）
        final useTextProtocol = ToolProtocol.needsTextProtocol(
          requestConfig.model,
        );

        List<ParsedToolCall> toolCalls;
        if (nativeToolCalls != null && nativeToolCalls.isNotEmpty) {
          // 原生 function calling
          toolCalls = nativeToolCalls.map((tc) {
            final fn = tc['function'] ?? {};
            final argsStr = fn['arguments'] ?? '{}';
            Map<String, dynamic> args;
            try {
              args = jsonDecode(argsStr) as Map<String, dynamic>;
            } catch (_) {
              args = {};
            }
            return ParsedToolCall(name: fn['name'] ?? '', args: args);
          }).toList();

          messages.add({
            'role': 'assistant',
            'content': content,
            'tool_calls': nativeToolCalls,
          });
        } else if (useTextProtocol && ToolProtocol.hasToolCall(content)) {
          // 文本协议：解析 [TOOL_CALL:...] 标记
          toolCalls = ToolProtocol.parse(content);
          final cleanContent = ToolProtocol.stripToolCalls(content);
          messages.add({'role': 'assistant', 'content': cleanContent});
          _setContent(id, cleanContent);
        } else {
          // 无工具调用 → 结束
          if (wechatScoped) {
            await finishWechatTask(
              success: false,
              message: '模型未执行微信发送工具，任务未完成',
            );
            return;
          }
          if (content.isNotEmpty) {
            final finalContent = ToolProtocol.stripToolCalls(content);
            if (destination.isAmoo) {
              // Amoo normally owns the turn through the native runner; this path
              // is only reached when it declined (e.g. no workspace root). A
              // plain reply must not become done without the same evidence bar.
              final decision = decideTaskCompletion(
                userText: userText,
                reply: finalContent,
                evidence: TaskCompletionEvidence(
                  resolvedToolCalls: execLog.steps.length,
                  successfulToolCalls: execLog.successCount,
                  verifiedArtifacts: _msgs
                      .where((message) => message.id == id)
                      .expand(
                        (message) =>
                            message.artifacts ?? const <MessageAttachment>[],
                      )
                      .where((artifact) => artifact.verified == true)
                      .length,
                  explicitFailure:
                      execLog.failCount > 0 && execLog.successCount == 0,
                ),
              );
              if (decision.verdict != TaskCompletionVerdict.done) {
                final failed = decision.verdict == TaskCompletionVerdict.failed;
                final text = failed ? finalContent : '$finalContent\n\n任务尚未完成。';
                execLog.finish(
                  'Amoo fallback verdict=${decision.verdict.name}',
                );
                _logExecution(execLog);
                await _completeChatTurn(
                  turn,
                  overlay,
                  result: failed ? null : text,
                  error: failed ? text : null,
                  outcome: failed ? TaskPhase.error : TaskPhase.unknown,
                );
                return;
              }
            }
            execLog.finish(finalContent);
            _logExecution(execLog);
            await _completeChatTurn(turn, overlay, result: finalContent);
          } else {
            execLog.fail('模型未返回内容');
            _logExecution(execLog);
            await _completeChatTurn(turn, overlay, error: '模型未返回内容');
          }
          return;
        }

        if (wechatScoped &&
            (toolCalls.length != 1 ||
                toolCalls.single.name != 'wechat_send_file_transfer')) {
          await finishWechatTask(
            success: false,
            message: '微信发送任务只能调用 wechat_send_file_transfer',
          );
          return;
        }
        if (wechatScoped) {
          final body = toolCalls.single.args['message'];
          if (body is! String ||
              !WechatTaskScope.isExactBodySubstring(body, userText)) {
            await finishWechatTask(
              success: false,
              message: '消息正文不是用户原文的精确片段，已阻止发送；请重试',
            );
            return;
          }
        }

        if (content.isEmpty && toolCalls.isNotEmpty) {
          _setContent(id, '正在执行工具...');
        }

        final contextStop = health.check(promptTokens: promptTokens);
        if (contextStop != null) {
          execLog.fail(contextStop.message);
          _logExecution(execLog);
          await _completeChatTurn(
            turn,
            overlay,
            error: contextStop.message,
            outcome: TaskPhase.unknown,
          );
          return;
        }
        var verifiedProgress = false;
        final failedSignatures = <String>[];

        for (final tc in toolCalls) {
          final toolName = tc.name;
          final args = tc.args;
          final label = _getToolLabel(toolName, args);

          // ── 记录执行步骤 ──
          final stepIdx = execLog.addStep(toolName, args);
          final step = execLog.steps[stepIdx];
          step.start();

          // ── 创建卡片（running 状态）──
          final cardData = ToolCardData.running(
            index: step.index,
            toolName: toolName,
            label: label,
            args: args,
          );
          _rows.toolCards.add(cardData);
          _setContent(id, '$content\n\n$label');
          _currentAction = label;
          // 卡数 0→1：itemCount 变了，ListView 必须整屏重建一次才多得出这一格。
          // 同一组内后续的更新走 notifier 局部重建（见下面 _notifyToolCards）。
          _rows.notifyToolCards();
          if (mounted) setState(() {});

          // 执行工具（危险命令需用户批准）
          ToolResult result;
          final toolRegistered = activeEngine.getTool(toolName) != null;
          if (toolRegistered && await _needsApproval(toolName, args)) {
            if (toolName == 'wechat_send_file_transfer') {
              overlay.approvalWaiting(toolName: toolName, target: '文件传输助手');
            }
            final approved = await _showApprovalDialog(toolName, args, label);
            if (toolName == 'wechat_send_file_transfer') {
              overlay.approvalResolved();
            }
            if (!approved) {
              result = ToolResult.fail('用户拒绝了该操作');
              failedSignatures.add('$toolName:${jsonEncode(args)}');
              _rows.toolCards.last = ToolCardData.failed(
                index: step.index,
                toolName: toolName,
                label: label,
                args: args,
                error: '用户拒绝',
                durationMs: 0,
              );
              _rows.notifyToolCards();
              overlay.toolFinished(
                stepNo: loop + 1,
                toolName: toolName,
                success: false,
                output: '用户拒绝',
              );
              if (wechatScoped) {
                await finishWechatTask(success: false, message: '用户拒绝发送微信消息');
                return;
              }
              _feedBack(messages, toolName, result, useTextProtocol);
              continue;
            }
            // auto 档的"记住"只在这里生效，而且只记**批准过**的。
            // 拒绝不记：用户这次不想让它跑，不等于下次也不想问。
            // 参数绑定型操作不记：批准必须绑定这一次的精确正文/查询。
            if (!_requiresInvocationApproval(toolName)) {
              _approvedThisSession.add(toolName);
            }
          }
          final startT = DateTime.now();
          overlay.toolStarted(stepNo: loop + 1, toolName: toolName, args: args);
          result = await activeEngine.execute(toolName, args);
          final elapsed = DateTime.now().difference(startT).inMilliseconds;

          // 记录结果（用户可见路径翻译为中文；喂回 LLM 的 _feedBack 保持原文）
          if (result.success) {
            step.complete(result.output);
          } else {
            step.fail(translateError(result.output));
          }
          final producedArtifacts = toolArtifactsFromMetadata(result.metadata);
          if (result.success && producedArtifacts.isNotEmpty) {
            _rows.addArtifacts(id, producedArtifacts);
          }

          // ── 更新卡片（completed 状态）──
          final updatedCard = result.success
              ? ToolCardData.success(
                  index: step.index,
                  toolName: toolName,
                  label: label,
                  args: args,
                  output: result.output,
                  durationMs: elapsed,
                  diff: WriteDiffBuilder.fromMetadata(result.metadata),
                )
              : ToolCardData.failed(
                  index: step.index,
                  toolName: toolName,
                  label: label,
                  args: args,
                  error: translateError(result.output),
                  durationMs: elapsed,
                );
          _rows.toolCards.last = updatedCard;
          // 卡数没变（running → success/failed 是原地替换），只有工具卡那一组
          // 要重画：不再整屏 setState。这是每个工具步骤第二次全屏重建的收敛点。
          _rows.notifyToolCards();

          // 更新消息内容
          // 喂回 LLM。走 ToolVerdictFactory：核对结论追加在结果后面，
          // 模型没法把一次失败读成一次成功。五处回喂点都用它，理由见
          // tool_verdict.dart 的库注释。
          final verdict = ToolVerdictFactory.of(toolName, result);
          if (result.success && verdict.verdict != CheckVerdict.contradicted) {
            verifiedProgress = true;
          } else {
            failedSignatures.add('$toolName:${jsonEncode(args)}');
          }
          overlay.toolFinished(
            stepNo: loop + 1,
            toolName: toolName,
            success: result.success,
            output: result.success
                ? result.output
                : translateError(result.output),
          );
          if (wechatScoped) {
            final verified =
                result.success && result.metadata?['state'] == 'verified';
            await finishWechatTask(
              success: verified,
              message: verified
                  ? '已向微信“文件传输助手”发送并验证：${args['message']}'
                  : result.output,
            );
            return;
          }
          _setContent(id, '$content\n\n${verdict.userLabel}: $label');
          messages.add(
            ToolVerdictFactory.toolMessage(
              tool: toolName,
              result: result,
              useTextProtocol: useTextProtocol,
              callId: '${DateTime.now().millisecondsSinceEpoch}',
            ),
          );
        }
        health.recordRound(
          verifiedProgress: verifiedProgress,
          failedSignatures: failedSignatures,
        );
      }
    } on AmooStreamException catch (e) {
      if (!mounted || turn.generation != _turnGeneration) return;
      execLog.fail(e.message);
      _logExecution(execLog);
      await _completeChatTurn(
        turn,
        overlay,
        error: e.message,
        outcome: e.unknown ? TaskPhase.unknown : null,
      );
    } on DioException catch (e) {
      if (!mounted || turn.generation != _turnGeneration) return;
      final message = familyCredential != null
          ? '家庭 Key 请求失败，请检查网络或 Profile 配置'
          : _handleDioErr(e);
      execLog.fail(familyCredential != null ? '网络错误' : '网络错误: ${e.message}');
      _logExecution(execLog);
      await _completeChatTurn(turn, overlay, error: message);
    } catch (e) {
      if (!mounted || turn.generation != _turnGeneration) return;
      if (familyCredential == null) {
        _logger.recordError(
          code: ErrorCode.unknown,
          message: '对话异常',
          category: LogCategory.api,
          context: {'mode': _mode.name, 'model': _cfg?.model ?? ''},
          exception: e,
        );
      }
      execLog.fail(familyCredential == null ? '异常: $e' : '家庭 Key 请求异常');
      _logExecution(execLog);
      await _completeChatTurn(
        turn,
        overlay,
        error: familyCredential == null ? '发生错误：$e' : '家庭 Key 请求失败',
      );
    } finally {
      if (identical(_activeExecutionLog, execLog)) {
        _activeExecutionLog = null;
        _uiTransportOverride = null;
      }
      if (turnCancelToken != null &&
          identical(_activeCancelToken, turnCancelToken)) {
        _activeCancelToken = null;
      }
      if (wechatScoped && wechatTaskAcquired) {
        _wechatSender.endTask();
      }
      _familyCredential = null;
      if (mounted && _activeTurn?.generation == turn.generation) {
        setState(() {
          _busy = false;
          _currentAction = '';
        });
      }
      // 远程模式：上报执行日志到 khy-os 后端
      if (_mode == AppMode.remote && _api != null) {
        _reportToBackend(execLog);
      }
    }
  }

  /// 记录执行日志
  void _logExecution(ExecutionLog log) {
    _logger.i(LogCategory.api, '执行完成', details: log.toJson());
    // 写入本地日志文件
    _logger.log(
      LogLevel.info,
      LogCategory.api,
      '工具执行日志',
      details: {
        'conversation': log.conversationId,
        'steps': log.steps.length,
        'success': log.successCount,
        'failed': log.failCount,
        'total_ms': log.totalDurationMs,
        'summary': log.toText(),
      },
    );
  }

  /// 上报到 khy-os 后端
  Future<void> _reportToBackend(ExecutionLog log) async {
    if (_api == null) return;
    try {
      await _api!.reportExecution(log.toJson());
      _logger.i(LogCategory.api, '执行日志已上报到 khy-os 后端');
    } catch (e) {
      _logger.w(LogCategory.api, '上报失败（不影响本地执行）', error: e);
    }
  }

  /// 远程模式：通过 khy-os 后端发送消息
  Future<void> _sendRemote(
    String text,
    String id,
    _ChatTurnContext turn,
    ChatOverlayStatus status,
  ) async {
    var conversationId = turn.conversationId;
    var sawDone = false;
    String? remoteError;
    try {
      final h = _msgs
          .where((m) => m.content.isNotEmpty && m.id != id)
          .map(
            (m) => {
              'role': m.role == MessageRole.user ? 'user' : 'assistant',
              'content': chatHistoryContent(m),
            },
          )
          .toList();
      // 最后一条就是刚发出去的这句。后端会自己把本轮问题追加给模型，
      // 再带一份过去等于让模型把同一个问题读两遍。
      if (h.isNotEmpty &&
          h.last['role'] == 'user' &&
          h.last['content'] == '[Provider] $text') {
        h.removeLast();
      }

      final syncOn = _effectiveSyncEnabled;
      await for (final ev in _api!.streamChat(
        question: text,
        history: h,
        profileId: _familyProfileId.isEmpty ? null : _familyProfileId,
        // 关掉同步就不报 sessionId。后端只对报了 id 的调用方写共享会话，
        // 不报即"只存本机"——这个开关只能由客户端表达，服务端没有对端开关。
        sessionId: syncOn ? conversationId : null,
      )) {
        final t = ev['type'];
        if (t == 'start' || t == 'done') {
          // 以后端回显为准：它才是真正落进共享会话的那个 id。
          final sid = ev['sessionId'];
          if (sid is String && sid.isNotEmpty) {
            conversationId = sid;
            status.remapConversation(sid);
            if (_activeTurn?.generation == turn.generation) {
              _activeTurn = turn.remapConversation(sid);
              _currentConvId = sid;
            }
          }
        }
        if (t == 'chunk') {
          _appendContent(id, (ev['content'] ?? '').toString());
        } else if (t == 'thinking_content') {
          // 后端早就把网关的 thinking chunk 转成这个事件下发（routes/ai.js 的
          // thinking 分支），Dart 侧原来只认 chunk/done/error，它落在无形。
          _rows.appendReasoning(id, (ev['text'] ?? '').toString());
        } else if (t == 'blocks') {
          // 流式结构化块：done 信封定案前的已收块。msg_id 缺席的块事件无从
          // 归属，丢弃不猜。
          final mid = ev['msg_id'];
          final rawBlocks = ev['blocks'];
          if (mid is String && mid.isNotEmpty && rawBlocks is List) {
            final blockTurn = _envelopeBuffer.absorbBlocks(
              msgId: mid,
              rawBlocks: List<Object?>.from(rawBlocks),
              localId: id,
            );
            if (blockTurn != null) {
              if (!_structuredTurns.containsKey(id)) {
                setState(() => _structuredTurns[id] = blockTurn);
              }
              _rows.setContent(id, blockTurn.plainProjection());
              _scrollToBottom();
            }
          }
        } else if (t == 'done') {
          sawDone = true;
          final c = ev['content'];
          if (c != null) {
            final text = c.toString();
            final reply = StructuredReply.tryParseText(text);
            if (reply == null) {
              // 流式块开过轮但 done 是纯文本：把正文按 L3 落进同一轮收场，
              // 不留悬挂转圈；没开过轮就是普通旧路径。
              final open = _structuredTurns[id];
              if (open != null && open.state == TurnState.receiving) {
                open.applyPlan(
                  RenderPlan(
                    EnvelopeTier.l3Plain,
                    structured: false,
                    text: text,
                  ),
                );
                _rows.setContent(id, open.plainProjection());
              } else {
                _setContent(id, text);
              }
            } else if (!_applyStructuredReply(id, reply)) {
              // 同一 msg_id 只渲染一次：重放投递不产生第二个气泡，本次的
              // 占位行摘掉，首次渲染的那个气泡保持原样。
              setState(() {
                _msgs.removeWhere((m) => m.id == id);
                _structuredTurns.remove(id);
              });
            }
          }
        } else if (t == 'sync') {
          // 落盘发生在 done 之后，所以结果单独回一条。`done` 里回显的
          // sessionId 只证明 id 合法，不证明写进去了——界面只认这一条。
          if (syncOn) {
            _currentSyncState = ev['persisted'] == true
                ? ConversationSync.stateSynced
                : ConversationSync.stateFailed;
          }
        } else if (t == 'error') {
          if (syncOn) _currentSyncState = ConversationSync.stateFailed;
          remoteError = (ev['message'] ?? '远程请求失败').toString();
          // 结构化轮已开：保已收块 + failed 状态行（A 阶段 T5），失败行的
          // 措辞归 EnvelopeTurn，这里不代答。旧路径行为不变。
          if (!_envelopeBuffer.failByLocalId(id, remoteError)) {
            _rows.setContent(id, '错误：$remoteError');
          }
          return;
        }
      }
    } catch (e) {
      _logger.e(LogCategory.api, '远程请求失败', error: e);
      // 这一轮根本没到电脑，别让上一轮的"已同步"继续挂着。
      if (_effectiveSyncEnabled) {
        _currentSyncState = ConversationSync.stateFailed;
      }
      remoteError = 'khy-os 连接失败：$e';
      if (!_envelopeBuffer.failByLocalId(id, remoteError)) {
        _rows.setContent(id, '错误：$remoteError');
      }
    } finally {
      final messageIndex = _msgs.indexWhere((m) => m.id == id);
      final reply = messageIndex >= 0 ? _msgs[messageIndex].content : '';
      final completedTurn = turn.remapConversation(conversationId);
      if (remoteError != null) {
        await _completeChatTurn(completedTurn, status, error: remoteError);
      } else if (sawDone) {
        await _completeChatTurn(completedTurn, status, result: reply);
      } else {
        await _completeChatTurn(
          completedTurn,
          status,
          error: '远程流已结束，但没有收到明确完成信号',
          outcome: TaskPhase.unknown,
        );
      }
    }
  }

  /// 结构化回复落屏。返回 false = 重复 msg_id（本次投递不渲染）。
  bool _applyStructuredReply(String aid, StructuredReply reply) {
    final turn = _envelopeBuffer.finalize(localId: aid, reply: reply);
    if (turn == null) return false;
    setState(() => _structuredTurns[aid] = turn);
    // content 写纯文本投影：保存与上送历史有正文；行渲染走 [_structuredTurns]
    // 的结构化视图，投影不直接上屏。
    _rows.setContent(aid, turn.plainProjection());
    _rows.addArtifacts(aid, turn.artifacts);
    _scrollToBottom();
    return true;
  }

  // ==================== Session ====================

  void _updateTitleFromFirstMessage(String text) {
    if (_currentTitle == '新对话' && text.isNotEmpty) {
      setState(
        () => _currentTitle = text.length > 20
            ? '${text.substring(0, 20)}...'
            : text,
      );
    }
  }

  /// 把当前对话的工作空间根同步给原生侧。
  ///
  /// 为什么必须显式同步：原生侧持有"文件工具的根"这个设备级状态，而 Dart 侧
  /// 持有"这个对话挑了哪个根"。两边不一致时，症状是"我明明选了这个目录，
  /// 文件却不在这"——没有任何一方会报错。所以每次切换对话都推一次，
  /// 包括 null（没挑），那意味着恢复 App 私有目录。
  Future<void> _applyWorkspaceRoot(String? root) async {
    await FileService.setWorkRoot(ConversationWorkspace.effectiveRoot(root));
  }

  Future<void> _saveConversation({String? conversationId}) async {
    if (_msgs.isEmpty) return;
    final conv = Conversation(
      id: conversationId ?? _currentConvId,
      title: _currentTitle,
      messages: _msgs
          .map(
            (m) => ChatMsg(
              role: m.role == MessageRole.user ? 'user' : 'assistant',
              content: m.content,
              // 思维链必须跟着存，否则切会话再切回那段"先想"就没了。取消息自己的
              // 字段而不是行 store 的存档——前者是唯一真源（见 ChatRowStore）。
              reasoning: m.reasoning,
              artifacts: m.artifacts?.map((a) => a.toJson()).toList(),
              timestamp: m.timestamp,
              id: m.id,
            ),
          )
          .toList(),
      // 少了这一行，用户挑的工作目录会在下一次保存时静默消失——而界面
      // 上什么都不会提示。
      workspaceRoot: _currentWorkspaceRoot,
      syncToDesktop: _currentSyncOverride,
      syncState: _currentSyncState,
    );
    await ConversationDB.save(conv);
    try {
      await _loadConversations();
    } catch (_) {
      // The turn is persisted; a drawer refresh failure must not block terminal
      // projection or leave the controller permanently active.
    }
  }

  Future<bool> startNewTask({String? prefill}) async {
    if (_busy) return false;
    _newConversation(closeDrawer: false);
    if (prefill != null && mounted) _input.text = prefill;
    return true;
  }

  void _newConversation({bool closeDrawer = true}) {
    if (_busy) {
      _showBusySwitchNotice();
      return;
    }
    setState(() {
      _rows.clear();
      _rows.clearToolCards();
      // turn 归属会话：换会话（新建/载入/分享开新）一并清渲染现场。
      _structuredTurns.clear();
      _envelopeBuffer.reset();
      _currentConvId = 'conv_${DateTime.now().millisecondsSinceEpoch}';
      _currentTitle = '新对话';
      _currentWorkspaceRoot = null;
      // 新对话没有单独表过态，回到全局默认；上一次的结果也不属于它。
      _currentSyncOverride = null;
      _currentSyncState = null;
    });
    if (closeDrawer && mounted) Navigator.pop(context);
  }

  Future<bool> openConversation(String id, {String? revealMessageId}) async {
    if (_busy) return false;
    return _loadConversation(
      id,
      closeDrawer: false,
      revealMessageId: revealMessageId,
    );
  }

  Future<bool> _loadConversation(
    String id, {
    bool closeDrawer = true,
    String? revealMessageId,
  }) async {
    if (_busy) {
      _showBusySwitchNotice();
      return false;
    }
    final generation = ++_loadGeneration;
    final conv = await ConversationDB.load(id);
    if (!mounted || generation != _loadGeneration) return false;
    if (conv == null) {
      _showError('会话不存在', '无法打开这个会话，可能已被删除。');
      return false;
    }
    setState(() {
      _msgs.clear();
      _rows.clear();
      _rows.clearToolCards();
      // turn 归属会话：换会话（新建/载入/分享开新）一并清渲染现场。
      _structuredTurns.clear();
      _envelopeBuffer.reset();
      _currentConvId = conv.id;
      _currentTitle = conv.title;
      _currentWorkspaceRoot = conv.workspaceRoot;
      _currentSyncOverride = conv.syncToDesktop;
      _currentSyncState = conv.syncState;
      _applyWorkspaceRoot(conv.workspaceRoot);
      for (var index = 0; index < conv.messages.length; index++) {
        final msg = conv.messages[index];
        // 不叫 id：那会盖住本方法的入参（会话 id），而下面还要用 conv.id。
        final msgId = conversationMessageId(
          conversationId: conv.id,
          index: index,
          role: msg.role,
          timestamp: msg.timestamp,
          storedId: msg.id,
        );
        _msgs.add(
          ChatMessage(
            id: msgId,
            conversationId: conv.id,
            role: msg.role == 'user' ? MessageRole.user : MessageRole.assistant,
            content: msg.content,
            // 老会话没有这个键 → null → 不渲染思维链块，行为一字不变。
            reasoning: msg.reasoning,
            artifacts: msg.artifacts == null
                ? null
                : toolArtifactsFromMetadata({'artifacts': msg.artifacts}),
            timestamp: msg.timestamp,
          ),
        );
        // 还要灌进行 store：行 notifier 首建时读的是 store 的思维链存档，
        // 只写 ChatMessage 的话那一行永远渲染不出块来——这正是本 bug 的读侧。
        _rows.setReasoning(msgId, msg.reasoning ?? '');
      }
    });
    if (revealMessageId != null) {
      final index = _msgs.indexWhere((m) => m.id == revealMessageId);
      if (index >= 0) {
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (!mounted || !_scroll.hasClients) return;
          final target = index * 160.0;
          _scroll.animateTo(
            target.clamp(0.0, _scroll.position.maxScrollExtent),
            duration: const Duration(milliseconds: 240),
            curve: Curves.easeOut,
          );
        });
      }
    } else {
      _scrollToBottom();
    }
    if (closeDrawer && mounted) Navigator.pop(context);
    return true;
  }

  void _showBusySwitchNotice() {
    ScaffoldMessenger.of(context)
        .showSnackBar(const SnackBar(content: Text('当前任务正在执行，完成后才能切换会话')));
  }

  Future<void> _deleteConversation(String id) async {
    if (_busy && _currentConvId == id) {
      _showBusySwitchNotice();
      return;
    }
    await ConversationDB.delete(id);
    if (_currentConvId == id) {
      _newConversation();
    } else {
      await _loadConversations();
    }
  }

  // ==================== UI ====================

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    return Scaffold(
      key: _scaffoldKey,
      drawer: _buildDrawer(Theme.of(context).colorScheme),
      body: AuroraBackground(
        child: SafeArea(
          child: Column(
            children: [
              _header(palette),
              Expanded(child: _msgs.isEmpty ? _welcome(palette) : _msgList()),
              _inputDock(palette),
            ],
          ),
        ),
      ),
    );
  }

  /// 本屏仅有的两处玻璃面（规范 §4）：头部 slab 与输入 dock，共用这套配方。
  /// 正文卡与气泡禁止 blur，所以 blur 层数恒为 2，不随内容增长。
  Widget _glassSlab(
    AppPalette palette, {
    required Widget child,
    required double tint,
    EdgeInsetsGeometry padding = EdgeInsets.zero,
    EdgeInsetsGeometry margin = EdgeInsets.zero,
    BorderRadius borderRadius = const BorderRadius.all(
      Radius.circular(AppRadius.large),
    ),
    bool showBorder = true,
  }) {
    return Padding(
      padding: margin,
      child: ClipRRect(
        borderRadius: borderRadius,
        child: BackdropFilter(
          filter: ui.ImageFilter.blur(
            sigmaX: AppGlass.sigma,
            sigmaY: AppGlass.sigma,
          ),
          child: Container(
            padding: padding,
            decoration: BoxDecoration(
              color: palette.surface.withValues(alpha: tint),
              borderRadius: borderRadius,
              border: showBorder
                  ? Border.all(
                      color: palette.glassStroke,
                      width: AppStroke.thin,
                    )
                  : null,
            ),
            child: child,
          ),
        ),
      ),
    );
  }

  Duration _animDur(Duration base) =>
      MediaQuery.maybeOf(context)?.disableAnimations ?? false
      ? Duration.zero
      : base;

  /// 头部 slab：一条顶栏解决「我是谁、连没连上、用哪个模型、无障碍能不能用」。
  ///
  /// 2026-12-03 由「60dp 标题行 + 模型副标题 + 48dp 能力条」三行合并为一行：
  /// 三行里真正需要常驻的只有品牌、连接状态、模型与无障碍结果；会话同步、
  /// 运行模式、屏幕捕获等次级入口收进点按无障碍徽标打开的「能力与快捷操作」
  /// 面板，页面把省下的高度还给正文。
  Widget _header(AppPalette palette) {
    // 窄屏时无障碍徽标只留图标：四个字在 360dp 上会把模型名挤没。
    final compactA11y = MediaQuery.sizeOf(context).width < 400;
    return _glassSlab(
      palette,
      tint: AppGlass.bar,
      borderRadius: BorderRadius.zero,
      child: SizedBox(
        height: 56,
        child: Padding(
          padding: const EdgeInsets.symmetric(
            horizontal: AppSpacing.cardPadNarrow,
          ),
          child: Row(
            children: [
              IconButton(
                icon: Icon(
                  Icons.menu_rounded,
                  size: 22,
                  color: palette.textSecondary,
                ),
                onPressed: () => _scaffoldKey.currentState?.openDrawer(),
                tooltip: '会话列表',
                constraints: const BoxConstraints(minWidth: 40, minHeight: 40),
                padding: EdgeInsets.zero,
              ),
              const SizedBox(width: AppSpacing.dense),
              // 品牌块：墨黑底 + 琥珀主标。
              const KhyBrandTile(size: 24, radius: AppRadius.small),
              const SizedBox(width: AppSpacing.dense),
              Expanded(
                child: Row(
                  children: [
                    // 品牌名取自身固有宽度，不再用 Flexible 与模型名 1:1 分宽：
                    // 两者都是弹性项时，模型名只剩一半，被截成「本机 · ope…」，
                    // 恰好丢掉最要紧的那一段（2026-12-04 真机实拍）。
                    Text(
                      'khy-os',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: AppText.cardTitle.copyWith(
                        fontSize: 17,
                        fontWeight: FontWeight.w700,
                        color: palette.textPrimary,
                      ),
                    ),
                    const SizedBox(width: AppSpacing.dense),
                    _statusDot(palette),
                    const SizedBox(width: AppSpacing.dense),
                    // 模型名吃掉剩余宽度；窄屏先省略它，标题与状态点不缩。
                    Expanded(
                      child: Tooltip(
                        message: _currentModelLabel(),
                        child: Text(
                          _currentModelLabel(),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: AppText.secondary.copyWith(
                            color: palette.textSecondary,
                          ),
                        ),
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: AppSpacing.dense),
              _a11yChip(palette, compact: compactA11y),
              const SizedBox(width: AppSpacing.dense),
              IconButton(
                icon: Icon(
                  Icons.settings_rounded,
                  size: 22,
                  color: palette.textSecondary,
                ),
                onPressed: () async {
                  await Navigator.push(
                    context,
                    MaterialPageRoute(
                      builder: (_) => const SettingsScreenNew(),
                    ),
                  );
                  // 设置页可能改了全局同步默认或工具许可模式。回来不重读，
                  // 能力面板里的会话同步会继续按旧值说话——而它正是用户来这一页
                  // 想核对的那句话。
                  if (mounted) _loadConfig();
                },
                tooltip: '设置',
                constraints: const BoxConstraints(minWidth: 40, minHeight: 40),
                padding: EdgeInsets.zero,
              ),
            ],
          ),
        ),
      ),
    );
  }

  /// 单对话同步面板。
  ///
  /// 改的是 `_currentSyncOverride`：与全局默认相同时存 null（跟随默认），
  /// 不同才存显式值。这样用户以后改全局默认，没单独表过态的对话会一起走，
  /// 而不是永远停在旧默认上。
  ///
  /// 关掉时**不清空**电脑副本、也不调用任何删除——本机没有那条通路，
  /// 面板文字也如实这么说。
  Future<void> _openSyncSheet() async {
    var value = _effectiveSyncEnabled;
    await showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      builder: (ctx) {
        final palette = AppPalette.of(ctx);
        return StatefulBuilder(
          builder: (ctx, setSheetState) => Padding(
            padding: const EdgeInsets.fromLTRB(
              AppSpacing.cardPadNarrow,
              0,
              AppSpacing.cardPadNarrow,
              AppSpacing.section,
            ),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  '会话同步',
                  style: AppText.title.copyWith(color: palette.textPrimary),
                ),
                const SizedBox(height: AppSpacing.dense),
                Text(
                  ConversationSync.detail(_currentSyncStatus),
                  style: AppText.secondary.copyWith(
                    color: palette.textSecondary,
                  ),
                ),
                const SizedBox(height: AppSpacing.section),
                Row(
                  children: [
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            '这个对话同步到电脑',
                            style: AppText.body.copyWith(
                              color: palette.textPrimary,
                            ),
                          ),
                          Text(
                            value ? '开：每条消息写入电脑的共享会话' : '关：只存本机，电脑上已有的副本保留',
                            style: AppText.secondary.copyWith(
                              color: palette.textSecondary,
                            ),
                          ),
                        ],
                      ),
                    ),
                    Switch(
                      key: const Key('conversation-sync-switch'),
                      value: value,
                      onChanged: (v) async {
                        setSheetState(() => value = v);
                        setState(() {
                          _currentSyncOverride = v == _globalSyncEnabled
                              ? null
                              : v;
                          // 重新打开时不该显示"已同步"：打开之后还没有一轮
                          // 真的写进去，那是屏幕上的一句假话。
                          if (!v) _currentSyncState = null;
                        });
                        await _saveConversation();
                      },
                    ),
                  ],
                ),
                const SizedBox(height: AppSpacing.dense),
                Text(
                  '默认值在「设置 → 会话同步」里改；单独改过的对话不受它影响。',
                  style: AppText.micro.copyWith(color: palette.textFaint),
                ),
              ],
            ),
          ),
        );
      },
    );
  }

  /// Mode toggle: 独立 ↔ 远程。2026-12-03 起顶栏只留一行，它收进
  /// 「能力与快捷操作」面板的「对话目标」一节。
  Widget _modeToggle(AppPalette palette) {
    return Container(
      decoration: BoxDecoration(
        color: palette.surfaceHigh,
        borderRadius: BorderRadius.circular(AppRadius.pill),
        border: Border.all(color: palette.strokeStrong, width: AppStroke.thin),
      ),
      padding: const EdgeInsets.all(2),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          _modeChip('独立', AppMode.standalone, Icons.phone_android, palette),
          _modeChip('远程', AppMode.remote, Icons.dns, palette),
        ],
      ),
    );
  }

  Widget _modeChip(
    String label,
    AppMode mode,
    IconData icon,
    AppPalette palette,
  ) {
    final amooDestination =
        _chatTarget.value == ActiveDriverNotifier.kAssistantDriverId &&
        (_cfg?.isAmooLocalProvider ?? false);
    final sel = amooDestination ? mode == AppMode.standalone : _mode == mode;
    final canUse =
        !amooDestination &&
        (mode == AppMode.standalone || (_api != null && _api!.isConnected));
    final fg = sel
        ? Colors.white
        : palette.textSecondary.withValues(alpha: canUse ? 1 : 0.45);
    return PressableScale(
      onTap: canUse
          ? () async {
              setState(() => _mode = mode);
              _logger.i(LogCategory.ui, '切换到${mode.name}模式');
              // 落盘：这是用户对「这一轮由谁执行」的决定，和 permissionMode
              // 同性质，不该被下一次冷启动悄悄改掉。
              await AppConfig.save(remoteMode: mode == AppMode.remote);
            }
          : null,
      child: AnimatedContainer(
        duration: _animDur(AppDuration.spring),
        curve: AppCurves.spring,
        padding: const EdgeInsets.symmetric(
          horizontal: AppSpacing.dense,
          vertical: 3,
        ),
        decoration: BoxDecoration(
          gradient: sel ? AppGradients.brand2 : null,
          borderRadius: BorderRadius.circular(AppRadius.pill),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(icon, size: 12, color: fg),
            const SizedBox(width: 3),
            Text(
              label,
              style: AppText.label.copyWith(
                color: fg,
                fontWeight: sel ? FontWeight.w600 : FontWeight.w400,
              ),
            ),
          ],
        ),
      ),
    );
  }

  /// 连接状态点：单行顶栏里只留色点，文字（本机/已连接/未连接）由模型前缀
  /// 与 Tooltip/Semantics 说出。点按仍是复测连接（行为不变）。
  Widget _statusDot(AppPalette palette) {
    final color = _statusColor(palette);
    final text = _statusText();
    return Tooltip(
      message: '连接状态：$text（点按复测）',
      child: Semantics(
        label: '连接状态：$text',
        button: true,
        child: PressableScale(
          onTap: _busy ? null : _testConn,
          child: SizedBox(
            width: 20,
            height: 32,
            child: Center(
              child: Container(
                width: 14,
                height: 14,
                decoration: BoxDecoration(
                  color: color.withValues(alpha: 0.3),
                  shape: BoxShape.circle,
                ),
                child: Center(
                  child: Container(
                    width: 8,
                    height: 8,
                    decoration: BoxDecoration(
                      color: color,
                      shape: BoxShape.circle,
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }

  /// 无障碍状态徽标：单行顶栏常驻，点按打开「能力与快捷操作」。
  ///
  /// 宽屏显示「无障碍」四个字，窄屏只留图标（完整状态始终通过 Tooltip 与
  /// Semantics 报给读屏和长按），就绪/未就绪/未知由图标与颜色表达。
  Widget _a11yChip(AppPalette palette, {bool compact = false}) {
    final color = _a11yColor(palette);
    final icon = switch (_a11yStatus) {
      AccessibilityStatus.ready => Icons.check_circle_outline,
      AccessibilityStatus.notReady => Icons.warning_amber_rounded,
      AccessibilityStatus.enabledDisconnected => Icons.link_off,
      AccessibilityStatus.unknown => Icons.help_outline,
    };
    return Tooltip(
      message: _a11yLabel,
      child: Semantics(
        label: _a11yLabel,
        button: true,
        child: PressableScale(
          onTap: () => _moreCapabilitiesSheet(palette),
          child: Container(
            height: 30,
            padding: const EdgeInsets.symmetric(horizontal: 6),
            decoration: BoxDecoration(
              color: color.withValues(alpha: 0.12),
              borderRadius: BorderRadius.circular(AppRadius.small),
              border: Border.all(
                color: color.withValues(alpha: 0.35),
                width: AppStroke.thin,
              ),
            ),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(icon, size: 13, color: color),
                if (!compact) ...[
                  const SizedBox(width: 4),
                  Text('无障碍', style: AppText.label.copyWith(color: color)),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _moreButton(String label, VoidCallback onTap) {
    final palette = AppPalette.of(context);
    return Tooltip(
      message: label == '更多' ? '更多能力与快捷操作' : '更多$label',
      child: PressableScale(
        onTap: onTap,
        child: Container(
          width: 32,
          height: 32,
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: palette.surfaceHigh,
            borderRadius: BorderRadius.circular(AppRadius.pill),
            border: Border.all(color: palette.stroke, width: AppStroke.thin),
          ),
          child: Icon(Icons.more_horiz, size: 16, color: palette.primary),
        ),
      ),
    );
  }

  Future<void> _applyApiProfile(ApiProfile profile) async {
    await AppConfig.save(
      baseUrl: profile.baseUrl,
      apiKey: profile.apiKey,
      model: profile.model,
      systemPrompt: profile.systemPrompt,
    );
    await ApiProfileStore.instance.setActiveId(profile.id);
    final config = await AppConfig.loadEffective();
    if (!mounted) return;
    setState(() => _cfg = config);
    ScaffoldMessenger.of(context)
        .showSnackBar(SnackBar(content: Text('已切换到「${profile.name}」')));
  }

  Widget _apiProfileSection(AppPalette palette) {
    return FutureBuilder<List<ApiProfile>>(
      future: ApiProfileStore.instance.list(),
      builder: (ctx, snap) {
        final profiles = snap.data ?? const <ApiProfile>[];
        if (profiles.isEmpty) return const SizedBox.shrink();
        return FutureBuilder<String?>(
          future: ApiProfileStore.instance.activeId(),
          builder: (ctx, activeSnap) => Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                'API 方案',
                style: AppText.cardTitle.copyWith(color: palette.textPrimary),
              ),
              const SizedBox(height: AppSpacing.dense),
              Wrap(
                spacing: AppSpacing.dense,
                runSpacing: AppSpacing.dense,
                children: [
                  for (final profile in profiles)
                    ActionCapsule(
                      label: profile.name,
                      icon: profile.id == activeSnap.data
                          ? Icons.check_circle_outline
                          : Icons.swap_horiz,
                      tone: profile.id == activeSnap.data
                          ? ActionCapsuleTone.primary
                          : ActionCapsuleTone.neutral,
                      filled: profile.id == activeSnap.data,
                      onPressed: () async {
                        Navigator.pop(ctx);
                        await _applyApiProfile(profile);
                      },
                      semanticLabel: '切换到 API 方案 ${profile.name}',
                    ),
                ],
              ),
              const SizedBox(height: AppSpacing.cardGap),
            ],
          ),
        );
      },
    );
  }

  Future<void> _moreCapabilitiesSheet(AppPalette palette) async {
    await _refreshAccessibilityStatus();
    if (!mounted) return;
    // 无障碍刚被重问过；屏幕捕获同样要在打开面板时重问，否则「启动」成功后
    // 面板仍会说自己没启动（与设备页的「运行中」相反）。
    setState(() => _screenReady = DeviceControl.isScreenCaptureReady());
    final ready = _a11yStatus == AccessibilityStatus.ready;
    final unknown = _a11yStatus == AccessibilityStatus.unknown;
    await showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      backgroundColor: palette.surface,
      builder: (ctx) => SafeArea(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(AppSpacing.page),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                '能力与快捷操作',
                style: AppText.title.copyWith(color: palette.textPrimary),
              ),
              const SizedBox(height: AppSpacing.cardGap),
              ListTile(
                contentPadding: EdgeInsets.zero,
                leading: Icon(
                  Icons.accessibility_new,
                  color: _a11yColor(palette),
                ),
                title: const Text('无障碍'),
                subtitle: Text(switch (_a11yStatus) {
                  AccessibilityStatus.ready => '已就绪',
                  AccessibilityStatus.notReady => '未就绪，点按前往设置',
                  AccessibilityStatus.enabledDisconnected =>
                    '已启用但连接断开（后台可能被冻结），点按重新唤起',
                  AccessibilityStatus.unknown => '状态未知，可前往设置检查',
                }),
                trailing: ActionCapsule(
                  label: ready ? '已开启' : (unknown ? '去检查' : '去开启'),
                  onPressed: ready
                      ? null
                      : () {
                          Navigator.pop(ctx);
                          DeviceControl.openAccessibilitySettings();
                        },
                ),
              ),
              ListTile(
                contentPadding: EdgeInsets.zero,
                leading: Icon(
                  _syncIcon(_currentSyncStatus),
                  color: _syncColor(_currentSyncStatus, palette),
                ),
                title: const Text('会话同步'),
                subtitle: Text(ConversationSync.label(_currentSyncStatus)),
                trailing: ActionCapsule(
                  label: '设置',
                  onPressed: () {
                    Navigator.pop(ctx);
                    unawaited(_openSyncSheet());
                  },
                ),
              ),
              FutureBuilder<bool>(
                future: _screenReady,
                builder: (ctx, snap) => ListTile(
                  contentPadding: EdgeInsets.zero,
                  leading: const Icon(Icons.screenshot),
                  title: const Text('屏幕捕获'),
                  subtitle: Text(snap.data == true ? '已就绪' : '启动后可截取当前屏幕'),
                  trailing: ActionCapsule(
                    label: snap.data == true ? '已就绪' : '启动',
                    onPressed: snap.data == true
                        ? null
                        : () {
                            Navigator.pop(ctx);
                            DeviceControl.startScreenCapture();
                          },
                  ),
                ),
              ),
              const ListTile(
                contentPadding: EdgeInsets.zero,
                leading: Icon(Icons.terminal),
                title: Text('Shell'),
                subtitle: Text('工具已注册，实际权限以执行结果为准'),
              ),
              ListenableBuilder(
                listenable: KeepAwake.instance,
                builder: (ctx, _) => AppSwitchRow(
                  title: '屏幕常亮',
                  subtitle: '阅读与长任务执行期间保持亮屏',
                  icon: Icons.light_mode,
                  value: KeepAwake.instance.on,
                  onChanged: (_) => KeepAwake.instance.toggle(),
                ),
              ),
              const SizedBox(height: AppSpacing.dense),
              Text(
                '对话目标',
                style: AppText.cardTitle.copyWith(color: palette.textPrimary),
              ),
              const SizedBox(height: AppSpacing.dense),
              _modeToggle(palette),
              const SizedBox(height: AppSpacing.dense),
              _apiProfileSection(palette),
              Wrap(
                spacing: AppSpacing.dense,
                runSpacing: AppSpacing.dense,
                children: [
                  ActionCapsule(
                    label: '计算',
                    icon: Icons.calculate,
                    onPressed: () {
                      Navigator.pop(ctx);
                      _input.text = '帮我计算: ';
                      _inputFocus.requestFocus();
                    },
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }

  // ==================== Messages ====================

  /// 一条消息行。局部重建的挂载点。
  ///
  /// `ValueListenableBuilder` 只包住这一行：chunk 到达时重建范围是这一个子树，
  /// 不是整个 Scaffold。思维链块在**这个 builder 里**构造，所以它拿到的永远是
  /// 最新正文——在外面构造会留下上一次的 reasoning。
  Widget _rowFor(ChatMessage msg) {
    final palette = AppPalette.of(context);
    final ordinal = _msgs.indexWhere((message) => message.id == msg.id) + 1;
    // 结构化回复：这一行画的是块的序列（结构化/半结构化/纯文本三档），不是
    // 普通 BubbleRow。turn 自带 revision notifier，视图内部局部重建。
    final structuredTurn = _structuredTurns[msg.id];
    if (structuredTurn != null) {
      return EnvelopeReplyView(
        turn: structuredTurn,
        ordinal: ordinal,
        tokenCount: msg.usage?.totalTokens,
        neutralizeBrands: widget.embeddedInConsole,
      );
    }
    final n = _rows.notifierFor(msg);
    return ValueListenableBuilder<ChatRowState>(
      key: ValueKey(msg.id),
      valueListenable: n,
      builder: (ctx, state, _) {
        final reasoning = state.reasoning;
        final rowBusy = isCurrentAssistantTurnBusy(
          busy: _busy,
          activeAssistantMessageId: _activeTurn?.assistantMessageId,
          message: state.message,
        );
        // 门控：assistant 且有思维链。用户消息不可能有；空思维链不渲染空壳
        // （远程模式下 thinking_content 可能永不到达，见 ThinkingBlock 注释）。
        // steer 行（system 角色）：中性小行，不套气泡——它是界面记录不是对话轮次。
        if (msg.role == MessageRole.system) {
          return Padding(
            padding: const EdgeInsets.symmetric(
              horizontal: AppSpacing.page,
              vertical: 2,
            ),
            child: Row(
              children: [
                Icon(Icons.push_pin_rounded, size: 14, color: palette.primary),
                const SizedBox(width: 6),
                Flexible(
                  child: Text(
                    msg.content,
                    style: AppText.secondary.copyWith(
                      color: palette.textSecondary,
                    ),
                  ),
                ),
              ],
            ),
          );
        }
        final thinking =
            msg.role == MessageRole.assistant && reasoning.trim().isNotEmpty
            ? ThinkingBlock(reasoning: reasoning, streaming: rowBusy)
            : null;
        return ChatBubbleRow(
          message: state.message,
          thinking: thinking,
          busy: rowBusy,
          action: _currentAction,
          ordinal: ordinal,
          neutralizeDriverBrands: widget.embeddedInConsole,
        );
      },
    );
  }

  Widget _msgList() {
    return ListView.builder(
      controller: _scroll,
      padding: const EdgeInsets.symmetric(
        horizontal: AppSpacing.page,
        vertical: AppSpacing.cardGap + 4,
      ),
      itemCount: _msgs.length + (_rows.toolCards.isNotEmpty ? 1 : 0),
      itemBuilder: (_, i) {
        final j = i;
        // Interleave tool cards before the last assistant message
        if (j < _msgs.length) {
          final msg = _msgs[j];
          final isLastAssistant =
              msg.role == MessageRole.assistant && j == _msgs.length - 1;
          if (isLastAssistant && _rows.toolCards.isNotEmpty) {
            // 工具卡整组与末条气泡挤在同一个 item 里。整组自己订阅
            // _rows.toolCardsListenable：卡数 0→1 那次仍走整屏 setState（itemCount
            // 变了，必须），之后的「建卡 / 完成」只重建这一组。
            return ListenableBuilder(
              key: ValueKey('tools_${msg.id}'),
              listenable: _rows.toolCardsListenable,
              builder: (_, _) => Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  ToolExecutionSummary(cards: _rows.toolCardsListenable.value),
                  for (final card in _rows.toolCardsListenable.value)
                    ToolCard(data: card),
                  _rowFor(msg),
                ],
              ),
            );
          }
          return _rowFor(msg);
        }
        return SizedBox.shrink();
      },
    );
  }

  // ==================== Input dock ====================

  Future<void> _showAttachmentKindSheet() async {
    if (_busy || _mainSendInFlight) return;
    final palette = AppPalette.of(context);
    final kind = await showModalBottomSheet<String>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      backgroundColor: palette.surfaceHigh,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(
          top: Radius.circular(AppRadius.large),
        ),
      ),
      builder: (ctx) => SafeArea(
        top: false,
        child: SingleChildScrollView(
          padding: const EdgeInsets.only(bottom: AppSpacing.dense),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              ListTile(
                title: const Text('添加附件', style: AppText.cardTitleNarrow),
                subtitle: const Text(
                  '按类型选择，项目文件夹会递归复制',
                  style: AppText.secondary,
                ),
              ),
              ListTile(
                leading: const Icon(Icons.image_outlined),
                title: const Text('图片'),
                subtitle: const Text('PNG / JPEG / WebP / GIF，发送给模型识别'),
                onTap: () => Navigator.pop(ctx, 'image'),
              ),
              ListTile(
                leading: const Icon(Icons.folder_zip_outlined),
                title: const Text('压缩包'),
                subtitle: const Text('ZIP / TAR / GZ / 7Z / RAR，不自动解压'),
                onTap: () => Navigator.pop(ctx, 'archive'),
              ),
              ListTile(
                leading: const Icon(Icons.insert_drive_file_outlined),
                title: const Text('文件'),
                subtitle: const Text('文档、文本及其他普通文件'),
                onTap: () => Navigator.pop(ctx, 'file'),
              ),
              ListTile(
                leading: const Icon(Icons.folder_outlined),
                title: const Text('项目文件夹'),
                subtitle: const Text('递归复制，最多 500 个文件 / 128MB / 12 层'),
                onTap: () => Navigator.pop(ctx, 'project'),
              ),
            ],
          ),
        ),
      ),
    );
    if (kind != null && mounted) await _pickAttachments(kind);
  }

  Future<void> _pickAttachments(String kind) async {
    if (_pendingAttachments.length >= 5) {
      _showError('附件过多', '一次最多添加 5 个附件。');
      return;
    }
    try {
      final response = await _deviceChannel.invokeMethod('pickAttachments', {
        'kind': kind,
      });
      if (!mounted || response is! Map) return;
      if (response['cancelled'] == true) return;
      final raw = response['attachments'];
      if (raw is! List) return;
      final picked = <MessageAttachment>[];
      for (final item in raw) {
        if (item is Map) {
          picked.add(
            MessageAttachment.fromJson(Map<String, dynamic>.from(item)),
          );
        }
      }
      if (!mounted || picked.isEmpty) return;
      setState(() {
        final remaining = 5 - _pendingAttachments.length;
        _pendingAttachments.addAll(picked.take(remaining));
      });
    } catch (error) {
      if (!mounted) return;
      _showError('附件选择失败', '$error');
    }
  }

  void _removeAttachment(MessageAttachment attachment) {
    setState(() => _pendingAttachments.remove(attachment));
  }

  /// 快捷条 + 输入区共用一只玻璃容器（规范 §6.1.5 第 2 处 blur）；
  /// 头部 slab 是第 1 处，本屏 blur 层数就此封顶。
  Widget _inputDock(AppPalette palette) {
    // 底部 margin 要从 AppSpacing.dense 抬到底栏之上：宿主 Scaffold 用了
    // extendBody: true，body 伸到玻璃底栏之下，而这个坞是**固定**的底部元素，
    // 被压住的正是发送按钮和输入框——比列表划不到底更严重。
    //
    // 只抬 margin、不动 padding：玻璃板自己的观感不变，只是整体上移让开底栏。
    // 消息列表那一侧仍然保持原样（本页底部被坞占满，没有可透出的滚动内容）。
    //
    // 坞本身不描边：输入框自带一圈描边（聚焦态还要换成主色），坞再描就是
    // 「回」字双层框。玻璃底与 blur 保留，边框只留输入框那一圈。
    return KeyedSubtree(
      key: const Key('chat-input-dock'),
      child: _glassSlab(
        palette,
        tint: AppGlass.dock,
        showBorder: false,
        margin: const EdgeInsets.fromLTRB(
          AppSpacing.cardPadNarrow,
          0,
          AppSpacing.cardPadNarrow,
          AppSpacing.dense,
        ),
        padding: const EdgeInsets.all(AppSpacing.dense),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            _workspaceModelBar(palette),
            if (_pendingAttachments.isNotEmpty) ...[
              const SizedBox(height: AppSpacing.micro),
              _pendingAttachmentRow(palette),
            ],
            const SizedBox(height: AppSpacing.micro + 2),
            _inputRow(palette),
            const SizedBox(height: AppSpacing.micro),
            _composerFooter(palette),
          ],
        ),
      ),
    );
  }

  Widget _workspaceModelBar(AppPalette palette) {
    final root = (_currentWorkspaceRoot ?? '').trim().isNotEmpty
        ? _currentWorkspaceRoot!
        : WorkspaceStore.instance.effectiveRoot;
    final modelMaxWidth = MediaQuery.sizeOf(context).width < 360 ? 96.0 : 116.0;
    return SizedBox(
      height: 32,
      child: Row(
        children: [
          Expanded(
            child: Container(
              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 5),
              decoration: BoxDecoration(
                color: palette.surfaceHigh,
                borderRadius: BorderRadius.circular(AppRadius.pill),
                border: Border.all(
                  color: palette.stroke,
                  width: AppStroke.thin,
                ),
              ),
              child: Row(
                children: [
                  Icon(
                    Icons.folder_open_outlined,
                    size: 13,
                    color: palette.primary,
                  ),
                  const SizedBox(width: 5),
                  Expanded(
                    child: Text(
                      '目录 · $root',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: AppText.label.copyWith(
                        color: palette.textSecondary,
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
          const SizedBox(width: 6),
          ConstrainedBox(
            constraints: BoxConstraints(maxWidth: modelMaxWidth),
            child: _targetToggle(palette),
          ),
          const SizedBox(width: 4),
          _attachButton(palette),
        ],
      ),
    );
  }

  Widget _attachButton(AppPalette palette) {
    return Badge(
      isLabelVisible: _pendingAttachments.isNotEmpty,
      label: Text('${_pendingAttachments.length}'),
      child: SizedBox(
        width: 32,
        height: 32,
        child: IconButton(
          tooltip: '添加附件',
          padding: EdgeInsets.zero,
          constraints: const BoxConstraints.tightFor(width: 32, height: 32),
          icon: const Icon(Icons.attach_file, size: 18),
          color: palette.textSecondary,
          onPressed: _busy || _mainSendInFlight
              ? null
              : _showAttachmentKindSheet,
        ),
      ),
    );
  }

  IconData _attachmentIcon(MessageAttachment attachment) {
    if (attachment.type == AttachmentType.file) {
      if (const {'pdf'}.contains(attachment.extension)) {
        return Icons.picture_as_pdf_outlined;
      }
      if (const {'txt', 'md', 'doc', 'docx'}.contains(attachment.extension)) {
        return Icons.description_outlined;
      }
      if (const {
        'json',
        'yaml',
        'yml',
        'xml',
        'dart',
        'js',
        'ts',
        'py',
        'java',
        'kt',
        'html',
        'css',
      }.contains(attachment.extension)) {
        return Icons.code;
      }
      if (attachment.extension == 'apk') return Icons.android_outlined;
    }
    return switch (attachment.type) {
      AttachmentType.image => Icons.image_outlined,
      AttachmentType.archive => Icons.folder_zip_outlined,
      AttachmentType.project => Icons.folder_outlined,
      AttachmentType.audio => Icons.audiotrack_outlined,
      AttachmentType.video => Icons.videocam_outlined,
      AttachmentType.file => Icons.insert_drive_file_outlined,
    };
  }

  String _attachmentMeta(MessageAttachment attachment) {
    final size = attachment.size ?? 0;
    if (attachment.type == AttachmentType.project) {
      return '${attachment.type.label} · ${attachment.itemCount ?? 0} 项 · $size bytes';
    }
    return '${attachment.formatLabel} · $size bytes';
  }

  Widget _pendingAttachmentRow(AppPalette palette) {
    return SizedBox(
      height: 58,
      child: ListView.separated(
        scrollDirection: Axis.horizontal,
        itemCount: _pendingAttachments.length,
        separatorBuilder: (_, _) => const SizedBox(width: AppSpacing.dense),
        itemBuilder: (_, index) {
          final attachment = _pendingAttachments[index];
          final name = attachment.name?.isNotEmpty == true
              ? attachment.name!
              : attachment.path.split(RegExp(r'[\\/]')).last;
          return Container(
            width: 190,
            padding: const EdgeInsets.all(6),
            decoration: BoxDecoration(
              color: palette.surfaceHigh,
              borderRadius: BorderRadius.circular(AppRadius.small),
              border: Border.all(color: palette.stroke, width: AppStroke.thin),
            ),
            child: Row(
              children: [
                if (attachment.type == AttachmentType.image)
                  ClipRRect(
                    borderRadius: BorderRadius.circular(AppRadius.small),
                    child: Image.file(
                      File(attachment.path),
                      width: 40,
                      height: 40,
                      fit: BoxFit.cover,
                      errorBuilder: (_, _, _) => Icon(
                        Icons.image_outlined,
                        size: 24,
                        color: palette.textFaint,
                      ),
                    ),
                  )
                else
                  Icon(
                    _attachmentIcon(attachment),
                    size: 28,
                    color: palette.primary,
                  ),
                const SizedBox(width: 6),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    mainAxisAlignment: MainAxisAlignment.center,
                    children: [
                      Text(
                        name,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: AppText.label,
                      ),
                      Text(
                        _attachmentMeta(attachment),
                        style: AppText.secondary.copyWith(
                          color: palette.textFaint,
                          fontSize: 10,
                        ),
                      ),
                    ],
                  ),
                ),
                IconButton(
                  visualDensity: VisualDensity.compact,
                  icon: const Icon(Icons.close, size: 14),
                  onPressed: () => _removeAttachment(attachment),
                ),
              ],
            ),
          );
        },
      ),
    );
  }

  Widget _inputMetrics(AppPalette palette) {
    return ValueListenableBuilder<TextEditingValue>(
      valueListenable: _input,
      builder: (_, value, _) {
        final chars = value.text.length;
        final attachments = _pendingAttachments.length;
        final estimatedTokens = (chars / 3).ceil();
        return Text(
          '$chars字 · $attachments附件 · ~$estimatedTokens',
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          textAlign: TextAlign.right,
          style: AppText.secondary.copyWith(
            color: palette.textFaint,
            fontSize: 10,
          ),
        );
      },
    );
  }

  Widget _composerFooter(AppPalette palette) {
    return SizedBox(
      height: 32,
      child: Row(
        children: [
          _quickIconBtn(Icons.screenshot, '截屏', () async {
            final ok = await DeviceControl.startScreenCapture();
            if (ok) {
              await Future.delayed(const Duration(seconds: 1));
              final data = await DeviceControl.captureFrame();
              if (data != null) {
                _addSystemMsg('已截屏');
              }
            }
          }, palette),
          const SizedBox(width: 4),
          _quickIconBtn(Icons.home, '主页', () async {
            await DeviceControl.a11yGlobalAction(
              DeviceControl.globalActionHome,
            );
          }, palette),
          const SizedBox(width: 4),
          _quickIconBtn(Icons.arrow_back, '返回', () async {
            await DeviceControl.a11yGlobalAction(
              DeviceControl.globalActionBack,
            );
          }, palette),
          const SizedBox(width: 4),
          _moreButton('更多', () => _moreCapabilitiesSheet(palette)),
          if (_busy) ...[
            const SizedBox(width: 6),
            Text(
              '输出中',
              style: AppText.secondary.copyWith(
                color: palette.primary,
                fontSize: 10,
              ),
            ),
          ],
          const SizedBox(width: 6),
          Expanded(
            child: Align(
              alignment: Alignment.centerRight,
              child: _inputMetrics(palette),
            ),
          ),
        ],
      ),
    );
  }

  /// 快捷条上显示的模型名。空配置时说「选模型」，别显示一个空 chip。
  String _modelLabel() {
    final target = _chatTarget.value;
    if (target != ActiveDriverNotifier.kAssistantDriverId) {
      return chatTargetLabel(target, '');
    }
    final cfg = _cfg;
    if (cfg == null) return '选模型';
    if (cfg.isAmooLocalProvider) {
      return widget.embeddedInConsole
          ? '本地模型 · ${cfg.model}'
          : 'Amoo · ${cfg.model}';
    }
    return chatTargetLabel(target, cfg.model);
  }

  /// 随时换模型或切 driver。选中即落盘并立即生效——下一次发送就用它。
  ///
  /// 为什么落盘：只改内存的话，切到别的 tab 再回来（或重启 App）就丢，
  /// 而用户以为选过了。那正是「选了没生效」最常见的来路。
  ///
  /// **driver 与模型分流**（Q5 裁决）：driver 是通道、模型是模型，混排会让
  /// 用户以为「选了个新模型」其实切了通道。选 driver 只切目标、不落盘
  /// （它不是一个模型档位，是另一条链路）；选模型照旧落盘。
  Future<void> _pickModel(AppPalette palette) async {
    if (_busy || _activeTurn != null || _mainSendInFlight) return;
    // 先读配置再判：_cfg 是异步读的，首启欢迎页点进来时它可能还是 null——
    // 那时把「driver 不需要 API」的路也一起挡掉，用户连脚本 driver 都选不了。
    final loaded = _cfg ?? await AppConfig.load();
    final cfg = loaded.isAmooLocalProvider ? loaded : loaded.effective;
    if (!mounted) return;
    final reg = AppDriverRegistry.instance.registryFor(
      cfg,
      ToolEngineHostClient(_driverToolEngine),
      api: _api,
    );
    final anyDriver = reg.selectableDrivers.isNotEmpty;
    final amooModels = cfg.isDriverDisabled('amoo')
        ? const <ModelInfo>[]
        : BuiltInKeys.amooModels
              .map((id) => ModelInfo(id: id, name: id, provider: 'amoo'))
              .toList(growable: false);
    if (cfg.baseUrl.isEmpty && !anyDriver && amooModels.isEmpty) {
      _addSystemMsg('还没配 API：先去设置页选一个提供商、填好 Key。');
      return;
    }

    // 拉一次模型列表。拉不到就退回内置默认列表——离线时也要能换，
    // 否则「随时切换」在有网时才成立。Amoo 激活时也拉云端列表——用户要能从
    // Amoo 切回任何云端提供商，不能只看到 Amoo 固定模型组。
    List<ModelInfo> models = const [];
    if (cfg.baseUrl.isNotEmpty) {
      try {
        models = await ModelRegistry.fetchModels(
          cfg.baseUrl,
          cfg.effectiveApiKey,
        );
      } catch (_) {
        models = const [];
      }
      if (models.isEmpty) {
        final provider = BuiltInKeys.matchBaseUrl(cfg.baseUrl);
        models = ModelRegistry.getDefaultModels(provider ?? '');
      }
    }
    // driver 组只消费可作为聊天目的地的 driver；Amoo 只走模型组。
    final drivers = <ModelInfo>[];
    for (final d in reg.selectableDrivers) {
      drivers.add(
        ModelInfo(
          id: d.id,
          name: AppDriverRegistry.displayName(d.id),
          provider: 'driver',
        ),
      );
    }
    if (!mounted) return;

    final picked = await showModalBottomSheet<ModelInfo>(
      context: context,
      isScrollControlled: true,
      builder: (ctx) => ModelPickerSheet(
        models: models,
        drivers: drivers,
        amooModels: amooModels,
        currentAmooModel: cfg.isAmooLocalProvider ? cfg.model : '',
        amooGroupLabel: widget.embeddedInConsole ? '本地模型' : 'Amoo',
        // 勾选的是「这一句话实际会发给谁」：目标停在任一 driver 上都勾那行，
        // 不是勾背后那个模型（2026-12-01：停在 script 时勾的却是模型）。
        currentId: _chatTarget.value == ActiveDriverNotifier.kAssistantDriverId
            ? (cfg.model.trim())
            : _chatTarget.value,
        palette: palette,
      ),
    );
    if (picked == null || !mounted || _busy || _mainSendInFlight) return;

    if (picked.provider == 'driver') {
      if (picked.id == 'pc-bridge') {
        final api = _api;
        if (api == null) {
          _showError('电脑桥不可用', '当前页面未注入电脑连接实例，请重启 App 后重试。');
          return;
        }
        bool connected;
        try {
          connected = await ConnectionScreen.ensureConnected(context, api);
        } catch (error) {
          _showError('连接电脑失败', error.toString());
          return;
        }
        if (!connected || !mounted) return;
      }
      _chatTarget.select(picked.id);
      setState(() {});
      _addSystemMsg('已切到 ${picked.name}：接下来由它回答，不需要 API Key。');
      return;
    }

    if (picked.provider == 'amoo') {
      final latest = _cfg ?? await AppConfig.load();
      if (latest.isDriverDisabled('amoo')) {
        _showError(
          widget.embeddedInConsole ? '本地模型已停用' : 'Amoo 已停用',
          widget.embeddedInConsole
              ? '请先在设置页开启本地助手。'
              : '请先在设置页开启「Amoo 助手与设备自动化」。',
        );
        return;
      }
      await AppConfig.save(
        baseUrl: kAmooLocalBaseUrl,
        apiKey: '',
        model: picked.id,
      );
      if (!mounted) return;
      _chatTarget.select(ActiveDriverNotifier.kAssistantDriverId);
      await _loadConfig();
      _addSystemMsg(
        widget.embeddedInConsole
            ? '已切换到本地模型：${picked.id}（本机独立执行）'
            : '已切换到 Amoo：${picked.id}（本机独立执行）',
      );
      return;
    }

    final plan = planModelPick(
      targetId: _chatTarget.value,
      currentModel: _cfg?.model ?? '',
      pickedId: picked.id,
    );
    if (!plan.switchToAssistant && !plan.saveModel) return;
    // 选模型就等于把目标切回助手。只落盘不切目标的话，输入框还对着某个
    // driver，用户会以为「选了模型但没生效」——那是比没有这个功能更糟的体验。
    if (plan.switchToAssistant) {
      _chatTarget.select(ActiveDriverNotifier.kAssistantDriverId);
    }
    if (!plan.saveModel) {
      // 模型没变、只有目标从 driver 切回来：chip 与顶栏仍要重画。
      setState(() {});
      _addSystemMsg('已切回模型：${picked.name}');
      return;
    }
    await AppConfig.save(model: picked.id);
    if (!mounted) return;
    setState(() => _cfg = _cfg!.copyWith(model: picked.id));
    _addSystemMsg('已切换到模型：${picked.name}');
  }

  Widget _quickIconBtn(
    IconData icon,
    String tooltip,
    VoidCallback onTap,
    AppPalette palette,
  ) {
    return Tooltip(
      message: tooltip,
      child: PressableScale(
        onTap: onTap,
        child: Container(
          width: 32,
          height: 32,
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: palette.surfaceHigh,
            borderRadius: BorderRadius.circular(AppRadius.pill),
            border: Border.all(color: palette.stroke, width: AppStroke.thin),
          ),
          child: Icon(icon, size: 16, color: palette.primary),
        ),
      ),
    );
  }

  Widget _inputRow(AppPalette palette) {
    return Row(
      crossAxisAlignment: CrossAxisAlignment.end,
      children: [
        Expanded(
          // 聚焦描边只由 _inputFocus 驱动，不再靠整屏 setState（原 initState 里
          // 那个 `_inputFocus.addListener(() => setState(() {}))`）。TextField
          // 连同 hintText 一起在这棵子树里，重建范围就是输入坞本身。
          child: ListenableBuilder(
            listenable: _inputFocus,
            builder: (ctx, _) {
              final focused = _inputFocus.hasFocus;
              return AnimatedContainer(
                duration: _animDur(AppDuration.micro),
                curve: AppCurves.standard,
                constraints: const BoxConstraints(minHeight: 44, maxHeight: 96),
                decoration: BoxDecoration(
                  color: palette.surfaceHigh,
                  borderRadius: BorderRadius.circular(AppRadius.medium),
                  border: Border.all(
                    color: focused ? palette.primary : palette.stroke,
                    width: focused ? AppStroke.focus : AppStroke.thin,
                  ),
                  boxShadow: focused ? AppShadows.glowSoft : null,
                ),
                padding: const EdgeInsets.symmetric(
                  horizontal: AppSpacing.cardPadNarrow,
                ),
                child: TextField(
                  controller: _input,
                  focusNode: _inputFocus,
                  maxLines: null,
                  keyboardType: TextInputType.multiline,
                  textInputAction: TextInputAction.send,
                  style: AppText.body.copyWith(color: palette.textPrimary),
                  decoration: InputDecoration(
                    hintText: '输入消息...',
                    hintStyle: AppText.body.copyWith(color: palette.textFaint),
                    // 主题的 enabled/focused 描边（app_theme.dart inputDecorationTheme）
                    // 会把这里为 null 的字段回填成 OutlineInputBorder——与外层
                    // 容器自己的聚焦描边叠成「回」字双框。聚焦态由外层容器一手
                    // 包办（未聚焦 stroke / 聚焦 primary + glow），三条边在这里
                    // 全部显式关死，不给 applyDefaults 回填的机会。
                    border: InputBorder.none,
                    enabledBorder: InputBorder.none,
                    focusedBorder: InputBorder.none,
                    contentPadding: const EdgeInsets.symmetric(vertical: 10),
                  ),
                  onSubmitted: (_) => _sendMessage(),
                ),
              );
            },
          ),
        ),
        const SizedBox(width: AppSpacing.dense),
        _sendButton(palette),
      ],
    );
  }

  /// Destination picker. Amoo is a provider model, never a second chat target.
  Widget _targetToggle(AppPalette palette) {
    return ListenableBuilder(
      listenable: _chatTarget,
      builder: (ctx, _) {
        final target = _chatTarget.value;
        final onAssistant = target == ActiveDriverNotifier.kAssistantDriverId;
        final isAmoo = onAssistant && (_cfg?.isAmooLocalProvider ?? false);
        final label = onAssistant
            ? (_modelLabel() == '选模型' ? '选目的地' : _modelLabel())
            : AppDriverRegistry.shortName(target);
        return GestureDetector(
          onTap: _busy || _mainSendInFlight ? null : () => _pickModel(palette),
          child: Container(
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
            decoration: BoxDecoration(
              color: isAmoo
                  ? palette.primary.withValues(alpha: 0.16)
                  : palette.surfaceHigh,
              borderRadius: BorderRadius.circular(AppRadius.pill),
              border: Border.all(
                color: isAmoo ? palette.primary : palette.stroke,
                width: AppStroke.thin,
              ),
            ),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(
                  isAmoo ? Icons.forum : Icons.assistant,
                  size: 13,
                  color: isAmoo ? palette.primary : palette.textSecondary,
                ),
                const SizedBox(width: 4),
                Flexible(
                  child: Text(
                    label,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: AppText.label.copyWith(
                      color: isAmoo ? palette.primary : palette.textSecondary,
                    ),
                  ),
                ),
              ],
            ),
          ),
        );
      },
    );
  }

  Widget _sendButton(AppPalette palette) {
    // 只订阅 _input：_canSend 里的 _busy 每次改动都发生在 setState 里
    // （_dispatchSend / _sendRemote 的 finally），整屏重建会把它带下来。
    // 原来靠 initState 里那个 `_input.addListener(() => setState(() {}))`
    // 撑住禁用态——那是每敲一个键重建整个聊天屏，代价与收益差太远。
    return ValueListenableBuilder<TextEditingValue>(
      valueListenable: _input,
      builder: (ctx, _, _) {
        final ready = _canSend;
        final steerReady = _canSteer;
        final canStop = _activeCancelToken != null;
        // 回合进行中：发送按钮进 steer 态（注入当前回合），区别于空闲时的新开一轮。
        final onTap = canStop
            ? _stopActiveAmooTurn
            : steerReady
            ? _sendSteer
            : (ready ? _sendMessage : null);
        return PressableScale(
          onTap: onTap,
          child: Container(
            width: 44,
            height: 44,
            decoration: BoxDecoration(
              shape: BoxShape.circle,
              gradient: (!_busy && (ready || steerReady))
                  ? AppGradients.brand
                  : null,
              color: _busy
                  ? palette.error
                  : (ready || steerReady)
                  ? null
                  : palette.surfaceHigh,
              boxShadow: !_busy && (ready || steerReady)
                  ? AppShadows.glowPrimary
                  : null,
            ),
            child: Icon(
              _busy
                  ? Icons.stop
                  : steerReady
                  ? Icons.send_rounded
                  : Icons.send_rounded,
              size: 22,
              color: _busy || ready || steerReady
                  ? Colors.white
                  : palette.textFaint,
            ),
          ),
        );
      },
    );
  }

  /// 回合进行中且输入非空 → 发送按钮进 steer 态（注入当前回合而非新开一轮）。
  bool get _canSteer =>
      _input.text.trim().isNotEmpty &&
      _activeTurn != null &&
      !_mainSendInFlight;

  bool get _canSend =>
      (_input.text.trim().isNotEmpty || _pendingAttachments.isNotEmpty) &&
      !_busy &&
      _activeTurn == null &&
      !_mainSendInFlight;

  // ==================== Welcome ====================

  Widget _welcome(AppPalette palette) {
    // ConstrainedBox 兜底：内容矮于视口时居中，高于视口时可完整滚动，
    // 不会像 mainAxisAlignment.center 那样把顶部裁进不可滚动区。
    return LayoutBuilder(
      builder: (context, constraints) => SingleChildScrollView(
        padding: const EdgeInsets.symmetric(
          horizontal: AppSpacing.page,
          vertical: AppSpacing.section,
        ),
        child: ConstrainedBox(
          constraints: BoxConstraints(minHeight: constraints.maxHeight),
          child: Column(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              _enterItem(0, _heroLogo()),
              const SizedBox(height: AppSpacing.page + 4),
              _enterItem(
                1,
                Text(
                  'khy-os 助手',
                  style: AppText.title.copyWith(color: palette.textPrimary),
                ),
              ),
              const SizedBox(height: AppSpacing.dense + 2),
              _enterItem(
                2,
                Text(
                  _mode == AppMode.standalone ||
                          (_cfg?.isAmooLocalProvider ?? false)
                      ? '独立模式 · 本机执行'
                      : '远程模式 · khy-os 后端',
                  style: AppText.secondary.copyWith(
                    color: palette.textSecondary,
                  ),
                ),
              ),
              const SizedBox(height: AppSpacing.page + 4),
              _enterItem(3, _exampleChips(palette)),
              const SizedBox(height: AppSpacing.section),
              _enterItem(4, _welcomeGrid(palette)),
            ],
          ),
        ),
      ),
    );
  }

  /// 进场错峰一步：fade 0→1 + 12dp 上移，随元素序号推迟起拍。
  Widget _enterItem(int index, Widget child) {
    final raw = index * 0.18;
    final start = raw > 0.8 ? 0.8 : raw;
    return AnimatedBuilder(
      animation: _enterAnim,
      builder: (context, _) {
        final t = CurvedAnimation(
          parent: _enterAnim,
          curve: Interval(start, 1, curve: AppCurves.standard),
        ).value;
        return Opacity(
          opacity: t,
          child: Transform.translate(
            offset: Offset(0, 12 * (1 - t)),
            child: child,
          ),
        );
      },
    );
  }

  Widget _heroLogo() {
    // 首屏品牌块：墨黑底 + 琥珀主标。
    return const KhyBrandTile(
      size: 72,
      radius: AppRadius.large,
      markScale: 0.66,
    );
  }

  /// 示例问题补上「能做什么」的表达；点击直接填入输入框并聚焦。
  Widget _exampleChips(AppPalette palette) {
    const examples = <String>['帮我打开微信', '截屏看看这页', '帮我算 358×27'];
    return SizedBox(
      width: double.infinity,
      child: SingleChildScrollView(
        scrollDirection: Axis.horizontal,
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            for (var i = 0; i < examples.length; i++)
              Padding(
                padding: EdgeInsets.only(
                  right: i == examples.length - 1 ? 0 : AppSpacing.dense,
                ),
                child: PressableScale(
                  onTap: () {
                    _input.text = examples[i];
                    _inputFocus.requestFocus();
                  },
                  child: Container(
                    height: 32,
                    padding: const EdgeInsets.symmetric(
                      horizontal: AppSpacing.inner,
                    ),
                    alignment: Alignment.center,
                    decoration: BoxDecoration(
                      color: palette.surfaceHigh,
                      borderRadius: BorderRadius.circular(AppRadius.pill),
                      border: Border.all(
                        color: palette.stroke,
                        width: AppStroke.thin,
                      ),
                    ),
                    child: Text(
                      examples[i],
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: AppText.label.copyWith(color: palette.textPrimary),
                    ),
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }

  /// 2×2 等高网格：第四张卡不再被裁出视口。行内 stretch 保证同排卡片等高。
  ///
  /// IntrinsicHeight 不能省：Column 给 Row 的是无界高度，stretch 在没有有界
  /// 高度时直接抛 "BoxConstraints forces an infinite height"，整屏布不出来。
  Widget _welcomeGrid(AppPalette palette) {
    return IntrinsicHeight(
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Expanded(
            child: _welcomeCard(
              Icons.open_in_new,
              '打开应用',
              '打开微信、浏览器、设置等',
              palette.primary,
              palette,
            ),
          ),
          const SizedBox(width: AppSpacing.cardGap),
          Expanded(
            child: _welcomeCard(
              Icons.screenshot,
              '截屏分析',
              '截取屏幕并理解内容',
              palette.accent,
              palette,
            ),
          ),
        ],
      ),
    );
  }

  Widget _welcomeCard(
    IconData icon,
    String title,
    String sub,
    Color tone,
    AppPalette palette, {
    VoidCallback? onTap,
  }) {
    final card = Container(
      padding: const EdgeInsets.all(AppSpacing.cardPad),
      decoration: BoxDecoration(
        color: palette.surface,
        borderRadius: BorderRadius.circular(AppRadius.large),
        border: Border.all(color: palette.stroke, width: AppStroke.thin),
        boxShadow: [
          BoxShadow(
            color: palette.textPrimary.withValues(alpha: 0.04),
            blurRadius: 12,
            offset: const Offset(0, 2),
          ),
        ],
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: [
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Container(
                width: 48,
                height: 48,
                decoration: BoxDecoration(
                  color: tone.withValues(alpha: 0.14),
                  borderRadius: BorderRadius.circular(AppRadius.small),
                ),
                child: Icon(icon, size: 22, color: tone),
              ),
              const Spacer(),
              if (onTap != null)
                Icon(Icons.chevron_right, size: 18, color: palette.textFaint),
            ],
          ),
          const SizedBox(height: AppSpacing.inner),
          Text(
            title,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: AppText.cardTitle.copyWith(color: palette.textPrimary),
          ),
          const SizedBox(height: 2),
          Text(
            sub,
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
            style: AppText.secondary.copyWith(color: palette.textSecondary),
          ),
        ],
      ),
    );
    if (onTap == null) return card;
    return PressableScale(onTap: onTap, child: card);
  }

  // ==================== 工作空间选择 ====================

  /// 新建对话时挑工作目录。返回挑中的根，或 null（没挑 / 取消）。
  ///
  /// 取消与"没挑"给同一个值是有意的：两者都意味着用 App 既有默认，
  /// 行为一字不变。区分它们只会让调用方多一个没有后果的分支。
  Future<String?> _pickWorkspaceRoot() async {
    final choices = await WorkspaceChoices.load();
    if (!mounted) return null;
    return showModalBottomSheet<String>(
      context: context,
      isScrollControlled: true,
      builder: (ctx) => WorkspacePickerSheet(choices: choices),
    );
  }

  /// 长按会话项：显示这个对话的文件落在哪，可复制，可尝试跳转。
  Future<void> _showConversationLocations(ConversationSummary conv) async {
    final workDir = await FileService.getWorkDir();
    if (!mounted) return;
    final logDir = await AppLogger().logDirectoryPath();
    if (!mounted) return;

    final effective = ConversationWorkspace.effectiveRoot(conv.workspaceRoot);
    final rows = <LocRow>[
      LocRow(
        label: '工作目录',
        value: ConversationWorkspace.describeRoot(conv.workspaceRoot),
        copyable: effective ?? '',
        copyHint: effective == null ? '没挑根，没有可复制的路径' : null,
      ),
      LocRow(
        label: 'App 文件工具根目录',
        value: workDir['path']?.toString() ?? '(读不到)',
        copyable: workDir['path']?.toString() ?? '',
        // isAppPrivate 由原生侧说，不用 Dart 猜：猜错的后果是告诉用户
        // "看得见"而实际在私有目录，比不提示更糟。
        copyHint: workDir['isAppPrivate'] == true
            ? 'list_files / read_file / write_file 实际生效的根（App 私有目录，文件管理器看不到）'
            : 'list_files / read_file / write_file 实际生效的根',
      ),
      LocRow(label: '日志目录', value: logDir, copyable: logDir),
      const LocRow(
        label: '对话库',
        value: 'FlutterSecureStorage（系统安全存储，无文件路径）',
        copyHint: '加密存储，没有可直接跳转的路径',
      ),
    ];

    if (!mounted) return;
    await showModalBottomSheet<void>(
      context: context,
      builder: (ctx) => LocationsSheet(rows: rows),
    );
  }

  Widget _buildDrawer(ColorScheme cs) {
    return Drawer(
      child: SafeArea(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Padding(
              padding: const EdgeInsets.all(16),
              child: Row(
                children: [
                  const KhyBrandTile(size: 28, radius: AppRadius.small),
                  const SizedBox(width: 8),
                  Text(
                    '会话列表',
                    style: AppText.cardTitle.copyWith(color: cs.onSurface),
                  ),
                ],
              ),
            ),
            const Divider(height: 1),
            ListTile(
              leading: Icon(Icons.add_comment, color: cs.primary, size: 22),
              title: const Text('新对话'),
              onTap: () async {
                Navigator.pop(context);
                // 先清状态再挑目录：取消也要得到一个干净的新对话，
                // 而不是把上一个对话的工作目录带过来。
                setState(() {
                  _rows.clear();
                  _rows.clearToolCards();
                  _structuredTurns.clear();
                  _envelopeBuffer.reset();
                  _currentConvId =
                      'conv_${DateTime.now().millisecondsSinceEpoch}';
                  _currentTitle = '新对话';
                  _currentWorkspaceRoot = null;
                  _currentSyncOverride = null;
                  _currentSyncState = null;
                });
                final picked = await _pickWorkspaceRoot();
                if (!mounted) return;
                setState(() => _currentWorkspaceRoot = picked);
                // 挑了才同步。取消 = picked 为 null = 恢复 App 私有目录，
                // 这正是新对话该有的状态。
                await _applyWorkspaceRoot(picked);
              },
            ),
            const Divider(height: 1),
            Expanded(
              child: _conversations.isEmpty
                  ? Center(
                      child: Column(
                        mainAxisAlignment: MainAxisAlignment.center,
                        children: [
                          Icon(
                            Icons.chat_bubble_outline,
                            size: 40,
                            color: cs.outlineVariant,
                          ),
                          const SizedBox(height: 8),
                          Text(
                            '暂无历史会话',
                            style: AppText.secondary.copyWith(
                              color: AppPalette.of(context).textFaint,
                            ),
                          ),
                        ],
                      ),
                    )
                  : ListView.builder(
                      itemCount: _conversations.length,
                      itemBuilder: (context, index) {
                        final conv = _conversations[index];
                        final isActive = conv.id == _currentConvId;
                        final palette = AppPalette.of(context);
                        final syncStatus = _syncStatusOf(
                          override: conv.syncToDesktop,
                          lastState: conv.syncState,
                        );
                        return ListTile(
                          leading: Icon(
                            isActive
                                ? Icons.chat_bubble
                                : Icons.chat_bubble_outline,
                            size: 18,
                            color: isActive ? cs.primary : cs.onSurfaceVariant,
                          ),
                          title: Text(
                            conv.title.isEmpty ? '新对话' : conv.title,
                            style: AppText.body.copyWith(
                              fontWeight: isActive ? FontWeight.w700 : null,
                              color: isActive ? cs.primary : cs.onSurface,
                            ),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                          // 副标题带同步词：列表是用户唯一能一眼扫完全部对话的地方，
                          // 状态只放在打开后的页面上，关掉的对话就再也看不见了。
                          subtitle: Text(
                            '${conv.messageCount} 条消息 · ${ConversationSync.label(syncStatus)}',
                            style: AppText.secondary.copyWith(
                              color: palette.textSecondary,
                            ),
                          ),
                          trailing: Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Icon(
                                _syncIcon(syncStatus),
                                size: 14,
                                color: _syncColor(syncStatus, palette),
                              ),
                              IconButton(
                                icon: Icon(
                                  Icons.delete,
                                  size: 16,
                                  color: cs.onSurfaceVariant,
                                ),
                                onPressed: () => _deleteConversation(conv.id),
                              ),
                            ],
                          ),
                          onTap: () => _loadConversation(conv.id),
                          // 长按看这个对话的文件落在哪。短按仍然是加载——
                          // 两个手势分开，不会因为加了长按就改变最常用的那个。
                          onLongPress: () => _showConversationLocations(conv),
                        );
                      },
                    ),
            ),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
              child: Text(
                '${_conversations.length} 个会话',
                style: AppText.secondary.copyWith(
                  color: AppPalette.of(context).textSecondary,
                ),
              ),
            ),
            const Divider(height: 1),
            ListTile(
              leading: Icon(Icons.forum_outlined, color: cs.primary, size: 22),
              title: const Text('Amoo 聊天记录'),
              subtitle: const Text('查看 Amoo 的历史会话与消息（只读镜像）'),
              onTap: () {
                Navigator.pop(context);
                Navigator.push(
                  context,
                  MaterialPageRoute(
                    builder: (_) => const AmooMirrorListScreen(),
                  ),
                );
              },
            ),
          ],
        ),
      ),
    );
  }

  // ==================== Helpers ====================

  void _addSystemMsg(String text) {
    setState(() {
      _msgs.add(
        ChatMessage(
          id: DateTime.now().millisecondsSinceEpoch.toString(),
          conversationId: _currentConvId,
          role: MessageRole.assistant,
          content: text,
          timestamp: DateTime.now(),
        ),
      );
    });
    _scrollToBottom();
  }

  void _setContent(String id, String c) {
    _rows.setContent(id, c);
    _scrollToBottom();
  }

  void _appendContent(String id, String chunk) {
    _rows.appendContent(id, chunk);
    _scrollToBottom();
  }

  void _showError(String title, String msg) {
    _logger.w(LogCategory.ui, title, details: {'message': msg});
    _addSystemMsg('$title\n$msg');
  }

  /// 自动贴底的最小间隔。
  ///
  /// 原来每个 chunk 都调一次 animateTo(200ms)：上一次动画还没走到底就被取消重来，
  /// 于是流式期间滚动**永远**落后于内容——这就是流式滚动抖动/发涩的直接来源。
  /// 改成「至多每 200ms 起一次 + 尾部补一次」：动画能走完，chunk 停了之后仍然
  /// 保证落在最后一格。贴底本身的行为不变（仍然不判断用户是否在上滚，那是个
  /// 独立的既有问题，本轮不动）。
  static const _autoScrollInterval = Duration(milliseconds: 200);
  DateTime _lastAutoScroll = DateTime.fromMillisecondsSinceEpoch(0);
  Timer? _autoScrollTimer;

  void _scrollToBottom() {
    final since = DateTime.now().difference(_lastAutoScroll);
    if (since >= _autoScrollInterval) {
      _lastAutoScroll = DateTime.now();
      _runScrollToBottom();
      return;
    }
    // 尾部补一次：chunk 流停了之后必须落到最后一格，不能停在半路。
    _autoScrollTimer ??= Timer(_autoScrollInterval - since, () {
      _autoScrollTimer = null;
      _lastAutoScroll = DateTime.now();
      _runScrollToBottom();
    });
  }

  void _runScrollToBottom() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (_scroll.hasClients) {
        _scroll.animateTo(
          _scroll.position.maxScrollExtent + 200,
          duration: const Duration(milliseconds: 200),
          curve: Curves.easeOut,
        );
      }
    });
  }

  Future<void> _testConn() async {
    if (_cfg == null) return;
    // Debounce: 10s 内不重复测试
    if (DateTime.now().difference(_lastTestTime) < _testDebounce) {
      _logger.i(LogCategory.network, '测试冷却中，跳过');
      return;
    }
    _lastTestTime = DateTime.now();
    setState(() => _connStatus = 'testing');
    try {
      final d = Dio(
        BaseOptions(
          connectTimeout: const Duration(seconds: 10),
          receiveTimeout: const Duration(seconds: 10),
        ),
      );
      final resp = await d.get(
        '${_cfg!.baseUrl}/models',
        options: Options(
          headers: await ZenGate.requestHeaders(
            baseUrl: _cfg!.baseUrl,
            apiKey: _cfg!.effectiveApiKey,
          ),
          // 收下所有状态码自己判：validateStatus 放行 4xx 再一律当成功，
          // 会让 403 显示「已连接」——那是假成功，不是乐观。
          validateStatus: (s) => s != null,
        ),
      );
      if (isSuccessful(resp.statusCode)) {
        setState(() => _connStatus = 'connected');
      } else {
        // 状态码之外的病因（指纹/地区/配额）只有正文认得出来。
        final verdict = classify(resp.statusCode, bodyFromData(resp.data));
        setState(() => _connStatus = null);
        _addSystemMsg(verdict.message);
      }
    } on DioException catch (e) {
      if (e.type == DioExceptionType.connectionError &&
          e.message?.contains('Failed host lookup') == true) {
        setState(() => _connStatus = 'dns_error');
      } else {
        setState(() => _connStatus = 'network_error');
      }
    }
  }

  String _handleDioErr(DioException e) {
    final url = e.requestOptions.path;
    final status = e.response?.statusCode;
    final body = bodyFromData(e.response?.data);
    final verdict = classify(status, body);

    // 免费档的配额/指纹/地区三类，与「限流 429」看起来都是 4xx，但重试无用：
    // 配额按出口 IP 计，指纹和地区封锁换 key 也不会好。所以必须在 429 退避
    // 分支之前分开——否则手机上会一直显示"已自动切换并重试"。
    if (verdict.kind == ZenErrorKind.freeUsageLimit ||
        verdict.kind == ZenErrorKind.freeTier ||
        verdict.kind == ZenErrorKind.region) {
      _consecutive429 = 0;
      _logger.recordError(
        code: ErrorCode.forHttpStatus(status ?? 0),
        message: verdict.message,
        category: LogCategory.api,
        context: {
          'url': url,
          'status': status?.toString() ?? '',
          'kind': verdict.kind.name,
        },
        exception: e,
      );
      return verdict.message;
    }

    // 上游明文说这个模型下线/不支持：记进账本，下次列表里就不再出现。
    // 门在 recordFromUpstreamError 里（只认 401/404/410 + 明文），这里不判。
    if (verdict.kind == ZenErrorKind.modelUnsupported && _cfg != null) {
      unawaited(
        ZenModelCatalog.recordFromUpstreamError(
          status: status,
          body: body,
          modelId: _cfg!.model,
        ),
      );
    }

    // 429 限流：指数退避 + 自动切换备用 provider
    if (status == 429) {
      _consecutive429++;
      final backoffSec = _consecutive429 * 5;
      _logger.recordError(
        code: ErrorCode.rateLimit,
        message: '限流 429：第 $_consecutive429 次，退避 ${backoffSec}s',
        category: LogCategory.api,
        context: {'url': url, 'attempt': _consecutive429},
        exception: e,
      );
      if (_consecutive429 >= 2) {
        _autoFailover();
        return '当前 provider 限流，已自动切换到备用。请重试。';
      } else {
        return '请求过频 (429)：等待 ${backoffSec}s 后重试';
      }
    }

    // 非 429 错误重置计数器
    _consecutive429 = 0;

    // DNS 失败
    if (e.type == DioExceptionType.connectionError &&
        e.message?.contains('Failed host lookup') == true) {
      _logger.recordError(
        code: ErrorCode.dns,
        message: 'DNS 解析失败：无法连接 $url',
        category: LogCategory.network,
        context: {'url': url, 'type': 'connection_error'},
        exception: e,
      );
      setState(() => _connStatus = 'dns_error');
      return 'DNS 解析失败：无法连接。检查网络后重试';
    }

    String errorCode;
    String userMsg;
    switch (e.type) {
      case DioExceptionType.connectionError:
        errorCode = ErrorCode.connection;
        userMsg = '网络连接失败：请检查 Wi-Fi 或移动数据';
        break;
      case DioExceptionType.connectionTimeout:
        errorCode = ErrorCode.timeout;
        userMsg = '连接超时：服务器响应慢，请稍后重试';
        break;
      case DioExceptionType.receiveTimeout:
        errorCode = ErrorCode.timeout;
        userMsg = '响应超时：服务器处理时间过长';
        break;
      case DioExceptionType.badResponse:
        final code = status ?? 0;
        errorCode = ErrorCode.forHttpStatus(code);
        // 认得出的病按识别出的原因说；认不出才退回状态码通用文案。
        userMsg = verdict.kind == ZenErrorKind.unknown
            ? 'API 返回 $code：${_describeHttpStatus(code)}'
            : verdict.message;
        if (code == 404) {
          userMsg = '404：模型 "$_cfg?.model" 在 $url 不存在。请检查模型名称或切换 provider';
        }
        break;
      case DioExceptionType.unknown:
        errorCode = ErrorCode.unknown;
        final msg = e.message ?? '';
        if (msg.contains('connection abort') ||
            msg.contains('Software caused')) {
          userMsg = '连接中断：服务器断开，正在自动重试...';
        } else {
          userMsg = '请求异常：${msg.isNotEmpty ? msg : "未知错误，请重试"}';
        }
        break;
      default:
        errorCode = ErrorCode.unknown;
        userMsg = '请求失败：请重试';
    }

    _logger.recordError(
      code: errorCode,
      message: userMsg,
      category: LogCategory.network,
      context: {
        'url': url,
        'type': e.type.name,
        'status': status?.toString() ?? '',
        'mode': _mode.name,
      },
      exception: e,
    );
    return userMsg;
  }

  String _describeHttpStatus(int code) {
    switch (code) {
      case 400:
        return '请求参数错误，请检查模型名称';
      case 401:
        return 'API Key 无效或过期，请在设置中更新';
      case 403:
        return '权限不足：该 API Key 无权访问此模型';
      case 404:
        return '模型不存在：请检查模型名称拼写';
      case 429:
        return '请求过频：请等待片刻或降低请求频率';
      case 500:
        return '服务器内部错误：请稍后重试';
      case 502:
        return '网关错误：API 服务暂不可用';
      case 503:
        return '服务不可用：请稍后重试';
      case 504:
        return '网关超时：服务器响应过慢';
      default:
        return '未知错误';
    }
  }

  /// 自动切换到下一个未尝试的可用 provider
  void _autoFailover() {
    final currentUrl = _cfg?.baseUrl ?? '';

    // 把当前 provider 加入已尝试列表
    if (currentUrl.isNotEmpty && !_triedProviders.contains(currentUrl)) {
      _triedProviders.add(currentUrl);
    }

    _logger.i(
      LogCategory.api,
      '触发自动切换 provider',
      details: {'tried': _triedProviders, 'current': currentUrl},
    );

    // 找一个未尝试过的、能发请求的 provider。canSend 而不是 hasKey：免费档
    // 的 bearer 是 public，hasKey 对它恒 false——原判据让候选集永远是空的，
    // 于是每次都落到「所有可用 provider 均不可用」。
    final next = BuiltInKeys.providers.values.firstWhere(
      (p) =>
          p.canSend &&
          p.baseUrl != currentUrl &&
          !_triedProviders.contains(p.baseUrl),
      orElse: () => const BuiltInProvider(
        baseUrl: '',
        apiKey: '',
        defaultModel: '',
        models: [],
      ),
    );

    if (next.baseUrl.isEmpty) {
      // 所有 provider 都试过了，重置并提示用户
      _triedProviders.clear();
      _logger.w(LogCategory.api, '所有 provider 均已尝试，无法切换');
      _addSystemMsg('所有可用 provider 均不可用，请检查网络或稍后再试。');
      return;
    }

    // 切换到新 provider
    setState(() {
      _cfg = _cfg!.copyWith(baseUrl: next.baseUrl, model: next.defaultModel);
      _connStatus = null;
    });
    AppConfig.save(baseUrl: next.baseUrl, model: next.defaultModel);
    _logger.i(
      LogCategory.api,
      '已切换到: ${next.baseUrl}',
      details: {
        'from': currentUrl,
        'to': next.baseUrl,
        'model': next.defaultModel,
      },
    );
    _addSystemMsg('已自动切换到备用 provider（${next.baseUrl}），请重试。');
  }

  Color _statusColor(AppPalette palette) {
    if (_chatTarget.value == ActiveDriverNotifier.kAssistantDriverId &&
        (_cfg?.isAmooLocalProvider ?? false)) {
      return palette.success;
    }
    switch (_connStatus) {
      case 'connected':
        return palette.success;
      case 'testing':
        return palette.warning;
      case 'dns_error':
      case 'network_error':
        return palette.error;
      default:
        return palette.textFaint;
    }
  }

  String _statusText() {
    if (_chatTarget.value == ActiveDriverNotifier.kAssistantDriverId &&
        (_cfg?.isAmooLocalProvider ?? false)) {
      return '本机';
    }
    switch (_connStatus) {
      case 'connected':
        return '已连接';
      case 'testing':
        return '测试中';
      case 'dns_error':
        return 'DNS 错误';
      case 'network_error':
        return '网络错误';
      default:
        return '未连接';
    }
  }

  String get _assistantDisplayName =>
      widget.embeddedInConsole ? '本地助手' : 'Amoo';

  /// 单行顶栏里的「谁在回答」。
  ///
  /// 2026-12-03 顶栏由三行并一行后，模型名与标题共用同一行宽度，所以措辞
  /// 压短：「本地模型 · 」→「本机 · 」，「远程模式 · 」→「远程 · 」。语义不变，
  /// 完整说明仍在设置页与「能力与快捷操作」面板里。
  String _currentModelLabel() {
    final target = _chatTarget.value;
    if (target != ActiveDriverNotifier.kAssistantDriverId) {
      // 顶栏说的也是「谁在回答」：这里写着模型名而回复来自 driver，
      // 正是 2026-12-01 那张实拍的上半截。
      return AppDriverRegistry.displayName(target);
    }
    if (_cfg == null) return '未配置';
    if (_cfg!.isAmooLocalProvider) {
      final model = _cfg!.model.trim();
      final who = widget.embeddedInConsole ? '本机' : 'Amoo';
      return model.isEmpty ? who : '$who · $model';
    }
    if (_mode == AppMode.remote) {
      return '远程 · khy-os 后端';
    }
    final provider = BuiltInKeys.matchBaseUrl(_cfg!.baseUrl);
    final model = _cfg!.model.isEmpty ? '默认' : _cfg!.model;
    if (provider != null) {
      return '$provider · $model';
    }
    // 自定义端点只露 host[:port]：整条 URL 会把单行顶栏挤爆（2026-12-03 实拍）。
    final uri = Uri.tryParse(_cfg!.baseUrl);
    final host = (uri == null || uri.host.isEmpty)
        ? _cfg!.baseUrl
        : (uri.hasPort ? '${uri.host}:${uri.port}' : uri.host);
    return '$host · $model';
  }

  // ── Approval for dangerous commands ─────────────────────────────

  /// 「高危但合法」的命令形态：这些**要问用户**才执行。
  ///
  /// 为什么这张表是子串匹配，而「危险模式」判定不是：这张表答的是
  /// 「这条命令该不该先问一声」，表里的形态（mkfs、dd、shutdown…）本来就是
  /// 固定写法；而「危险模式」判定要认得出 `rm -r -f /` 这种换个写法就变样的
  /// 命令，那必须结构化解析——见 [ShellCommandGuard]。
  static const _dangerousPatterns = [
    'rm -rf',
    'mkfs',
    'dd if=',
    'format',
    'wipe',
    'reboot',
    'shutdown',
    'halt',
    'chmod 777',
    'chown root',
    'systemctl',
    'insmod',
    'rmmod',
  ];

  /// 这条命令要不要先问用户。
  ///
  /// 三层，从硬到软：
  ///   1. 危险模式（`rm -rf /`、`chmod 777 /system`…）：**直接拒绝**，不弹框。
  ///      弹了也是白问——执行层的护栏会拒。让用户点完确认再看到一句「已拒绝」，
  ///      是自己给自己找别扭。
  ///   2. 递归删除（任意目标，如 `/storage/emulated/0/Download`）：高危但合法，
  ///      问用户。判据用结构化：`rm -r -f`、`rm --recursive` 与 `rm -rf` 是
  ///      同一个意思，却不含 `rm -rf` 这个字样。
  ///   3. 其余按 [_dangerousPatterns] 的子串清单。
  bool _isDangerousCommand(Map<String, dynamic> args) {
    final cmd = _commandOf(args);
    if (cmd.isEmpty) return false;

    if (ShellCommandGuard.isDangerous(cmd)) return false;

    for (final parsed in CommandSafety.split(cmd)) {
      if (parsed.program == 'rm' && parsed.hasRecursive) return true;
    }

    final lower = cmd.toLowerCase();
    for (final pattern in _dangerousPatterns) {
      if (lower.contains(pattern)) return true;
    }
    return false;
  }

  /// 从工具参数里把命令串取出来。
  ///
  /// 三种形态都要认：`{cmd: 'shell', command: '…'}`（android 工具）、
  /// `{name: 'exec_shell', command: '…'}` 与 `{name: 'exec_shell_elevated',
  /// args: {command: '…'}}`（内置工具）。
  String _commandOf(Map<String, dynamic> args) {
    final name = args['name']?.toString() ?? '';
    if (args['cmd'] != 'shell' &&
        name != 'exec_shell' &&
        name != 'exec_shell_elevated') {
      return '';
    }
    return args['command']?.toString() ??
        (args['args']?['command']?.toString()) ??
        '';
  }

  static const _alwaysConfirmWrites = {
    'write_file',
    'edit_file',
    'create_dir',
    'create_archive',
    'create_image',
  };

  bool _isAlwaysConfirmWrite(String toolName) =>
      _alwaysConfirmWrites.contains(toolName);

  /// These approvals are bound to one exact invocation, not to a tool name.
  /// Browser queries and WeChat message bodies can change between calls, so an
  /// auto-mode approval must never authorize a later, different payload.
  bool _requiresInvocationApproval(String toolName) => const {
    'wechat_send_file_transfer',
    'browser_search',
    'write_file',
    'edit_file',
    'create_dir',
    'create_archive',
    'create_image',
  }.contains(toolName);

  /// 这个工具这次要不要问用户。
  ///
  /// 以前这里是硬编码的 `toolName == 'exec_shell' || toolName == 'android'`，
  /// 于是两件事同时坏掉：工具自己声明的 `PermissionLevel.ask` 从来没被看过
  /// （`vision_tap` 声明了 ask，实际一次都没问过），而模式层根本不存在。
  ///
  /// 现在顺序是：模式 → 声明 → 危险命令清单。
  ///   · bypass 一律不问，这是用户显式选的；
  ///   · 工具声明了 ask 就问——声明是工具作者对这个工具说的话，本该是默认值；
  ///   · 剩下的按危险命令清单走，那是原来就有的行为，不改。
  ///
  /// 注意这里问的都是 **khy-os 自己的提示**。安卓系统那种同意框（例如
  /// MediaProjection）不归这个模式管——那不是我们的闸门，而且那条路已经改成
  /// 走无障碍服务，弹窗压根不再出现。
  /// driver 路径的授权回调。带门引擎只对 ask 工具调用本回调（危险 shell 已被
  /// gateDangerousTools 标成 ask）。判据与手动循环 _needsApproval 同序——模式→
  /// 危险命令过滤——但**不查基础引擎的 permission**：driver 引擎单独注册，
  /// 基础引擎不知道的 ask 工具（如将来注册的 vision_tap）也必须问，否则会漏。
  Future<bool> _confirmDriverTool({
    required String toolName,
    required Map<String, dynamic> params,
    String? reasoning,
  }) async {
    if (_permissionMode == PermissionMode.bypass &&
        !_isAlwaysConfirmWrite(toolName)) {
      return true;
    }
    if (_permissionMode == PermissionMode.auto &&
        !_requiresInvocationApproval(toolName) &&
        _approvedThisSession.contains(toolName)) {
      return true;
    }
    if (RemoteApprovalPolicy.requiresApproval(
      _permissionMode,
      sideEffecting: RemoteApprovalPolicy.isSideEffectingTool(toolName),
    )) {
      return _showApprovalDialog(
        toolName,
        params,
        _getToolLabel(toolName, params),
      );
    }
    if ((toolName == 'exec_shell' ||
            toolName == 'exec_shell_elevated' ||
            toolName == 'android') &&
        !_isDangerousCommand(params)) {
      return true;
    }
    final ok = await _showApprovalDialog(
      toolName,
      params,
      _getToolLabel(toolName, params),
    );
    if (ok && !_requiresInvocationApproval(toolName)) {
      _approvedThisSession.add(toolName);
    }
    return ok;
  }

  Future<bool> _needsApproval(
    String toolName,
    Map<String, dynamic> args,
  ) async {
    // A real WeChat message is an exact external action. It always asks, even
    // in bypass/auto modes, and is never cached by tool name.
    if (toolName == 'wechat_send_file_transfer') {
      final message = args['message'];
      return message is String &&
          message.trim().isNotEmpty &&
          message.length <= 2000;
    }
    if (_isAlwaysConfirmWrite(toolName)) return true;
    if (RemoteApprovalPolicy.requiresApproval(
      _permissionMode,
      sideEffecting: RemoteApprovalPolicy.isSideEffectingTool(toolName),
    )) {
      return true;
    }
    if (_permissionMode == PermissionMode.bypass) return false;
    if (_toolEngine.getPermission(toolName) == PermissionLevel.ask) {
      // auto 档：普通工具本次会话只问一次；参数绑定型工具每次都要问。
      if (_permissionMode == PermissionMode.auto &&
          !_requiresInvocationApproval(toolName) &&
          _approvedThisSession.contains(toolName)) {
        return false;
      }
      return true;
    }
    // 为什么把 `exec_shell_elevated` 也算进来：它走 提权代理 提权通道，
    // 爆炸半径比普通 shell 大（能碰的东西更多），可它从来没被问过——
    // 危险命令清单只认 `exec_shell` 和 `android`，于是**最危险的那个工具
    // 恰好是唯一不问用户的那个**。
    if (toolName == 'exec_shell' ||
        toolName == 'exec_shell_elevated' ||
        toolName == 'android') {
      return _isDangerousCommand(args);
    }
    return false;
  }

  String _uiApprovalDetail(String toolName, Map<String, dynamic> args) {
    final lines = <String>[];
    if (toolName == 'ui.authorize_task') {
      lines.add('目标：${args['target'] ?? ''}');
      lines.add(
        '允许包名：${(args['allowed_packages'] as List? ?? const []).join('、')}',
      );
      lines.add(
        '允许显示器：${(args['allowed_display_ids'] as List? ?? const []).join('、')}',
      );
      lines.add(
        '预算：最多 ${args['max_steps'] ?? 0} 步 / ${args['max_writes'] ?? 0} 次输入',
      );
      lines.add(
        '动作范围：${(args['allowed_action_kinds'] as List? ?? const []).join('、')}',
      );
      lines.add(
        '验收条件：${(args['acceptance_criteria'] as List? ?? const []).join('；')}',
      );
    } else {
      lines.add('类型：${args['kind'] ?? ''}');
      lines.add('目标：${args['target'] ?? ''}');
      lines.add('应用：${args['package_name'] ?? ''}');
      lines.add('显示器：${args['display_id'] ?? ''}');
      if (args['direction'] != null) lines.add('方向：${args['direction']}');
      if (args['app_query'] != null) lines.add('启动应用：${args['app_query']}');
      if (args['text_digest'] != null) {
        lines.add('输入内容摘要：${args['text_digest']}（原始内容不展示）');
      }
    }
    return lines.join('\n');
  }

  Future<bool> _showApprovalDialog(
    String toolName,
    Map<String, dynamic> args,
    String label,
  ) async {
    if (!mounted) return false;
    if (toolName == 'wechat_send_file_transfer') {
      final message = args['message'];
      if (message is! String ||
          message.trim().isEmpty ||
          message.length > 2000) {
        return false;
      }
      return showWechatSendApprovalDialog(context, message: message);
    }
    final isShell = const {
      'exec_shell',
      'exec_shell_elevated',
      'android',
    }.contains(toolName);
    final isArtifactWrite =
        toolName == 'create_archive' || toolName == 'create_image';
    final isWrite = _isAlwaysConfirmWrite(toolName);
    final auditPath = (args['targetPath'] ?? args['path'] ?? '').toString();
    if (isWrite) {
      await AuditLog.instance.record(
        AuditSource.ai,
        '${toolName}_approval',
        auditPath,
        detail: 'requested',
      );
    }
    final rawCmd =
        args['command']?.toString() ??
        (args['args']?['command']?.toString()) ??
        label;
    final isBrowserSearch = toolName == 'browser_search';
    final isUiTask =
        toolName == 'ui.authorize_task' || toolName == uiActionToolName;
    final query = args['query']?.toString() ?? '';
    var detail = isBrowserSearch ? query : rawCmd;
    if (isUiTask) {
      detail = _uiApprovalDetail(toolName, args);
    } else if (isArtifactWrite) {
      final preflight = await preflightArtifactTool(toolName, args);
      if (!mounted) return false;
      if (preflight['ok'] != true) {
        final message = preflight['message']?.toString() ?? '产物预检失败';
        await AuditLog.instance.record(
          AuditSource.ai,
          '${toolName}_approval',
          auditPath,
          detail: message,
          ok: false,
        );
        if (!mounted) return false;
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(message)));
        return false;
      }
      detail = preflight['summary']?.toString() ?? detail;
    } else if (isWrite) {
      detail = label;
      if (toolName == 'write_file' || toolName == 'edit_file') {
        final path = (args['path'] ?? '').toString();
        final beforeResult = await FileService.readFile(path);
        final before = beforeResult['success'] == true
            ? beforeResult['content']?.toString()
            : null;
        if (before == null) {
          detail = '$label\n无法读取原文件，不能生成完整 diff；执行将按上述参数修改目标。';
        } else {
          final after = toolName == 'write_file'
              ? args['content']?.toString() ?? ''
              : (args['replaceAll'] == true
                    ? before.replaceAll(
                        args['oldText']?.toString() ?? '',
                        args['newText']?.toString() ?? '',
                      )
                    : before.replaceFirst(
                        args['oldText']?.toString() ?? '',
                        args['newText']?.toString() ?? '',
                      ));
          final diff = WriteDiffBuilder.build(
            filePath: path,
            before: before,
            after: after,
          );
          if (diff == null) {
            detail = '$label\n内容无变化。';
          } else {
            final preview = diff.rows
                .take(12)
                .map((row) => '${row.kind} ${row.text}')
                .join('\n');
            detail =
                '$label\n+${diff.added} -${diff.removed}${diff.truncated ? ' · 已截断' : ''}\n$preview';
          }
        }
      }
    }
    if (!mounted) return false;
    final cs = Theme.of(context).colorScheme;
    final accent = isShell ? cs.error : cs.primary;
    return showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Row(
          children: [
            Icon(
              isShell
                  ? Icons.warning_amber_rounded
                  : Icons.check_circle_outline,
              color: accent,
              size: 24,
            ),
            const SizedBox(width: 8),
            Text(
              isUiTask
                  ? (toolName == 'ui.authorize_task'
                        ? 'UI 任务授权'
                        : '高风险 UI 动作确认')
                  : (isShell ? '危险命令确认' : '操作确认'),
            ),
          ],
        ),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              isUiTask
                  ? (toolName == 'ui.authorize_task'
                        ? '将授权以下跨 App UI 任务：'
                        : '将执行以下精确 UI 动作：')
                  : (isShell ? '即将执行以下命令：' : '即将执行以下操作：'),
              style: AppText.body.copyWith(color: cs.onSurface),
            ),
            const SizedBox(height: 8),
            Container(
              padding: const EdgeInsets.all(8),
              decoration: BoxDecoration(
                color: accent.withValues(alpha: 0.08),
                borderRadius: BorderRadius.circular(AppRadius.small),
                // 状态描边取状态色 35%（DESIGN-UI §4），不再用淡灰描边。
                border: Border.all(color: accent.withValues(alpha: 0.35)),
              ),
              child: Text(
                isBrowserSearch
                    ? detail
                    : (detail.length > (isWrite || isUiTask ? 1200 : 200)
                          ? '${detail.substring(0, isWrite || isUiTask ? 1200 : 200)}...'
                          : detail),
                style: AppText.cardTitleNarrow.copyWith(
                  fontFamily: isShell ? 'monospace' : null,
                ),
              ),
            ),
            const SizedBox(height: 8),
            Text(
              isShell ? '此操作可能影响系统，请确认你了解风险。' : '请确认操作内容符合你的意图。',
              style: AppText.secondary.copyWith(color: cs.onSurfaceVariant),
            ),
          ],
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: Text('取消', style: TextStyle(color: cs.onSurfaceVariant)),
          ),
          ElevatedButton(
            onPressed: () => Navigator.pop(ctx, true),
            style: ElevatedButton.styleFrom(backgroundColor: accent),
            child: const Text('批准执行'),
          ),
        ],
      ),
    ).then((v) async {
      final approved = v ?? false;
      if (isWrite) {
        await AuditLog.instance.record(
          AuditSource.ai,
          '${toolName}_approval',
          auditPath,
          detail: approved ? 'approved' : 'denied',
          ok: approved,
        );
      }
      return approved;
    });
  }

  void _feedBack(
    List<Map<String, dynamic>> messages,
    String tool,
    ToolResult result,
    bool useTextProtocol,
  ) {
    // 用户拒绝也会走同一条收口：那句「用户拒绝了该操作」同样要让模型知道
    // 事情没发生，否则它会当成失败重试，或者当成成功继续往下说。
    messages.add(
      ToolVerdictFactory.toolMessage(
        tool: tool,
        result: result,
        useTextProtocol: useTextProtocol,
        callId: '${DateTime.now().millisecondsSinceEpoch}',
      ),
    );
  }

  String _getToolLabel(String toolName, Map<String, dynamic> args) {
    switch (toolName) {
      case 'open_app':
        return '打开应用: ${args['query'] ?? ''}';
      case 'open_url':
        return '打开网址: ${args['url'] ?? ''}';
      case 'browser_search':
        return '浏览器搜索: ${args['query'] ?? ''}';
      case 'search_apps':
        return '搜索应用: ${args['query'] ?? ''}';
      case 'read_clipboard':
        return '读取剪贴板';
      case 'write_clipboard':
        return '写入剪贴板';
      case 'calculator':
        return '计算: ${args['expression'] ?? ''}';
      case 'device_info':
        return '获取设备信息';
      case 'execute_skill':
        return '执行技能: ${args['skill_name'] ?? ''}';
      case 'amoo_ask':
        return widget.embeddedInConsole ? '执行: 本地助手' : '执行: Amoo';
      case 'a11y_tap':
        return '点击: (${args['x'] ?? 0}, ${args['y'] ?? 0})';
      case 'a11y_find_and_click':
        return '查找并点击: ${args['query'] ?? ''}';
      case 'a11y_dump_ui':
        return '获取屏幕 UI 树';
      case 'a11y_list_clickable':
        return '列出可点击元素';
      case 'a11y_type_text':
        return '输入文字: ${args['text'] ?? ''}';
      case 'a11y_global_action':
        return '全局操作: ${args['action'] ?? ''}';
      case 'capture_screen':
        return '正在截取屏幕…';
      case 'write_file':
        return '写入文件: ${args['path'] ?? ''}（${(args['content'] ?? '').toString().length} 字符）';
      case 'edit_file':
        return '编辑文件: ${args['path'] ?? ''}';
      case 'create_dir':
        return '创建目录: ${args['path'] ?? ''}';
      case 'create_archive':
        final sources = args['sourcePaths'] is List
            ? args['sourcePaths'] as List
            : const [];
        return '创建压缩包: ${args['targetPath'] ?? ''} ← ${sources.length} 个来源';
      case 'create_image':
        return '生成图片: ${args['targetPath'] ?? ''} (${args['width'] ?? 512}×${args['height'] ?? 512})';
      case 'analyze_screen':
        return '正在识别屏幕内容：${args['prompt'] ?? ''}';
      case 'vision_locate':
        return '正在识别屏幕，查找「${args['target'] ?? ''}」';
      case 'vision_tap':
        return '正在识别并点击「${args['target'] ?? ''}」';
      case 'screen_recognize':
        return '正在识别屏幕（${args['method'] ?? 'auto'}）';
      case 'list_displays':
        return '正在检查主屏与副屏';
      case 'return_to_target':
        return '正在返回目标应用';
      case 'wechat_send_file_transfer':
        return '发送微信文件传输助手消息';
      case 'exec_shell':
        return '执行命令: ${args['command'] ?? ''}';
      default:
        return '执行: $toolName';
    }
  }

  /// Compress long conversations: keep last 6 messages full, summarize older ones
  List<Map<String, dynamic>> _compactHistory(
    List<Map<String, dynamic>> history,
  ) {
    if (history.length <= 8) return history;
    // Keep last 6 messages, summarize the rest
    final keep = history.sublist(history.length - 6);
    final older = history.sublist(0, history.length - 6);
    final summary = _summarizeOld(older);
    return [
      {'role': 'system', 'content': '[历史摘要] $summary'},
      ...keep,
    ];
  }

  String _summarizeOld(List<Map<String, dynamic>> msgs) =>
      summarizeHistoryTail(msgs);

  String _buildSkillsSummary() {
    final buf = StringBuffer();
    buf.writeln('## 可用工具');
    buf.writeln('');
    buf.writeln('### 应用操作');
    buf.writeln('- ui_agent: 跨 App/多步 UI 任务统一入口（观察、单步操作、验收、返回）');
    buf.writeln('- open_app: 打开任意应用（中文名/包名/URL 均可）');
    buf.writeln('- browser_search: 浏览器搜索兼容 wrapper；新跨 App 任务优先 ui_agent');
    buf.writeln('- open_url: 仅在用户明确给出网址时打开该网址');
    buf.writeln('- search_apps: 搜索已安装应用');
    buf.writeln('');
    buf.writeln('### 文件系统（工作目录 = 应用存储）');
    buf.writeln('- list_files: 列出目录内容（path="" 为根目录）');
    buf.writeln('- read_file: 读取文件内容');
    buf.writeln('- write_file: 创建/覆盖文件');
    buf.writeln('- edit_file: 精确替换文件中某段文字（oldText → newText）');
    buf.writeln('- find_files: 按 glob 模式查找文件（如 *.dart, **/*.json）');
    buf.writeln('- grep_files: 正则搜索文件内容（返回 file:line: 匹配行）');
    buf.writeln('- create_dir: 创建文件夹');
    buf.writeln('- create_archive: 创建新的 ZIP/TAR.GZ 压缩包（每次需确认，不覆盖）');
    buf.writeln('- create_image: 按绘图规格生成 PNG 图片（每次需确认，不是文生图）');
    buf.writeln('');
    buf.writeln('### 屏幕/输入');
    buf.writeln('- capture_screen: 截屏（返回 base64 图片）');
    buf.writeln('- a11y_dump_ui: 获取当前屏幕 UI 树');
    buf.writeln('- a11y_tap: 点击坐标');
    buf.writeln('- a11y_swipe: 滑动（起点别靠屏幕底部，那一段是系统返回手势）');
    buf.writeln('- a11y_type_text: 向焦点输入框输入文字');
    buf.writeln('- a11y_find_and_click: 按 text/id/class 查找并点击');
    buf.writeln('- a11y_global_action: 系统级动作（返回/主页/最近任务/通知栏）');
    buf.writeln('- a11y_list_clickable: 列出当前屏幕上所有可点击元素');
    buf.writeln('');
    buf.writeln('### 视觉定位（文字模型读不了屏幕时用）');
    buf.writeln('- vision_locate: 截图并让视觉模型找出某个元素，返回 0-1000 归一化坐标');
    buf.writeln('- vision_tap: 截图 + 定位 + 点击，一步完成');
    buf.writeln('  适用于无障碍树里看不到目标的情况（如微信等第三方 App 的界面）');
    buf.writeln(
      '- screen_recognize: UI 树 / 本机 OCR / 纯模型视觉，method=auto 自动回退，all 三种都跑',
    );
    buf.writeln('  display=main/secondary/active 或 displayId 明确主屏/副屏；每次读取实时画面');
    buf.writeln('  不确定画面在哪块屏时先调 list_displays；副屏坐标必须带同一 displayId');
    buf.writeln('  调 a11y_tap/a11y_swipe，不能点到主屏');
    buf.writeln('- return_to_target: 用户退出目标 App 后返回最近操作界面继续任务');
    buf.writeln('');
    buf.writeln('### 系统/网络');
    buf.writeln('- device_info: 设备信息');
    buf.writeln('- exec_shell: 执行 shell 命令（getprop/dumpsys/am/pm 等）');
    buf.writeln('- web_search: 联网搜索（DuckDuckGo）');
    buf.writeln('- web_fetch: 抓取网页内容');
    buf.writeln('');
    buf.writeln('### 其他');
    buf.writeln('- read_clipboard / write_clipboard: 剪贴板');
    buf.writeln('- calculator: 数学计算');
    buf.writeln('');
    buf.writeln('## 规则');
    buf.writeln('- 用户问"手机里有什么文件" → 用 list_files 列出，再 read_file 查看');
    buf.writeln('- 用户问"某个文件夹有什么" → 用 list_files(path=文件夹名)');
    buf.writeln('- 查找文件 → 用 find_files(pattern="**/*.扩展名")');
    buf.writeln('- 搜索代码/内容 → 用 grep_files(regex="关键词")');
    buf.writeln('- 打开应用 → 只用 open_app，不要试 execute_skill');
    buf.writeln('- 跨 App 或需要多步界面操作/验收 → 用 ui_agent，不要为单个 App 拼旧 a11y_*');
    buf.writeln('- browser_search 仅保留为浏览器搜索兼容 wrapper，优先 ui_agent');
    buf.writeln('- 用户要搜索网页 → 用 browser_search 或 ui_agent；不要用 open_url 猜搜索网址');
    buf.writeln('- 用户明确给出网址 → 用 open_url');
    buf.writeln('- 工具执行失败 → 直接告知用户结果，不要反复重试');
    buf.writeln('');
    buf.writeln('## 禁止捏造（严格遵守）');
    buf.writeln('- 只使用工具返回的实际数据，绝不编造文件名、应用列表、文件内容');
    buf.writeln('- 如果 list_files 返回空，就说"目录为空"，不要猜测里面有什么');
    buf.writeln('- 如果 read_file 返回了内容，就引用实际内容，不要改写或总结成别的');
    buf.writeln('- 如果工具报错，原样展示错误信息，不要假装成功');
    buf.writeln('- 无法确定的信息 → 明确说"我无法确认"，不要编造');
    buf.writeln('');
    buf.writeln(ToolProtocol.textProtocolInstructions);
    return buf.toString();
  }
}
