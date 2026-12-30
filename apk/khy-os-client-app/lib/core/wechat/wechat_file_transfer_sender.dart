import 'dart:async';

import 'package:flutter/foundation.dart';

import '../services/wechat_display_session.dart';
import '../services/wechat_ui_gateway.dart';
import '../services/device_control.dart';
import 'wechat_visual_fallback.dart';

enum WechatSendState { verified, failed, unknown }

@immutable
class WechatVerification {
  const WechatVerification({
    required this.foreground,
    required this.title,
    required this.composerCleared,
    required this.newBubble,
  });

  final bool foreground;
  final bool title;
  final bool composerCleared;
  final bool newBubble;

  bool get passed => foreground && title && composerCleared && newBubble;

  Map<String, dynamic> toMetadata() => {
    'foreground': foreground,
    'title': title,
    'composerCleared': composerCleared,
    'newBubble': newBubble,
  };
}

@immutable
class WechatSendReceipt {
  const WechatSendReceipt({
    required this.state,
    required this.code,
    required this.message,
    required this.stage,
    required this.dispatch,
    required this.verification,
    required this.mayHaveOccurred,
    required this.retryable,
    this.windowId,
    this.generation,
  });

  final WechatSendState state;
  final String code;
  final String message;
  final String stage;
  final bool dispatch;
  final WechatVerification verification;
  final bool mayHaveOccurred;
  final bool retryable;
  final int? windowId;
  final int? generation;

  bool get success => state == WechatSendState.verified;

  Map<String, dynamic> toMetadata() => {
    'state': state.name,
    'code': code,
    'message': message,
    'stage': stage,
    'dispatch': dispatch,
    'verification': verification.toMetadata(),
    'mayHaveOccurred': mayHaveOccurred,
    'retryable': retryable,
    'windowId': windowId,
    'generation': generation,
  };
}

typedef WechatSleep = Future<void> Function(Duration duration);
typedef WechatGatewayFactory = WechatUiGateway Function(
  WechatDisplayHandle display,
);
typedef WechatVisualFallbackFactory = WechatVisualFallback Function(
  WechatDisplayHandle display,
);
typedef WechatBridgeSend = Future<Map<String, Object?>> Function(String body);

/// Conservative, observation-driven sender for the fixed File Transfer chat.
class WechatFileTransferSender {
  WechatFileTransferSender({
    WechatDisplaySession? displaySession,
    this.gatewayFactory,
    this.visualFallbackFactory,
    this.onStage,
    this.bridgeSend,
    DateTime Function()? clock,
    WechatSleep? sleep,
    this.maxBodyLength = 2000,
    this.actionTimeoutMs = 4000,
    this.verificationAttempts = 10,
    this.verificationIntervalMs = 300,
  }) : _displaySession = displaySession ?? DeviceWechatDisplaySession(),
       _clock = clock ?? DateTime.now,
       _sleep = sleep ?? _defaultSleep;

  static const String packageName = 'com.tencent.mm';
  static const String recipient = '文件传输助手';
  static const _sendLabel = '发送';

  final WechatDisplaySession _displaySession;
  final WechatGatewayFactory? gatewayFactory;
  final WechatVisualFallbackFactory? visualFallbackFactory;
  final WechatBridgeSend? bridgeSend;
  final void Function(String)? onStage;
  final DateTime Function() _clock;
  final WechatSleep _sleep;
  final int maxBodyLength;
  final int actionTimeoutMs;
  final int verificationAttempts;
  final int verificationIntervalMs;

  // Bound only after acquire; process-wide single-flight prevents two sends
  // from replacing these references concurrently.
  late WechatUiGateway gateway;
  late WechatVisualFallback visualFallback;

  // Shared across instances: two tool calls must never drive WeChat at once.
  static bool _busy = false;
  bool _dispatched = false;
  static bool _sending = false;
  WechatSendReceipt? _currentReceipt;

  /// Most recent receipt, including validation and single-flight rejections.
  WechatSendReceipt? get currentReceipt => _currentReceipt;

  /// Begin an explicit task. Returns false when another task is in flight.
  bool beginTask() {
    if (_busy) return false;
    _busy = true;
    _dispatched = false;
    _currentReceipt = null;
    return true;
  }

