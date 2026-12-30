// Composition root for the floating status feature: builds the controller,
// the runner and the inbox dispatch in one place, behind a process-wide
// singleton the UI can reach without constructor plumbing.
//
// WHY A SINGLETON. The entry points are spread out (settings toggle, status
// screen navigation, main() cold start) and none of them owns the other;
// threading a controller through all three would be plumbing without a
// seam. The runner itself stays injectable for tests via [runnerFactory].
//
// WeChat transport is deliberately NOT wired here: WS2 (ilink facade →
// runner) has not landed, and wiring it would change WeChat behaviour from
// "执行端尚未接线" to "开始执行" — a scope this round does not own. Local
// tasks never touch the transport; the placeholder below only satisfies the
// runner's constructor.

import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:path_provider/path_provider.dart';

import '../config/app_config.dart';
import '../agent/agent_prompt.dart';
import '../services/app_logger.dart';
import '../services/trajectory_store.dart';
import '../tools/vision_tools.dart';
import '../wechat/wechat_task_runner.dart';
import 'floating_status_controller.dart';
import 'overlay_receipt_store.dart';
import 'overlay_task_sink.dart';
import 'screenshot_thumbnails.dart';
import 'task_state.dart';
import 'terminal_handoff.dart';

/// 微信传输占位。runner 的构造要求一个 WechatTransport，而 WS2 未落地——
/// 没有任何微信消息会进 runner，[send] 不会被调。接线落地时把真实 facade
/// 换进 [FloatingTaskHub.runnerFactory]，本类随之删除。
class _UnwiredWechatTransport implements WechatTransport {
  @override
  Stream<WechatInboundMessage> get inbound => const Stream.empty();

  @override
  Future<void> send(String contextToken, String text) async {}
}

class FloatingTaskHub {
  FloatingTaskHub._();

  static final FloatingTaskHub instance = FloatingTaskHub._();

  final _log = AppLogger();

  /// 测试注入点：默认 null 走真实组合。
  WechatTaskRunner Function(FloatingStatusController controller)? runnerFactory;
  FloatingStatusController? controllerOverride;

  FloatingStatusController? _controller;
  WechatTaskRunner? _runner;
  OverlayApprovalChannel? _overlayApproval;
  FloatingInboxWatcher? _watcher;
  StreamSubscription<FloatingInboxEvent>? _inboxSub;
  StreamSubscription<TaskSnapshot>? _terminalSub;
  StreamSubscription<TaskSnapshot>? _stateSub;
  Timer? _heartbeat;
  Future<void>? _startingFuture;
  bool _started = false;
  final TerminalHandoffBox _handoffs = TerminalHandoffBox();
  final StreamController<void> _autoReturnDeferred =
      StreamController<void>.broadcast();
  final StreamController<void> _autoReturnResumed =
      StreamController<void>.broadcast();
  String? _deferredTaskId;
  String? _deferredRunId;
  OverlayReceiptStore? _receipts;
  final Map<String, TaskRunIdentity> _pendingReceipts = {};

  /// 「打开任务副屏」的导航回调，由 UI 层（main.dart）注册——hub 在 core，
  /// 不该 import ui；副屏还没可导航时（App 冷启动中），pending 由
  /// [takePendingOpenStatus] 留给 UI 恢复后再取。
  Future<bool> Function(OpenStatusRequest request)? openStatusHandler;
  OpenStatusRequest? _pendingOpenStatus;

  /// 取走挂着的 openStatus 请求（消费即清）。副屏 resume 时轮询一次即可。
  OpenStatusRequest? takePendingOpenStatus() {
    final p = _pendingOpenStatus;
    _pendingOpenStatus = null;
    return p;
  }

  /// 「我已处理，继续」的执行回调，由聊天页注册（它持有 UI task runtime
  /// 与审批通道）。语义是**开一个新 run 重新观察**，绝不重放暂停前的动作。
  Future<String> Function(String goal)? uiResumeHandler;

