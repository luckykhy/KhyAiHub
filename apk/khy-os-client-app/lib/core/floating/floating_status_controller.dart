// Floating status controller: the state machine + broadcaster for the
// currently tracked task, plus the floating mailbox consumer.
//
// Three consumers, one snapshot:
//   - the Android overlay (TaskStatusOverlayService) polls the JSON file;
//   - the in-app status screen subscribes to the direct feed (same isolate,
//     no file round-trip);
//   - tests inject fakes through TaskStateFeed, never the real filesystem.
//
// The inbox (`floating/inbox.jsonl`) is the reverse direction: the overlay
// appends lines, Dart tails them by byte offset. Tailing — not re-reading —
// is the primary dedupe: a line consumed once is below the offset forever.
// The atMs+kind signature set is the second guard for truncated rewrites,
// where offsets reset but old lines must not re-fire. Both fallback caches are
// bounded LRUs: normal tailing dedupes forever by offset, while rewrite dedupe
// covers the most recent 512 events (configurable for tests).

import 'dart:async';
import 'dart:collection';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:path/path.dart' as p;

import '../../core/agent/agent_step_budget.dart';
import '../../core/agent/agent_prompt.dart';
import 'task_state.dart';

/// The status screen's data source.
abstract class TaskStateFeed {
  Stream<TaskSnapshot> get stream;
}

/// 直接推流：控制器每次落盘的同时把快照推给订阅者。副屏在主 isolate 里
/// 用它——文件轮询只服务于跨语言消费方（Kotlin）与降级场景。
class DirectTaskStateFeed implements TaskStateFeed {
  DirectTaskStateFeed(Stream<TaskSnapshot> source) : _source = source;

  final Stream<TaskSnapshot> _source;

  @override
  Stream<TaskSnapshot> get stream => _source;
}

/// 文件轮询流：1s 一拍读 task_state.json，updatedAtMs 没变不发。没有文件时
/// 静默。给测试与副屏降级路径用（真悬浮窗在 Kotlin 侧读同一个文件）。
class FilePollTaskStateFeed implements TaskStateFeed {
  FilePollTaskStateFeed(File file, {this.interval = const Duration(seconds: 1)})
    : _store = TaskStateStore(file);

  final TaskStateStore _store;
  final Duration interval;

  Timer? _timer;
  int? _lastUpdatedAtMs;
  final _controller = StreamController<TaskSnapshot>.broadcast();

  @override
  Stream<TaskSnapshot> get stream => _controller.stream;

  void start() {
    _timer ??= Timer.periodic(interval, (_) => _tick());
  }

  Future<void> dispose() async {
    _timer?.cancel();
    _timer = null;
    await _controller.close();
  }

  void _tick() {
    final snap = _store.read();
    if (snap == null) return;
    if (_lastUpdatedAtMs != null && snap.updatedAtMs == _lastUpdatedAtMs) {
      return;
    }
    _lastUpdatedAtMs = snap.updatedAtMs;
    if (!_controller.isClosed) _controller.add(snap);
  }
}

/// One consumed inbox line, already classified.
sealed class FloatingInboxEvent {
  const FloatingInboxEvent();
}

class FloatingInboxText extends FloatingInboxEvent {
  const FloatingInboxText(
    this.text, {
    this.eventId,
    this.route = 'local_agent',
    this.targetTaskId,
    this.prompt,
    this.parseError,
  });

  final String text;
  final String? eventId;
  final String route;
  final String? targetTaskId;
  final AgentPrompt? prompt;

  /// Non-null means the attachment declaration was rejected before dispatch.
  final String? parseError;
}

class FloatingInboxStop extends FloatingInboxEvent {
  const FloatingInboxStop({this.eventId, this.taskId, this.runId});
  final String? eventId;
  final String? taskId;
  final String? runId;
}

/// 悬浮窗页脚「打开任务副屏」的信号。原生的 startActivity 只负责把 App 带
/// 到前台；导航到副屏这一步由 Dart 侧完成（hub 的 handler），否则 Kotlin
/// 就得知道 Flutter 的页面栈——那不是它的职责。
class FloatingInboxOpenStatus extends FloatingInboxEvent {
  const FloatingInboxOpenStatus({
    this.eventId,
    this.taskId,
    this.runId,
    this.terminalEventId,
  });
  final String? eventId;
  final String? taskId;
  final String? runId;
  final String? terminalEventId;
}