  /// Release the single-flight gate, retaining same-task duplicate protection.
  void endTask() => _busy = false;

  static Future<void> _defaultSleep(Duration duration) =>
      Future<void>.delayed(duration);

  Future<WechatSendReceipt> send(String body) async {
    WechatSendReceipt record(WechatSendReceipt receipt) {
      _currentReceipt = receipt;
      return receipt;
    }

    if (body.trim().isEmpty || body.length > maxBodyLength) {
      return record(
        _failure('invalid_body', '消息必须非空且不超过 $maxBodyLength 字', 'validate'),
      );
    }
    if (_dispatched) {
      return record(
        _failure('duplicate_blocked', '本次任务已经发送过消息，拒绝重复发送', 'duplicate'),
      );
    }
    if (_sending) {
      return record(_failure('task_busy', '微信发送正在执行，请勿重复调用', 'single_flight'));
    }
    final ownsTask = !_busy;
    if (ownsTask && !beginTask()) {
      return record(
        _failure('task_busy', '已有微信发送任务正在执行，请勿重复调用', 'single_flight'),
      );
    }
    _sending = true;
    WechatDisplayHandle? display;
    try {
      if (bridgeSend != null) {
        Map<String, Object?>? envelope;
        try {
          envelope = await bridgeSend!(body);
        } catch (_) {
          envelope = null;
        }
        final raw = envelope?['result'];
        if (raw is Map) {
          final result = Map<String, Object?>.from(raw);
          if (result['ok'] == true) {
            return record(
              WechatSendReceipt(
                state: WechatSendState.verified,
                code: result['code']?.toString() ?? 'send_verified',
                message: '已通过微信原子工具发送并回读确认',
                stage: 'done',
                dispatch: true,
                verification: const WechatVerification(
                  foreground: true,
                  title: true,
                  composerCleared: true,
                  newBubble: true,
                ),
                mayHaveOccurred: false,
                retryable: false,
              ),
            );
          }
          final stage = result['stage']?.toString() ?? '';
          final code = result['code']?.toString() ?? 'wechat_send_failed';
          final message = result['hint']?.toString() ?? '微信原子工具执行失败';
          if (stage == 'send' || stage == 'verify') {
            return record(
              _unknown(
                code,
                message,
                stage,
                dispatch: true,
              ),
            );
          }
          // Pre-dispatch failure: fall through to the legacy foreground path.
        }
      }
      _reportStage('acquiring_display');
      try {
        display = await _displaySession.acquire(packageName);
      } catch (e) {
        // Background display is an optimization, not a hard requirement. If it
        // is unavailable, use the foreground screenshot/clipboard path instead.
        if (!await DeviceControl.openApp(packageName)) {
          return record(
            _failure(
              'foreground_unavailable',
              '后台显示不可用，微信前台启动也失败：$e',
              'acquire_display',
              retryable: true,
            ),
          );
        }
        const foreground = WechatDisplayHandle(
          token: 'foreground',
          displayId: 0,
          width: 0,
          height: 0,
          dpi: 0,
        );
        gateway =
            gatewayFactory?.call(foreground) ??
            DeviceWechatUiGateway(displayId: foreground.displayId);
        visualFallback =
            visualFallbackFactory?.call(foreground) ??
            WechatVisualFallback(displayId: foreground.displayId);
        return record(await _send(body, foreground));
      }
      gateway =
          gatewayFactory?.call(display) ??
          DeviceWechatUiGateway(displayId: display.displayId);
      visualFallback =
          visualFallbackFactory?.call(display) ??
          WechatVisualFallback(displayId: display.displayId);
      return record(await _send(body, display));
    } catch (e) {
      return record(_failure('gateway_error', '无法绑定微信后台显示：$e', 'bind_display'));
    } finally {
      if (display != null) {
        _reportStage('releasing_display');
        try {
          await _displaySession.release(display);
        } catch (_) {
          // Release is cleanup, never a new send outcome.
        }
        _reportStage('released_display');
      }
      _sending = false;
      if (ownsTask) endTask();
    }
  }