  /// Same as [uiResumeHandler], but for a saved skill that already knows the
  /// package scope it was authorised with. Falls back to the plain handler when
  /// the chat screen registered only that one.
  Future<String> Function(String goal, List<String> allowedPackages)?
  uiScopedResumeHandler;

  Future<String> resumeUiTask(String goal) async {
    final handler = uiResumeHandler;
    if (handler == null) return 'unavailable';
    return handler(goal);
  }

  Future<String> resumeUiTaskWithScope(
    String goal,
    List<String> allowedPackages,
  ) async {
    final scoped = uiScopedResumeHandler;
    if (scoped != null) return scoped(goal, allowedPackages);
    return resumeUiTask(goal);
  }

  TerminalHandoffBox get handoffs => _handoffs;

  Stream<TaskSnapshot>? get terminalStream => _controller?.terminalStream;

  Stream<void> get autoReturnDeferred => _autoReturnDeferred.stream;
  Stream<void> get autoReturnResumed => _autoReturnResumed.stream;

  bool shouldDeferAutoReturn(TaskRunIdentity identity) {
    return _deferredTaskId == identity.taskId &&
        _deferredRunId == identity.runId;
  }

  @visibleForTesting
  void deferAutoReturn(TaskRunIdentity identity, {String? terminalEventId}) {
    _deferredTaskId = identity.taskId;
    _deferredRunId = identity.runId;
    if (!_autoReturnDeferred.isClosed) _autoReturnDeferred.add(null);
  }

  @visibleForTesting
  void resumeAutoReturn(TaskRunIdentity identity) {
    if (_deferredTaskId != identity.taskId ||
        _deferredRunId != identity.runId) {
      return;
    }
    _clearReturnDeferral();
    if (!_autoReturnResumed.isClosed) _autoReturnResumed.add(null);
  }

  void _clearReturnDeferral() {
    _deferredTaskId = null;
    _deferredRunId = null;
  }

  /// 副屏的数据源。运行时未启动时为 null；悬浮开关只控制原生胶囊是否绘制。
  TaskStateFeed? get feed {
    final c = _controller;
    return c == null ? null : DirectTaskStateFeed(c.stream);
  }

  FloatingStatusController? get controller => _controller;
  OverlayApprovalChannel? get overlayApproval => _overlayApproval;
  bool get started => _started;

  /// 开关开 → 起控制器与信箱监听，并写一份 idle 快照（悬浮窗知道当前没任务）。
  /// 开关关 → 不显示胶囊，但运行时仍保持可用，任务副屏/其他入口还能提交任务。
  /// 任何失败只记日志，不拖住调用方（启动路径）。
  Future<void> ensureStarted() {
    if (_started) return Future<void>.value();
    final pending = _startingFuture;
    if (pending != null) return pending;
    final future = _start();
    _startingFuture = future;
    return future.whenComplete(() {
      if (identical(_startingFuture, future)) _startingFuture = null;
    });
  }