class FloatingInboxTerminalNavigation extends FloatingInboxEvent {
  const FloatingInboxTerminalNavigation({
    required this.action,
    this.eventId,
    this.taskId,
    this.runId,
    this.terminalEventId,
    this.reason = '',
  });

  final String action;
  final String? eventId;
  final String? taskId;
  final String? runId;
  final String? terminalEventId;
  final String reason;
}

class FloatingInboxApproval extends FloatingInboxEvent {
  const FloatingInboxApproval({
    required this.id,
    required this.allow,
    this.eventId,
    this.taskId,
    this.runId,
  });
  final String id;
  final bool allow;
  final String? eventId;
  final String? taskId;
  final String? runId;
}

/// Tails `<docs>/floating/inbox.jsonl`. The overlay appends
/// `{"eventId":...,"kind":"prompt","route":"local_agent","text":...}` or
/// legacy `{"text":...}` / `{"cmd":"stop"}` / `{"approval":"y"|"n","id":...}`
/// lines; this watcher turns new bytes into [FloatingInboxEvent]s.
class FloatingInboxWatcher {
  FloatingInboxWatcher(
    this.file, {
    this.interval = const Duration(seconds: 1),
    int maxSeenSignatures = 512,
    Directory? attachmentsRoot,
  }) : assert(maxSeenSignatures > 0),
       _maxSeenSignatures = maxSeenSignatures,
       _attachmentsRoot =
           attachmentsRoot ??
           Directory(p.join(p.dirname(file.path), 'attachments')),
       _offsetFile = File('${file.path}.offset'),
       _offset = _readOffset(file),
       _lastModified = _readModified(file);

  static DateTime? _readModified(File file) {
    try {
      return file.existsSync() ? file.lastModifiedSync() : null;
    } catch (_) {
      return null;
    }
  }

  static int _readOffset(File file) {
    try {
      final text = File('${file.path}.offset').readAsStringSync();
      final value = int.tryParse(text.trim());
      return value == null || value < 0 ? 0 : value;
    } catch (_) {
      // First run after upgrade: do not replay the entire historical inbox.
      try {
        return file.existsSync() ? file.lengthSync() : 0;
      } catch (_) {
        return 0;
      }
    }
  }

  void _persistOffset() {
    try {
      _offsetFile.writeAsStringSync(_offset.toString(), flush: true);
    } catch (_) {
      // Offset persistence is best-effort; the running watcher still works.
    }
  }

  static const int defaultMaxSeenSignatures = 512;

  final File file;
  final File _offsetFile;
  final Directory _attachmentsRoot;
  final Duration interval;
  final int _maxSeenSignatures;

  Timer? _timer;
  int _offset;
  DateTime? _lastModified;
  // LinkedHashMap insertion order gives us a bounded LRU. Byte offsets remain
  // the primary dedupe; these caches cover truncated/rewritten inbox files.
  final LinkedHashMap<String, String> _seenSignatures = LinkedHashMap();
  final LinkedHashMap<String, String> _seenEventContents = LinkedHashMap();
  final _controller = StreamController<FloatingInboxEvent>.broadcast();

  Stream<FloatingInboxEvent> get events => _controller.stream;

  @visibleForTesting
  int get seenSignatureCount => _seenSignatures.length;

  @visibleForTesting
  int get seenEventContentCount => _seenEventContents.length;

  void _remember<K, V>(LinkedHashMap<K, V> cache, K key, V value) {
    cache.remove(key); // A hit refreshes recency as well as the stored value.
    cache[key] = value;
    while (cache.length > _maxSeenSignatures) {
      cache.remove(cache.keys.first);
    }
  }

  void start() {
    _timer ??= Timer.periodic(interval, (_) => _tick());
  }

  Future<void> dispose() async {
    _timer?.cancel();
    _timer = null;
    await _controller.close();
  }