  void _reportStage(String stage) {
    try {
      onStage?.call(stage);
    } catch (_) {
      // Observers cannot interrupt acquisition, sending, or cleanup.
    }
  }

  Future<WechatSendReceipt> _send(
    String body,
    WechatDisplayHandle display,
  ) async {
    var stage = 'foreground';
    WechatUiSnapshot? latest;
    var dispatch = false;
    try {
      final foreground = await _waitForForeground(display.displayId);
      if (foreground == null) {
        return _failure('foreground_timeout', '微信没有进入可操作的前台窗口', stage);
      }
      if (!foreground.success) {
        return _failure(
          'accessibility_unavailable',
          '无障碍界面暂不可用：${foreground.code}',
          stage,
          snapshot: foreground,
        );
      }
      if (foreground.packageName != packageName) {
        return _failure(
          'wrong_package',
          '当前前台不是微信',
          stage,
          snapshot: foreground,
        );
      }
      latest = foreground;
      if (foreground.nodes.isEmpty) {
        return await _sendVisually(body);
      }
      if (!_isCorrectTitle(foreground)) {
        stage = 'recipient';
        final rows = _actionableMatches(foreground, recipient);
        if (rows.isEmpty) {
          return await _sendVisually(body);
        }
        if (rows.length != 1) {
          return _failure(
            rows.isEmpty ? 'recipient_not_found' : 'recipient_ambiguous',
            rows.isEmpty ? '找不到“文件传输助手”会话' : '“文件传输助手”会话不唯一',
            stage,
            snapshot: foreground,
          );
        }
        final clicked = await _click(foreground, rows.single);
        if (!clicked.success) {
          return _failure(
            'recipient_click_failed',
            '无法打开“文件传输助手”会话',
            stage,
            snapshot: foreground,
          );
        }
        await _settle();
        latest = await _freshSnapshot();
        if (latest == null || !_isCorrectTitle(latest)) {
          return _failure(
            'title_mismatch',
            '当前不是“文件传输助手”会话',
            'title',
            snapshot: latest,
          );
        }
      }

      stage = 'composer';
      final composer = _uniqueComposer(latest);
      if (composer == null) {
        return await _sendVisually(body);
      }
      if (composer.text.isNotEmpty) {
        return _failure(
          'draft_not_empty',
          '输入框已有草稿，为避免覆盖已停止发送',
          stage,
          snapshot: latest,
        );
      }
      final focusedClick = await _click(latest, composer);
      if (!focusedClick.success) {
        return _failure(
          'composer_click_failed',
          '无法聚焦输入框',
          stage,
          snapshot: latest,
        );
      }
      await _settle();
      latest = await _freshSnapshot();
      if (latest == null || !_isCorrectTitle(latest)) {
        return _failure(
          'title_mismatch',
          '聚焦后窗口或会话已变化',
          'title',
          snapshot: latest,
        );
      }
      final focusedComposer = _uniqueComposer(latest);
      if (focusedComposer == null || focusedComposer.text.isNotEmpty) {
        return _failure(
          'composer_changed',
          '聚焦后输入框已变化或存在草稿',
          stage,
          snapshot: latest,
        );
      }
      WechatUiResult? input;
      var activeComposer = focusedComposer;
      var inputSnapshot = latest;
      for (var attempt = 0; attempt < 2; attempt++) {
        input = await gateway.setTextAndReadback(
          generation: inputSnapshot.generation,
          windowId: inputSnapshot.windowId,
          packageName: packageName,
          nodeId: activeComposer.nodeId,
          fingerprint: activeComposer.fingerprint,
          text: body,
          timeoutMs: actionTimeoutMs,
        );
        if (input.dispatchMayHaveOccurred == true || input.accepted == true) {
          break;
        }
        const stale = {
          'generation_mismatch',
          'fingerprint_mismatch',
          'node_not_found',
        };
        if (attempt == 1 || !stale.contains(input.code)) break;
        await _settle();
        final refreshed = await _freshSnapshot();
        if (refreshed == null || !_isCorrectTitle(refreshed)) {
          return _failure(
            'composer_changed',
            '重试输入前窗口或会话已变化',
            stage,
            snapshot: refreshed,
          );
        }
        final refreshedComposer = _uniqueComposer(refreshed);
        if (refreshedComposer == null || refreshedComposer.text.isNotEmpty) {
          return _failure(
            'composer_changed',
            '重试输入前输入框已变化或存在草稿',
            stage,
            snapshot: refreshed,
          );
        }
        inputSnapshot = refreshed;
        latest = refreshed;
        activeComposer = refreshedComposer;
      }
      final acceptedInput = input!;
      if (acceptedInput.dispatchMayHaveOccurred == true) {
        return _unknown(
          'input_dispatch_unknown',
          '输入是否生效无法确认，未点击发送',
          stage,
          snapshot: latest,
          dispatch: false,
        );
      }
      if (acceptedInput.accepted != true) {
        return _failure(
          'set_text_failed',
          '原生侧未能确认接受这段文字',
          stage,
          snapshot: latest,
          result: acceptedInput,
        );
      }
      final readback = await _waitForReadback(inputSnapshot, body);
      if (readback == null) {
        return _failure(
          'readback_mismatch',
          '输入内容回读不一致，未点击发送',
          stage,
          snapshot: latest,
        );
      }
      latest = readback;
      final sendControl = _uniqueSendControl(latest, activeComposer);
      if (sendControl == null) {
        return _failure(
          _exactNodes(latest, _sendLabel).isEmpty
              ? 'send_not_found'
              : 'send_ambiguous',
          '找不到唯一的“发送”按钮',
          'send_control',
          snapshot: latest,
        );
      }
      final baselineCount = _bubbleCandidates(
        latest,
        activeComposer,
        body,
      ).length;
      dispatch = true;
      // Set before invoking native: a lost reply cannot make a retry safe.
      _dispatched = true;
      stage = 'dispatch';
      final sent = await _click(latest, sendControl);
      if (sent.dispatchMayHaveOccurred == true ||
          sent.success ||
          sent.accepted == true) {
        _dispatched = true;
      }
      if (!sent.success && sent.dispatchMayHaveOccurred != true) {
        return _failure(
          'send_rejected',
          '原生侧明确拒绝点击发送',
          stage,
          snapshot: latest,
          result: sent,
          retryable: false,
          dispatch: true,
        );
      }
      stage = 'verify';
      final verified = await _waitForVerification(latest, body, baselineCount);
      if (verified != null) {
        _dispatched = true;
        return WechatSendReceipt(
          state: WechatSendState.verified,
          code: 'verified',
          message: '已发送到微信“文件传输助手”，并验证发送结果',
          stage: stage,
          dispatch: true,
          verification: verified,
          mayHaveOccurred: true,
          retryable: false,
          windowId: latest.windowId,
          generation: latest.generation,
        );
      }
      return _unknown(
        'verification_timeout',
        '发送后无法确认结果，请先在微信中人工核对',
        stage,
        snapshot: latest,
      );
    } catch (e) {
      if (dispatch) {
        return _unknown(
          'observation_error',
          '发送后观察中断，结果未知；请勿自动重发',
          stage,
          snapshot: latest,
        );
      }
      return _failure('gateway_error', '微信操作失败：$e', stage, snapshot: latest);
    }
  }