  Future<void> _start() async {
    try {
      final config = await AppConfig.load();
      final docsDir = await _docsDir();
      _receipts = OverlayReceiptStore(docsDir);
      final store = TaskStateStore.inDocs(docsDir.path);
      final controller =
          controllerOverride ?? FloatingStatusController(store: store);
      _controller = controller;
      controller.restore(store.read());
      _terminalSub = controller.terminalStream.listen((snapshot) {
        _handoffs.offer(
          TerminalHandoff(snapshot: snapshot, outcome: snapshot.phase),
        );
      });
      _stateSub = controller.stream.listen((snapshot) {
        if (snapshot.phase == TaskPhase.thinking &&
            (_deferredTaskId != snapshot.taskId ||
                _deferredRunId != snapshot.runId)) {
          _clearReturnDeferral();
        }
        if (snapshot.isActive) {
          for (final entry in _pendingReceipts.entries.toList()) {
            if (entry.value.taskId.isEmpty && entry.value.runId.isEmpty) {
              _pendingReceipts[entry.key] = TaskRunIdentity(
                snapshot.taskId,
                snapshot.runId,
              );
            }
          }
        }
        if (snapshot.isTerminal) {
          final identity = TaskRunIdentity(snapshot.taskId, snapshot.runId);
          final eventIds = _pendingReceipts.entries
              .where(
                (e) =>
                    (e.value.taskId.isEmpty && e.value.runId.isEmpty) ||
                    (e.value.taskId == identity.taskId &&
                        e.value.runId == identity.runId),
              )
              .map((e) => e.key)
              .toList();
          for (final eventId in eventIds) {
            _pendingReceipts.remove(eventId);
            if (snapshot.phase == TaskPhase.error ||
                snapshot.phase == TaskPhase.cancelled) {
              unawaited(
                _writeReceipt(
                  eventId: eventId,
                  status: 'failed',
                  reason: snapshot.phase == TaskPhase.error
                      ? '任务执行失败'
                      : '任务已取消',
                  taskId: identity.taskId,
                  runId: identity.runId,
                ),
              );
            }
          }
        }
      });
      _overlayApproval = OverlayApprovalChannel(controller: controller);
      _runner = runnerFactory != null
          ? runnerFactory!(controller)
          : WechatTaskRunner(
              transport: _UnwiredWechatTransport(),
              loadConfig: AppConfig.loadEffective,
              trajectoryStore: TrajectoryStore(),
            );
      final watcher = FloatingInboxWatcher(
        TaskStateStore.inboxInDocs((await _docsDir()).path),
      );
      _watcher = watcher;
      final thumbs = ScreenshotThumbnailStore(
        TaskStateStore.screenshotsInDocs((await _docsDir()).path),
      );
      // vision 工具的截图旁路：任务跑着的时候悬浮窗左列才有的画面。
      // fire-and-forget——缩略失败只表现为「截图列空着」，不影响工具本身。
      visionScreenshotObserver = (b64) async {
        final controller = _controller;
        final snapshot = controller?.current;
        final identity =
            snapshot != null && snapshot.isActive && snapshot.runId.isNotEmpty
            ? TaskRunIdentity(snapshot.taskId, snapshot.runId)
            : null;
        final path = await thumbs.saveFromBase64(b64);
        if (path != null && identity != null) {
          controller?.setScreenshot(identity, path);
        }
      };
      _inboxSub = watcher.events.listen(
        _dispatch,
        onError: (Object e) => _log.w(LogCategory.system, '悬浮信箱流错误: $e'),
      );
      watcher.start();
      if (config.floatingOverlayEnabled) _startHeartbeat();
      // 保存的开关只决定“画不画”，不能把运行时一起停掉：任务副屏与
      // 其他本地入口仍然需要这条 AgentLoop 管线。
      controller.setFloatingEnabled(config.floatingOverlayEnabled);
      _started = true;
      debugPrint(
        'FloatingTaskHub started: floating=${config.floatingOverlayEnabled}',
      );
    } catch (e) {
      debugPrint('FloatingTaskHub failed: $e');
      _log.w(LogCategory.system, '悬浮状态层启动失败（不阻塞 App）: $e');
    }
  }

  void _startHeartbeat() {
    _heartbeat ??= Timer.periodic(const Duration(seconds: 5), (_) {
      _controller?.heartbeat();
    });
  }

  void _stopHeartbeat() {
    _heartbeat?.cancel();
    _heartbeat = null;
  }

  /// 设置页开关。关 = 写一份 floating=false 的 idle，把残留悬浮窗收下去；
  /// 运行时不停，任务副屏与其他本地入口仍可提交任务。
  Future<void> setFloatingEnabled(bool on) async {
    await ensureStarted();
    final c = _controller;
    if (c == null) return;
    c.setFloatingEnabled(on);
    if (on) {
      _startHeartbeat();
    } else {
      _stopHeartbeat();
    }
  }

  /// 测试/应用退出用：真正收掉 watcher、controller 与 runner。
  Future<void> dispose() async {
    final starting = _startingFuture;
    if (starting != null) await starting;
    await _teardown();
  }