  void _tick() {
    List<String> lines;
    try {
      if (!file.existsSync()) return;
      final bytes = file.readAsBytesSync();
      final modified = file.lastModifiedSync();
      if (bytes.length < _offset ||
          (bytes.length == _offset && modified != _lastModified)) {
        // 整文件被重写（截断替换）：从头再来，签名集兜底去重。长度相同
        // 的重写也要靠 mtime 识别，否则新行会被“长度没变”提前吞掉。
        _offset = 0;
        // Do not clear the dedupe caches here: a rewrite can replay recent
        // events, and clearing would execute them twice. The LRU bound keeps
        // this fallback memory finite even under continuous file replacement.
      } else if (bytes.length == _offset) {
        return;
      }
      _lastModified = modified;
      final chunk = utf8.decode(bytes.sublist(_offset), allowMalformed: true);
      _offset = bytes.length;
      lines = chunk.split('\n');
    } catch (_) {
      return;
    }
    for (var line in lines) {
      final t = line.trim();
      if (t.isEmpty) continue;
      final event = _parse(t);
      if (event != null && !_controller.isClosed) _controller.add(event);
    }
    _persistOffset();
  }

  FloatingInboxEvent? _parse(String line) {
    Object? raw;
    try {
      raw = jsonDecode(line);
    } catch (_) {
      return null;
    }
    if (raw is! Map) return null;
    // eventId 是首选去重键；旧记录没有 eventId 时退回内容签名，保持兼容。
    final eventId = raw['eventId'] is String ? raw['eventId'] as String : '';
    final sig = eventId.isNotEmpty
        ? 'id|$eventId'
        : '${raw['cmd'] ?? raw['approval'] ?? raw['kind'] ?? 't'}'
              '|${raw['atMs'] ?? ''}|${raw['id'] ?? ''}'
              '|${raw['taskId'] ?? ''}|${raw['text'] ?? ''}';
    // Check the ID/content pair first so a duplicate refreshes both LRUs.
    if (eventId.isNotEmpty) {
      final content = jsonEncode(raw);
      final previous = _seenEventContents[eventId];
      // 同 ID 同内容=重复投递；同 ID 不同内容=冲突，两者都不再执行。
      _remember(_seenEventContents, eventId, previous ?? content);
      if (previous != null) {
        _remember(_seenSignatures, sig, sig);
        return null;
      }
    }
    if (_seenSignatures.containsKey(sig)) {
      _remember(
        _seenSignatures,
        sig,
        sig,
      ); // Legacy duplicate hits refresh LRU.
      return null;
    }
    _remember(_seenSignatures, sig, sig);

    final taskId = raw['taskId'] is String ? raw['taskId'] as String : null;
    final targetTaskId = raw['targetTaskId'] is String
        ? raw['targetTaskId'] as String
        : null;
    if (raw['cmd'] == 'stop') {
      return FloatingInboxStop(
        eventId: eventId.isEmpty ? null : eventId,
        taskId: taskId,
        runId: raw['runId'] is String ? raw['runId'] as String : null,
      );
    }
    if (raw['cmd'] == 'openStatus') {
      return FloatingInboxOpenStatus(
        eventId: eventId.isEmpty ? null : eventId,
        taskId: taskId,
        runId: raw['runId'] is String ? raw['runId'] as String : null,
        terminalEventId: raw['terminalEventId'] is String
            ? raw['terminalEventId'] as String
            : null,
      );
    }
    if (raw['cmd'] == 'terminalNavigation') {
      final action = raw['action'];
      if (action != 'deferReturn' && action != 'resumeReturn') return null;
      return FloatingInboxTerminalNavigation(
        action: action,
        eventId: eventId.isEmpty ? null : eventId,
        taskId: taskId,
        runId: raw['runId'] is String ? raw['runId'] as String : null,
        terminalEventId: raw['terminalEventId'] is String
            ? raw['terminalEventId'] as String
            : null,
        reason: raw['reason'] is String ? raw['reason'] as String : '',
      );
    }
    final approval = raw['approval'];
    if (approval is String && approval.isNotEmpty) {
      final id = raw['id'];
      if (id is! String || id.isEmpty) return null;
      return FloatingInboxApproval(
        id: id,
        allow: approval == 'y' || approval == 'Y',
        eventId: eventId.isEmpty ? null : eventId,
        taskId: taskId,
        runId: raw['runId'] is String ? raw['runId'] as String : null,
      );
    }
    final text = raw['text'];
    if ((text is String && text.trim().isNotEmpty) ||
        (raw['attachmentVersion'] != null || raw['attachments'] != null)) {
      final route = raw['route'] is String
          ? raw['route'] as String
          : 'local_agent';
      if (route != 'local_agent') return null;
      AgentPrompt? prompt;
      String? parseError;
      try {
        final manifest = Map<String, dynamic>.from(raw);
        if (text is! String) throw const FormatException('missing text');
        prompt = AgentPrompt.fromInbox(
          manifest,
          attachmentsRoot: _attachmentsRoot,
        );
        if (prompt.text.isEmpty && !prompt.hasImages && !prompt.hasDocuments) {
          throw const FormatException('empty prompt');
        }
      } on FormatException catch (e) {
        parseError = '附件清单无效：${e.message}';
      } catch (_) {
        parseError = '附件清单无效，已拒绝执行';
      }
      return FloatingInboxText(
        text is String ? text.trim() : '',
        eventId: eventId.isEmpty ? null : eventId,
        route: route,
        targetTaskId: targetTaskId,
        prompt: prompt,
        parseError: parseError,
      );
    }
    return null;
  }
}