  Future<WechatSendReceipt> _sendVisually(String body) async {
    final result = await visualFallback.send(body);
    if (result.dispatched) _dispatched = true;
    final state = switch (result.state) {
      WechatVisualState.verified => WechatSendState.verified,
      WechatVisualState.failed => WechatSendState.failed,
      WechatVisualState.unknown => WechatSendState.unknown,
    };
    return WechatSendReceipt(
      state: state,
      code: result.code,
      message: result.message,
      stage: result.dispatched ? 'verify' : 'visual',
      dispatch: result.dispatched,
      verification: WechatVerification(
        foreground: state == WechatSendState.verified,
        title: state == WechatSendState.verified,
        composerCleared: state == WechatSendState.verified,
        newBubble: state == WechatSendState.verified,
      ),
      mayHaveOccurred: result.dispatched,
      retryable: !result.dispatched && state == WechatSendState.failed,
    );
  }

  Future<WechatUiSnapshot?> _waitForForeground(int displayId) async {
    final deadline = _clock().add(Duration(milliseconds: actionTimeoutMs));
    WechatUiSnapshot? last;
    while (_clock().isBefore(deadline)) {
      final snapshot = await gateway.snapshot();
      if (!snapshot.success) {
        const fatal = {
          'service_unavailable',
          'package_unknown',
          'window_unknown',
          'display_metrics_unavailable',
          'display_lost',
          'display_mismatch',
        };
        if (fatal.contains(snapshot.code)) return snapshot;
        if (snapshot.code.startsWith('malformed_response') ||
            snapshot.code.startsWith('channel_error')) {
          return null;
        }
        await _sleep(const Duration(milliseconds: 200));
        continue;
      }
      last = snapshot;
      if (snapshot.displayId == displayId &&
          snapshot.packageName == packageName &&
          snapshot.windowActive &&
          snapshot.windowFocused) {
        return snapshot;
      }
      await _sleep(const Duration(milliseconds: 200));
    }
    return last?.packageName != packageName ? last : null;
  }