  Future<void> _teardown() async {
    _stopHeartbeat();
    await _inboxSub?.cancel();
    _inboxSub = null;
    await _terminalSub?.cancel();
    _terminalSub = null;
    await _stateSub?.cancel();
    _stateSub = null;
    _handoffs.clear();
    _clearReturnDeferral();
    _pendingOpenStatus = null;
    await _watcher?.dispose();
    _watcher = null;
    visionScreenshotObserver = null;
    await _controller?.dispose();
    _controller = null;
    _overlayApproval = null;
    await _runner?.dispose();
    _runner = null;
    _receipts = null;
    _pendingReceipts.clear();
    _started = false;
  }

  /// 悬浮窗/副屏提交。返回空串 = 受理；非空 = 诚实拒绝文案。
  Future<String> submitLocal(
    Object textOrPrompt, {
    void Function(WechatRunHandle handle)? onAdmitted,
  }) async {
    await ensureStarted();
    final runner = _runner;
    final controller = _controller;
    final approval = _overlayApproval;
    if (runner == null || controller == null || approval == null) {
      return '悬浮状态层未就绪，无法提交任务';
    }
    if (controller.current.isActive) return '已有任务正在执行，请等待完成';
    return runner.submitLocal(
      textOrPrompt,
      sink: OverlayTaskSink(controller),
      approval: approval,
      onAdmitted: onAdmitted,
    );
  }

  /// 停止按钮（副屏/悬浮窗共用语义）：放弃等待。控制器立即写诚实说明——
  /// runner 在当前步收尾后还会经 sink.onAbandoned 再写一遍（幂等）。
  Future<bool> stopCurrent() async {
    final runner = _runner;
    if (runner == null) return false;
    final before = _controller?.current;
    final identity =
        before != null && before.isActive && before.runId.isNotEmpty
        ? TaskRunIdentity(before.taskId, before.runId)
        : null;
    final stopped = await runner.stopCurrentTask();
    if (stopped && identity != null) {
      final current = _controller?.current;
      if (current?.taskId == identity.taskId &&
          current?.runId == identity.runId) {
        _controller?.abandoned(identity);
      }
    }
    return stopped;
  }

  /// 批准/拒绝一个挂起的 ask 工具调用（副屏按钮与信箱回信同走这里）。
  Future<bool> resolveApproval(String id, bool allow) async {
    final channel = _overlayApproval;
    if (channel == null || channel.pendingId != id) return false;
    channel.resolve(id, allow);
    return true;
  }

  Future<Directory> _docsDir() => getApplicationDocumentsDirectory();

  Future<void> requestOpenStatus(OpenStatusRequest request) async {
    final handler = openStatusHandler;
    if (handler == null) {
      _pendingOpenStatus = request;
      return;
    }
    final ok = await handler(request);
    if (!ok) _pendingOpenStatus = request;
  }

  Future<bool> _writeReceipt({
    required String eventId,
    required String status,
    String? reason,
    String taskId = '',
    String runId = '',
    int attachmentCount = 0,
    int imageCount = 0,
  }) =>
      _receipts?.append(
        eventId: eventId,
        status: status,
        reason: reason,
        taskId: taskId,
        runId: runId,
        attachmentCount: attachmentCount,
        imageCount: imageCount,
      ) ??
      Future<bool>.value(false);