/// The controller: owns the current snapshot, persists every transition to
/// the bus file and pushes it to the direct feed. A status write that fails
/// is swallowed here — never thrown into the run it is describing.
class FloatingStatusController {
  FloatingStatusController({
    required TaskStateStore store,
    DateTime Function()? now,
  }) : _store = store,
       _now = now ?? defaultClock;

  /// 缺省时钟单独命名，不写成 `?? () => ...`：初始化列表里那个形式
  /// Dart 3.13 解析不出来（`() =>` 会被当成构造器的 return）。
  static DateTime defaultClock() => DateTime.now();

  /// 步骤列表上限。Maeve 参考效果里展开态只留最近几步，8 条一屏可读。
  static const int maxSteps = 8;

  /// 结果摘录上限：文件是悬浮窗每秒读的，结果再长也只进这一段。
  static const int resultExcerptMax = 600;

  final TaskStateStore _store;
  final DateTime Function() _now;

  TaskSnapshot _current = const TaskSnapshot(phase: TaskPhase.idle);

  final _streamController = StreamController<TaskSnapshot>.broadcast();
  final _terminalController = StreamController<TaskSnapshot>.broadcast();
  Timer? _terminalIdleTimer;
  static int _terminalSeq = 0;
  static int _runSeq = 0;

  /// 直接推流（副屏订阅）。不订阅也照常落盘——文件才是悬浮窗的总线。
  Stream<TaskSnapshot> get stream => _streamController.stream;

  /// Only accepted live done/error transitions appear here. Restoration and
  /// cancelled/unknown outcomes deliberately do not create return intents.
  Stream<TaskSnapshot> get terminalStream => _terminalController.stream;

  /// 测试与副屏降级用：不经流、直接读当前快照。
  TaskSnapshot get current => _current;

  Future<void> dispose() async {
    _cancelTerminalIdle();
    await _streamController.close();
    await _terminalController.close();
  }

  void _emit(TaskSnapshot next) {
    _current = next;
    _store.write(next);
    if (!_streamController.isClosed) _streamController.add(next);
  }

  bool _accepts(TaskRunIdentity identity) {
    final current = _current;
    return !current.isTerminal &&
        current.taskId == identity.taskId &&
        current.runId == identity.runId;
  }

  void _cancelTerminalIdle() {
    _terminalIdleTimer?.cancel();
    _terminalIdleTimer = null;
  }

  /// 任务开始。上一份 idle 快照里留给悬浮窗看的结果摘录在此清零。
  TaskRunIdentity? taskStarted({
    required String taskId,
    required TaskSource source,
    int totalSteps = AgentRunHealth.dynamicTotalSteps,
    required String lastAction,
    String? thinkingHint,
    TaskEntrypoint origin = TaskEntrypoint.overlay,
    String? conversationId,
    String? messageId,
  }) {
    if (_current.isActive) return null;
    _cancelTerminalIdle();
    final now = _stamp();
    final identity = TaskRunIdentity(taskId, '$taskId-$now-${_runSeq++}');
    _emit(
      TaskSnapshot(
        phase: TaskPhase.thinking,
        taskId: taskId,
        runId: identity.runId,
        origin: origin,
        conversationId: conversationId,
        messageId: messageId,
        source: source,
        totalSteps: totalSteps,
        lastAction: lastAction,
        thinkingHint: thinkingHint ?? '',
        startedAtMs: now,
        updatedAtMs: now,
      ),
    );
    return identity;
  }