  Future<void> _settle() => _sleep(const Duration(milliseconds: 300));

  Future<WechatUiSnapshot?> _freshSnapshot() async {
    final snapshot = await gateway.snapshot();
    if (!snapshot.success ||
        snapshot.displayId < 0 ||
        snapshot.packageName != packageName ||
        !snapshot.windowActive ||
        !snapshot.windowFocused ||
        snapshot.windowId <= 0 ||
        snapshot.generation <= 0) {
      return null;
    }
    return snapshot;
  }

  Future<WechatUiSnapshot?> _waitForReadback(
    WechatUiSnapshot expected,
    String body,
  ) async {
    for (var attempt = 0; attempt < verificationAttempts; attempt++) {
      final snapshot = await gateway.snapshot();
      if (!snapshot.success) return null;
      if (!_sameWindow(expected, snapshot) || !_isCorrectTitle(snapshot)) {
        return null;
      }
      final current = _uniqueComposer(snapshot);
      if (current == null) return null;
      if (current.text == body) return snapshot;
      await _sleep(Duration(milliseconds: verificationIntervalMs));
    }
    return null;
  }

  Future<WechatVerification?> _waitForVerification(
    WechatUiSnapshot expected,
    String body,
    int baselineCount,
  ) async {
    for (var attempt = 0; attempt < verificationAttempts; attempt++) {
      final snapshot = await gateway.snapshot();
      if (!snapshot.success) return null;
      if (!_sameWindow(expected, snapshot)) return null;
      final composer = _uniqueComposer(snapshot);
      final passed =
          _isCorrectTitle(snapshot) &&
          composer != null &&
          composer.text.isEmpty &&
          _hasNewBubble(snapshot, composer, body, baselineCount);
      if (passed) {
        return WechatVerification(
          foreground: true,
          title: true,
          composerCleared: true,
          newBubble: true,
        );
      }
      await _sleep(Duration(milliseconds: verificationIntervalMs));
    }
    return null;
  }

  bool _sameWindow(WechatUiSnapshot a, WechatUiSnapshot b) =>
      a.packageName == packageName &&
      b.packageName == packageName &&
      a.displayId >= 0 &&
      a.displayId == b.displayId &&
      a.windowId == b.windowId &&
      a.windowActive &&
      b.windowActive &&
      a.windowFocused &&
      b.windowFocused;

  bool _isCorrectTitle(WechatUiSnapshot snapshot) {
    final composer = _uniqueComposer(snapshot);
    if (composer == null) return false;
    final titles = _exactNodes(snapshot, recipient)
        .where(
          (node) =>
              !node.editable &&
              node.bounds.valid &&
              node.bounds.bottom <= composer.bounds.top,
        )
        .toList();
    return titles.length == 1;
  }

  List<WechatUiNode> _exactNodes(WechatUiSnapshot snapshot, String label) =>
      snapshot.nodes
          .where(
            (node) => node.visibleToUser && node.enabled && node.label == label,
          )
          .toList();