  void _dispatch(FloatingInboxEvent event) {
    switch (event) {
      case FloatingInboxText(
        :final eventId,
        :final targetTaskId,
        :final prompt,
        :final parseError,
      ):
        unawaited(() async {
          if (eventId == null || eventId.isEmpty) return;
          if (targetTaskId != null) {
            _log.i(LogCategory.system, '悬浮插话尚未接入统一运行时，已拒绝：task=$targetTaskId');
            await _writeReceipt(
              eventId: eventId,
              status: 'rejected',
              reason: '运行中插话尚未接入统一运行时',
            );
            return;
          }
          if (parseError != null || prompt == null) {
            await _writeReceipt(
              eventId: eventId,
              status: 'rejected',
              reason: parseError ?? '指令清单无效',
            );
            return;
          }
          final AgentPrompt validated;
          try {
            validated = await prompt.validateFiles();
          } on FormatException catch (e) {
            await _writeReceipt(
              eventId: eventId,
              status: 'rejected',
              reason: '附件校验失败：${e.message}',
            );
            return;
          } catch (_) {
            await _writeReceipt(
              eventId: eventId,
              status: 'rejected',
              reason: '附件无法读取',
            );
            return;
          }
          var admitted = false;
          final refusal = await submitLocal(
            validated,
            onAdmitted: (handle) {
              admitted = true;
              handle.onFinished = (failed) {
                if (!failed) return;
                final identity = _pendingReceipts.remove(eventId);
                if (identity == null) return;
                unawaited(
                  _writeReceipt(
                    eventId: eventId,
                    status: 'failed',
                    reason: '任务执行失败',
                    taskId: identity.taskId,
                    runId: identity.runId,
                  ),
                );
              };
              _pendingReceipts[eventId] = TaskRunIdentity('', '');
              unawaited(
                _writeReceipt(
                  eventId: eventId,
                  status: 'accepted',
                  attachmentCount:
                      validated.images.length + validated.documents.length,
                  imageCount: validated.images.length,
                ),
              );
            },
          );
          if (refusal.isNotEmpty) {
            _log.i(LogCategory.system, '悬浮信箱指令被拒：$refusal');
            await _writeReceipt(
              eventId: eventId,
              status: 'rejected',
              reason: refusal,
            );
            return;
          }
          if (!admitted) {
            _pendingReceipts.remove(eventId);
          }
        }());
      case FloatingInboxStop(:final taskId, :final runId):
        final current = _controller?.current;
        if (taskId != null && current?.taskId != taskId) return;
        if (runId != null && current?.runId != runId) return;
        unawaited(stopCurrent());
      case FloatingInboxApproval(
        :final id,
        :final allow,
        :final taskId,
        :final runId,
      ):
        final current = _controller?.current;
        if (taskId != null && current?.taskId != taskId) return;
        if (runId != null && current?.runId != runId) return;
        unawaited(resolveApproval(id, allow));
      case FloatingInboxTerminalNavigation(
        :final action,
        :final taskId,
        :final runId,
        :final terminalEventId,
      ):
        final current = _controller?.current;
        if (taskId != null && current?.taskId != taskId) return;
        if (runId != null && current?.runId != runId) return;
        if (terminalEventId != null &&
            current?.terminalEventId != terminalEventId) {
          return;
        }
        if (action == 'deferReturn') {
          final identity = TaskRunIdentity(
            current?.taskId ?? taskId ?? '',
            current?.runId ?? runId ?? '',
          );
          deferAutoReturn(identity, terminalEventId: terminalEventId);
        } else {
          final identity = TaskRunIdentity(
            current?.taskId ?? taskId ?? '',
            current?.runId ?? runId ?? '',
          );
          resumeAutoReturn(identity);
        }
      case FloatingInboxOpenStatus(
        :final taskId,
        :final runId,
        :final terminalEventId,
      ):
        // 原生已把 App 带到前台；导航到副屏由 UI 层的 handler 完成。handler
        // 还没注册（App 尚在启动）就先挂着，resume 后 UI 主动来取。
        final handoff = _handoffs.current;
        final matched =
            handoff != null &&
            (taskId == null || handoff.taskId == taskId) &&
            (runId == null || handoff.runId == runId) &&
            (terminalEventId == null ||
                handoff.terminalEventId == terminalEventId);
        unawaited(
          requestOpenStatus(
            OpenStatusRequest(
              source: 'tap',
              taskId: taskId,
              runId: runId,
              terminalEventId: terminalEventId,
              handoff: matched ? handoff : null,
            ),
          ),
        );
    }
  }
}