  /// 模型在规划/思考。hint 取模型思考流尾部（「在想下一步」的实感来源）。
  bool thinking(TaskRunIdentity identity, {String? hint}) {
    if (!_accepts(identity)) return false;
    final c = _current;
    _emit(
      c.copyWith(
        phase: TaskPhase.thinking,
        thinkingHint: (hint == null || hint.isEmpty) ? c.thinkingHint : hint,
        updatedAtMs: _stamp(),
      ),
    );
    return true;
  }

  bool acting({
    required TaskRunIdentity identity,
    required int stepNo,
    required String lastAction,
    String? stepText,
  }) {
    if (!_accepts(identity)) return false;
    final steps = _withStep(
      TaskStepRecord(
        text: stepText ?? lastAction,
        atMs: _stamp(),
        kind: TaskStepKind.act,
      ),
    );
    _emit(
      _replace(
        phase: TaskPhase.acting,
        stepIndex: stepNo,
        lastAction: lastAction,
        steps: steps,
      ),
    );
    return true;
  }

  bool reflecting({
    required TaskRunIdentity identity,
    required int stepNo,
    required String lastAction,
    String? stepText,
  }) {
    if (!_accepts(identity)) return false;
    final steps = _withStep(
      TaskStepRecord(
        text: stepText ?? lastAction,
        atMs: _stamp(),
        kind: TaskStepKind.result,
      ),
    );
    _emit(
      _replace(
        phase: TaskPhase.reflecting,
        stepIndex: stepNo,
        lastAction: lastAction,
        steps: steps,
      ),
    );
    return true;
  }

  /// Display-only approval notice for local dialogs that do not use the
  /// overlay inbox. No pending approval is attached, so the overlay cannot
  /// render buttons that have no resolver.
  bool approvalWaiting({
    required TaskRunIdentity identity,
    required String tool,
    required String target,
  }) {
    if (!_accepts(identity)) return false;
    _emit(
      _replace(
        phase: TaskPhase.awaitingApproval,
        lastAction: '等待批准 $tool（目标：$target）',
      ),
    );
    return true;
  }

  /// ask 工具要批准。答案经信箱回来（悬浮窗/副屏的批准与拒绝按钮）。
  bool approvalRequested(
    TaskRunIdentity identity,
    PendingApprovalInfo approval,
  ) {
    if (!_accepts(identity)) return false;
    _emit(
      _replace(
        phase: TaskPhase.awaitingApproval,
        lastAction: '等待批准 ${approval.tool}（目标：${approval.target}）',
        pendingApproval: approval,
      ),
    );
    return true;
  }

  bool approvalResolved(TaskRunIdentity identity, {String? approvalId}) {
    if (!_accepts(identity)) return false;
    final approval = _current.pendingApproval;
    if (approvalId != null && approval?.id != approvalId) return false;
    _emit(
      _current.copyWith(
        phase: TaskPhase.acting,
        updatedAtMs: _stamp(),
        clearPendingApproval: true,
      ),
    );
    return true;
  }

  /// 正常收尾。生产路径保持终态，直到显式 idle 或新任务开始。
  bool finish(
    TaskRunIdentity identity, {
    String? resultExcerpt,
    String? errorMessage,
    TaskPhase? terminalPhase,
    String? conversationId,
    Duration? terminalHold,
  }) {
    if (!_accepts(identity)) return false;
    _cancelTerminalIdle();
    final excerpt = _clip(resultExcerpt ?? '', resultExcerptMax);
    final failed = errorMessage != null && errorMessage.isNotEmpty;
    final phase = terminalPhase ?? (failed ? TaskPhase.error : TaskPhase.done);
    final now = _stamp();
    final eventId = 'term-$now-${_terminalSeq++}';
    final terminal = _current.copyWith(
      phase: phase,
      updatedAtMs: now,
      terminalEventId: eventId,
      terminalAtMs: now,
      conversationId: conversationId,
      clearPendingApproval: true,
      lastResultExcerpt: excerpt,
      errorMessage: errorMessage ?? '',
      lastAction: switch (phase) {
        TaskPhase.done => '任务完成',
        TaskPhase.cancelled => '任务已取消',
        TaskPhase.unknown => '任务状态未知',
        _ => '任务失败',
      },
    );
    _emit(terminal);
    if (phase == TaskPhase.done || phase == TaskPhase.error) {
      if (!_terminalController.isClosed) _terminalController.add(terminal);
    }
    if (terminalHold != null && terminalHold > Duration.zero) {
      _terminalIdleTimer = Timer(terminalHold, idle);
    } else if (terminalHold == Duration.zero) {
      idle();
    }
    return true;
  }