  /// Resolve label children to their nearest actionable ancestor, deduplicated.
  List<WechatUiNode> _actionableMatches(
    WechatUiSnapshot snapshot,
    String label,
  ) {
    final byId = {for (final node in snapshot.nodes) node.nodeId: node};
    final targets = <String, WechatUiNode>{};
    for (final match in _exactNodes(snapshot, label)) {
      WechatUiNode? current = match;
      final seen = <String>{};
      while (current != null && seen.add(current.nodeId)) {
        if (current.clickable && current.visibleToUser && current.enabled) {
          targets[current.nodeId] = current;
          break;
        }
        current = byId[current.parentNodeId];
      }
    }
    return targets.values.toList();
  }

  WechatUiNode? _uniqueComposer(WechatUiSnapshot snapshot) {
    final editors = snapshot.nodes
        .where((node) => node.visibleToUser && node.enabled && node.editable)
        .toList();
    if (editors.length != 1) return null;
    final composer = editors.single;
    if (composer.bounds.left <= 0 || !composer.bounds.valid) return null;
    if (snapshot.screenHeight > 0 &&
        composer.bounds.bottom < snapshot.screenHeight * 0.70) {
      return null;
    }
    return composer;
  }

  WechatUiNode? _uniqueSendControl(
    WechatUiSnapshot snapshot,
    WechatUiNode composer,
  ) {
    final allControls = _actionableMatches(snapshot, _sendLabel);
    final controls = allControls
        .where(
          (node) =>
              node.bounds.valid &&
              node.bounds.bottom > composer.bounds.top &&
              node.bounds.top < composer.bounds.bottom,
        )
        .toList();
    return controls.length == 1 ? controls.single : null;
  }

  List<WechatUiNode> _bubbleCandidates(
    WechatUiSnapshot snapshot,
    WechatUiNode composer,
    String body,
  ) => snapshot.nodes
      .where((node) => _isBubble(snapshot, node, composer, body))
      .toList();

  bool _isBubble(
    WechatUiSnapshot snapshot,
    WechatUiNode node,
    WechatUiNode composer,
    String body,
  ) {
    final width = snapshot.screenWidth;
    final rightSide = width > 0
        ? node.bounds.left > width * 0.45 && node.bounds.right >= width * 0.75
        : node.bounds.left > composer.bounds.left &&
              node.bounds.right >= composer.bounds.right;
    return node.visibleToUser &&
        node.enabled &&
        !node.editable &&
        node.text == body &&
        node.bounds.valid &&
        rightSide &&
        node.bounds.bottom <= composer.bounds.top;
  }

  bool _hasNewBubble(
    WechatUiSnapshot snapshot,
    WechatUiNode composer,
    String body,
    int baselineCount,
  ) {
    final bubbles = _bubbleCandidates(snapshot, composer, body);
    return bubbles.length > baselineCount;
  }

  Future<WechatUiResult> _click(WechatUiSnapshot snapshot, WechatUiNode node) =>
      gateway.clickNode(
        generation: snapshot.generation,
        windowId: snapshot.windowId,
        packageName: packageName,
        nodeId: node.nodeId,
        fingerprint: node.fingerprint,
      );

  WechatSendReceipt _failure(
    String code,
    String message,
    String stage, {
    WechatUiSnapshot? snapshot,
    WechatUiResult? result,
    bool retryable = true,
    bool dispatch = false,
  }) => WechatSendReceipt(
    state: WechatSendState.failed,
    code: code,
    message: message,
    stage: stage,
    dispatch: dispatch,
    verification: const WechatVerification(
      foreground: false,
      title: false,
      composerCleared: false,
      newBubble: false,
    ),
    mayHaveOccurred: result?.dispatchMayHaveOccurred == true || dispatch,
    retryable: retryable,
    windowId: snapshot?.windowId,
    generation: snapshot?.generation,
  );

  WechatSendReceipt _unknown(
    String code,
    String message,
    String stage, {
    WechatUiSnapshot? snapshot,
    bool dispatch = true,
  }) => WechatSendReceipt(
    state: WechatSendState.unknown,
    code: code,
    message: message,
    stage: stage,
    dispatch: dispatch,
    verification: const WechatVerification(
      foreground: false,
      title: false,
      composerCleared: false,
      newBubble: false,
    ),
    mayHaveOccurred: true,
    retryable: false,
    windowId: snapshot?.windowId,
    generation: snapshot?.generation,
  );
}