  /// 用户放弃等待（stop）。AgentLoop 没有中断通道，文案必须说真话：
  /// 放弃的是等待，不是任务。
  bool abandoned(TaskRunIdentity identity) {
    return finish(
      identity,
      terminalPhase: TaskPhase.unknown,
      errorMessage: '已放弃等待，任务未真正终止（AgentLoop 不支持中断，后台步骤可能仍在跑）',
    );
  }

  /// 回到 idle（悬浮窗收起）。保留 steps 与结果摘录，供收起前最后一眼。
  void idle() {
    _cancelTerminalIdle();
    _emit(TaskSnapshot.idle(from: _current, nowMs: _stamp()));
  }

  /// Restore the bus without manufacturing a new terminal event. Active state
  /// from a previous process is unknowable, so it fails closed as unknown.
  void restore(TaskSnapshot? persisted) {
    _cancelTerminalIdle();
    if (persisted == null) {
      _emit(const TaskSnapshot(phase: TaskPhase.idle));
      return;
    }
    if (persisted.isActive) {
      final now = _stamp();
      _emit(
        persisted.copyWith(
          phase: TaskPhase.unknown,
          updatedAtMs: now,
          terminalAtMs: now,
          clearPendingApproval: true,
          errorMessage: '运行时已丢失，无法确认任务最终结果',
          lastAction: '任务状态未知',
        ),
      );
      return;
    }
    _emit(persisted);
  }

  /// 运行时心跳：只刷新活动任务时间戳；终态保持稳定，由原生层常驻展示。
  void heartbeat() {
    if (_current.isTerminal) return;
    _emit(_current.copyWith(updatedAtMs: _stamp()));
  }

  /// 最新截图缩略图落盘后由悬浮层回填路径。fire-and-forget：写失败不影响任务。
  bool setScreenshot(TaskRunIdentity identity, String path) {
    if (!_accepts(identity) ||
        path.isEmpty ||
        path == _current.lastScreenshotPath) {
      return false;
    }
    _emit(_replace(lastScreenshotPath: path));
    return true;
  }

  /// 开关镜像变化（设置页切换悬浮开关时）。
  void setFloatingEnabled(bool enabled) {
    _emit(_current.copyWith(updatedAtMs: _stamp(), floatingEnabled: enabled));
  }

  /// 在当前快照上改若干字段、刷新时间戳后落盘。
  TaskSnapshot _replace({
    TaskPhase? phase,
    int? stepIndex,
    String? lastAction,
    String? thinkingHint,
    List<TaskStepRecord>? steps,
    PendingApprovalInfo? pendingApproval,
    String? lastResultExcerpt,
    String? errorMessage,
    String? lastScreenshotPath,
  }) {
    return _current.copyWith(
      phase: phase,
      stepIndex: stepIndex,
      lastAction: lastAction,
      thinkingHint: thinkingHint,
      updatedAtMs: _stamp(),
      steps: steps,
      // 不传就保留：待批问题挂起期间其它字段照常更新，不能被顺手清掉。
      pendingApproval: pendingApproval,
      lastResultExcerpt: lastResultExcerpt,
      errorMessage: errorMessage,
      lastScreenshotPath: lastScreenshotPath,
    );
  }

  /// 新步骤插到最前、截到 maxSteps。展开态从上往下读=最新在上。
  List<TaskStepRecord> _withStep(TaskStepRecord step) {
    final next = List<TaskStepRecord>.from(_current.steps)..insert(0, step);
    if (next.length > maxSteps) return next.sublist(0, maxSteps);
    return next;
  }

  int _stamp() => _now().millisecondsSinceEpoch;

  static String _clip(String s, int max) =>
      s.length <= max ? s : '${s.substring(0, max)}…(截断)';
}
