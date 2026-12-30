// F-06 notification mirror: background Dart engine + runtime + UI link_bg client.
//
// The phone mirrors system notifications to the PC over the outbound device
// link. Android's KhyNotificationListener only filters/extracts notifications
// into a persisted pending queue and wakes this background engine via
// `mirrorPending` (never starts a foreground service). The engine batches
// outgoing `notification:list` frames (first item immediately, later batches
// <=15 items / 1200ms with a 250ms fallback tick), clears its queue on PC acks,
// replays pending items honestly on reconnect, answers `notification:read` /
// `notification:dismiss` control with `notification:ack`, and reports state.
//
// No remote reply function is implemented in this round. Notification content
// is never logged.
import 'dart:async';
import 'dart:collection';

import 'package:flutter/services.dart';

import 'package:khy_os_client/core/services/bridge_link.dart';
import 'package:khy_os_client/core/services/device_link_protocol.dart';
import 'package:khy_os_client/core/services/link_events.dart';

abstract final class NotificationMirrorFrames {
  static const String list = DeviceLinkFrames.notificationList;
  static const String read = DeviceLinkFrames.notificationRead;
  static const String dismiss = DeviceLinkFrames.notificationDismiss;
  static const String prefix = DeviceLinkFrames.notificationPrefix;

  /// Control frame fallback: {type:'notification:control', action:'read'|'dismiss'}.
  static const String control = 'notification:control';

  /// Batch ack from PC: same type `notification:list` + ack:true / ack_for /
  /// ack_seq (see PC deviceNotificationMirrorService._ackFrame). Older aliases
  /// are accepted too.
  static const String ack = 'notification:ack';
  static const String listAck = 'notification:list:ack';

  /// State carrier: PC service consumes state from `notification:list` frames
  /// (top-level fields or a `state` object); a state-only frame has no items.
  static const String state = 'notification:list';
  static const String stateOnlyField = 'state_only';

  static const String sourcePhone = 'phone';
  static const String sourcePc = 'pc';

  static const String codeDisabled = 'disabled';
  static const String codeUnauthorized = 'unauthorized';
  static const String codeListenerDisconnected = 'listener_disconnected';
  static const String codeOffline = 'offline';
  static const String codeReplay = 'replay_pending';
  static const String codeSent = 'sent';
  static const String codeAcked = 'acked';
  static const String codeControlAck = 'control_ack';
  static const String codeRemoteError = 'remote_error';
  static const String codeReady = 'ready';
}

class NotificationMirrorNotice {
  const NotificationMirrorNotice({
    required this.code,
    required this.message,
    this.nextStep = '',
  });

  final String code;

  /// Problem + cause in one line.
  final String message;

  /// Concrete next action for the user.
  final String nextStep;

  String get text => nextStep.isEmpty ? message : '$message；下一步：$nextStep';
}

class NotificationMirrorConfig {
  const NotificationMirrorConfig({
    this.enabled = false,
    this.whitelist = const <String>[],
    this.blockSensitive = true,
  });

  final bool enabled;
  final List<String> whitelist;
  final bool blockSensitive;

  Map<String, dynamic> toLinkBgMap() => <String, dynamic>{
        'enabled': enabled,
        'whitelist': whitelist,
        'blockSensitive': blockSensitive,
      };
}

class NotificationMirrorItem {
  const NotificationMirrorItem({
    required this.id,
    required this.packageName,
    this.appName = '',
    this.title = '',
    this.body = '',
    this.timestamp = 0,
    this.seq = 0,
  });

  final String id;
  final String packageName;
  final String appName;
  final String title;
  final String body;
  final int timestamp;
  final int seq;

  Map<String, dynamic> toFrameItem() => <String, dynamic>{
        'id': id,
        'key': id,
        'packageName': packageName,
        'package_name': packageName,
        'appName': appName,
        'title': title,
        'body': body,
        'text': body,
        'timestamp': timestamp,
        'source': NotificationMirrorFrames.sourcePhone,
        if (seq > 0) 'seq': seq,
      };

  static NotificationMirrorItem? fromMap(Map<Object?, Object?> raw) {
    String str(Object? value) => value == null ? '' : value.toString();
    int intOf(Object? value) {
      if (value is num) return value.toInt();
      return int.tryParse(value?.toString() ?? '') ?? 0;
    }

    final key = str(raw['key']).trim();
    var id = str(raw['id'] ?? raw['notification_id']).trim();
    if (id.isEmpty) id = key;
    if (id.isEmpty) return null;
    final bodyRaw = raw.containsKey('body') ? raw['body'] : raw['text'];
    return NotificationMirrorItem(
      id: id,
      packageName: str(raw['packageName'] ?? raw['package_name']).trim(),
      appName: str(raw['appName'] ?? raw['app_name']),
      title: str(raw['title']),
      body: str(bodyRaw),
      timestamp: intOf(raw['timestamp'] ?? raw['postTime'] ?? raw['ts']),
      seq: intOf(raw['seq']),
    );
  }
}

/// State snapshot reported to the PC (`notification:state`) and to the UI.
class NotificationMirrorState {
  const NotificationMirrorState({
    this.enabled = false,
    this.authorized = false,
    this.listenerConnected = false,
    this.whitelistCount = 0,
    this.blockSensitive = true,
    this.blockedCount = 0,
    this.seq = 0,
    this.pendingCount = 0,
    this.lastStatus = '',
    this.lastCode = '',
    this.lastMessage = '',
    this.updatedAt = 0,
  });

  final bool enabled;
  final bool authorized;
  final bool listenerConnected;
  final int whitelistCount;
  final bool blockSensitive;
  final int blockedCount;
  final int seq;
  final int pendingCount;
  final String lastStatus;
  final String lastCode;
  final String lastMessage;
  final int updatedAt;

  Map<String, dynamic> toMap() => <String, dynamic>{
        'enabled': enabled,
        'authorized': authorized,
        'listener_connected': listenerConnected,
        'whitelist_count': whitelistCount,
        'block_sensitive': blockSensitive,
        'blocked_count': blockedCount,
        'seq': seq,
        'pending_count': pendingCount,
        'last_status': lastStatus,
        'last_code': lastCode,
        'last_message': lastMessage,
        'updated_at': updatedAt,
      };

  factory NotificationMirrorState.fromMap(
    Map<Object?, Object?>? map, {
    NotificationMirrorState? fallback,
  }) {
    if (map == null) return fallback ?? const NotificationMirrorState();
    bool boolOf(String key, bool previous) {
      if (map.containsKey(key) && map[key] is bool) return map[key] as bool;
      return previous;
    }

    int intOf(String key, int previous) {
      final value = map[key];
      if (value is num) return value.toInt();
      if (value is String) return int.tryParse(value) ?? previous;
      return previous;
    }

    String strOf(String key, String previous) {
      if (!map.containsKey(key)) return previous;
      final value = map[key];
      return value == null ? '' : value.toString();
    }

    final prev = fallback ?? const NotificationMirrorState();
    return NotificationMirrorState(
      enabled: boolOf('enabled', prev.enabled),
      authorized: boolOf('authorized', prev.authorized),
      listenerConnected: boolOf('listener_connected', prev.listenerConnected),
      whitelistCount: intOf('whitelist_count', prev.whitelistCount),
      blockSensitive: boolOf('block_sensitive', prev.blockSensitive),
      blockedCount: intOf('blocked_count', prev.blockedCount),
      seq: intOf('seq', prev.seq),
      pendingCount: intOf('pending_count', prev.pendingCount),
      lastStatus: strOf('last_status', prev.lastStatus),
      lastCode: strOf('last_code', prev.lastCode),
      lastMessage: strOf('last_message', prev.lastMessage),
      updatedAt: intOf('updated_at', prev.updatedAt),
    );
  }

  String get noticeText {
    if (lastMessage.isNotEmpty) return lastMessage;
    if (!enabled) {
      return '通知镜像默认关闭：不读取也不发送手机通知；打开开关后才会镜像';
    }
    if (!authorized) {
      return '通知监听未授权：无法读取手机通知（未授权）；请前往系统「通知使用权」为 khy-os 开启';
    }
    if (!listenerConnected) {
      return '通知监听未连接：系统尚未绑定通知监听服务（listener_disconnected）；'
          '请确认系统「通知使用权」已开启并重启 App';
    }
    if (pendingCount > 0) {
      return '等待发送：已排队 $pendingCount 条通知等待电脑端确认';
    }
    return '通知镜像已开启：等待新通知（白名单 $whitelistCount 个应用）';
  }
}

/// Pure policy helpers mirrored from the native filter and shared by tests.
abstract final class NotificationMirrorPolicy {
  /// Empty whitelist = no package restriction; non-empty = only listed
  /// packages. Package names compare case-insensitively.
  static bool isPackageAllowed(Iterable<String> whitelist, String packageName) {
    final allowed = whitelist
        .map((item) => item.trim().toLowerCase())
        .where((item) => item.isNotEmpty)
        .toList(growable: false);
    if (allowed.isEmpty) return true;
    final pkg = packageName.trim().toLowerCase();
    if (pkg.isEmpty) return false;
    return allowed.contains(pkg);
  }

  static String sanitizeText(String text, {int maxChars = -1}) {
    final limit = maxChars > 0 ? maxChars : DeviceLinkLimits.notificationTextMax;
    final cleaned = text.replaceAll('\u0000', '').trim();
    if (cleaned.length <= limit) return cleaned;
    return cleaned.substring(0, limit);
  }
}

class _MirrorBatch {
  const _MirrorBatch({
    required this.msgId,
    required this.seq,
    required this.ids,
  });

  final String msgId;
  final int seq;
  final List<String> ids;
}

/// State machine half of notification mirroring. All side effects are injected
/// so the policy/behavior tests run without Android or a socket.
class NotificationMirrorEngine {
  NotificationMirrorEngine({
    required void Function(Map<String, dynamic> frame) sendFrame,
    Future<Map<String, dynamic>> Function(List<String> ids, int seq, bool clearAll)?
        ackPending,
    Future<Map<String, dynamic>> Function(List<String> keys, bool all)?
        cancelNotifications,
    Future<void> Function(Map<String, dynamic> state)? reportState,
    void Function(Map<String, dynamic> event)? onControlResult,
    int Function()? nowMs,
    this.batchMax = DeviceLinkLimits.notificationBatchMax,
    this.batchWindowMs = DeviceLinkLimits.notificationBatchWindowMs,
    this.textMax = DeviceLinkLimits.notificationTextMax,
    this.maxItems = DeviceLinkLimits.notificationMaxItems,
  })  : _sendFrame = sendFrame,
        _ackPending = ackPending,
        _cancelNotifications = cancelNotifications,
        _reportState = reportState,
        _onControlResult = onControlResult,
        _nowMs = nowMs ?? (() => DateTime.now().millisecondsSinceEpoch);

  final void Function(Map<String, dynamic> frame) _sendFrame;
  final Future<Map<String, dynamic>> Function(List<String> ids, int seq, bool clearAll)?
      _ackPending;
  final Future<Map<String, dynamic>> Function(List<String> keys, bool all)?
      _cancelNotifications;
  final Future<void> Function(Map<String, dynamic> state)? _reportState;
  final void Function(Map<String, dynamic> event)? _onControlResult;
  final int Function() _nowMs;
  final int batchMax;
  final int batchWindowMs;
  final int textMax;
  final int maxItems;

  bool _enabled = false;
  bool _authorized = false;
  bool _listenerConnected = false;
  bool _online = false;
  bool _disposed = false;
  bool _replaying = false;
  List<String> _whitelist = const <String>[];
  bool _blockSensitive = true;
  int _blockedCount = 0;
  int _seq = 0;
  int _msgSeq = 0;
  int? _nextFlushAt;
  int _reportedPendingCount = 0;
  String _lastStatus = '';
  String _lastCode = '';
  String _lastMessage = '';
  int _updatedAt = 0;

  final LinkedHashMap<String, NotificationMirrorItem> _pending =
      LinkedHashMap<String, NotificationMirrorItem>();
  final Set<String> _sentIds = <String>{};
  final Map<String, _MirrorBatch> _batchesByMsgId = <String, _MirrorBatch>{};
  final Map<int, _MirrorBatch> _batchesBySeq = <int, _MirrorBatch>{};
  final List<String> _stateMsgIds = <String>[];

  bool get enabled => _enabled;
  bool get authorized => _authorized;
  bool get online => _online;
  int get seq => _seq;
  int get pendingCount => _pending.length;
  NotificationMirrorState get state => NotificationMirrorState(
        enabled: _enabled,
        authorized: _authorized,
        listenerConnected: _listenerConnected,
        whitelistCount: _whitelist.length,
        blockSensitive: _blockSensitive,
        blockedCount: _blockedCount,
        seq: _seq,
        pendingCount: _pending.isEmpty ? _reportedPendingCount : _pending.length,
        lastStatus: _lastStatus,
        lastCode: _lastCode,
        lastMessage: _lastMessage,
        updatedAt: _updatedAt > 0 ? _updatedAt : _nowMs(),
      );

  /// Update environment facts coming from native prefs / listener / link.
  void updateEnvironment({
    bool? enabled,
    bool? authorized,
    bool? listenerConnected,
    Iterable<String>? whitelist,
    bool? blockSensitive,
    int? blockedCount,
    int? pendingCount,
    bool? online,
  }) {
    if (_disposed) return;
    final wasEnabled = _enabled;
    if (enabled != null) _enabled = enabled;
    if (authorized != null) _authorized = authorized;
    if (listenerConnected != null) _listenerConnected = listenerConnected;
    if (online != null) _online = online;
    if (whitelist != null) {
      _whitelist = whitelist
          .map((item) => item.trim())
          .where((item) => item.isNotEmpty)
          .toList(growable: false);
    }
    if (blockSensitive != null) _blockSensitive = blockSensitive;
    if (blockedCount != null) _blockedCount = blockedCount;
    if (pendingCount != null) _reportedPendingCount = pendingCount;

    if (wasEnabled && !_enabled) {
      _clearLocalQueue();
      unawaited(_ackPendingFor(const <String>[], 0, true));
    }
    _setEnvironmentNotice(previousCode: _lastCode);
    _emitState();
  }

  void _setEnvironmentNotice({String previousCode = ''}) {
    if (!_enabled) {
      _setNotice(
        NotificationMirrorFrames.codeDisabled,
        '通知镜像已关闭：停止读取与发送手机通知（默认关闭）',
        '需要镜像时再打开开关',
        emit: false,
      );
      return;
    }
    if (!_authorized) {
      _setNotice(
        NotificationMirrorFrames.codeUnauthorized,
        '通知监听未授权：无法读取手机通知（未授权）；请前往系统「通知使用权」为 khy-os 开启',
        '授权后回到本页即可开启镜像',
        emit: false,
      );
      return;
    }
    if (!_listenerConnected) {
      _setNotice(
        NotificationMirrorFrames.codeListenerDisconnected,
        '通知监听未连接：系统尚未绑定通知监听服务（listener_disconnected）；请重新授予通知使用权或重启 App',
        '',
        emit: false,
      );
      return;
    }
    if (!_online) {
      final pending = _pending.length > 0 ? _pending.length : _reportedPendingCount;
      _setNotice(
        NotificationMirrorFrames.codeOffline,
        '电脑端未连接：通知暂存手机队列（$pending 条待发）；等待出向链路 auth:ok 后自动补发',
        '检查电脑端 khy server 是否启动',
        emit: false,
      );
      return;
    }
    if (previousCode == NotificationMirrorFrames.codeDisabled ||
        previousCode == NotificationMirrorFrames.codeUnauthorized ||
        previousCode == NotificationMirrorFrames.codeListenerDisconnected ||
        previousCode == NotificationMirrorFrames.codeOffline ||
        previousCode.isEmpty) {
      final scope = _whitelist.isEmpty
          ? '全部应用（白名单为空）'
          : '白名单 ${_whitelist.length} 个应用';
      _setNotice(
        NotificationMirrorFrames.codeReady,
        '通知镜像已开启：等待新通知（$scope；敏感屏蔽${_blockSensitive ? '开' : '关'}）',
        '',
        emit: false,
      );
    }
  }

  /// Feed pending items read from the native persisted queue (or a test).
  Future<void> handlePending(List<Map<String, Object?>> rawItems) async {
    if (_disposed) return;
    if (!_enabled) {
      _setEnvironmentNotice();
      _emitState();
      return;
    }
    if (!_authorized) {
      _setEnvironmentNotice();
      _emitState();
      return;
    }
    var added = 0;
    for (final raw in rawItems) {
      final item = NotificationMirrorItem.fromMap(raw);
      if (item == null) continue;
      if (!NotificationMirrorPolicy.isPackageAllowed(_whitelist, item.packageName)) {
        continue;
      }
      final safe = NotificationMirrorItem(
        id: item.id,
        packageName: item.packageName,
        appName: item.appName,
        title: NotificationMirrorPolicy.sanitizeText(item.title, maxChars: textMax),
        body: NotificationMirrorPolicy.sanitizeText(item.body, maxChars: textMax),
        timestamp: item.timestamp,
        seq: item.seq,
      );
      final existed = _pending.containsKey(safe.id);
      _pending.remove(safe.id);
      _pending[safe.id] = safe;
      while (_pending.length > maxItems) {
        final oldest = _pending.keys.first;
        _pending.remove(oldest);
        _sentIds.remove(oldest);
      }
      if (!existed) added += 1;
    }
    _reportedPendingCount = _pending.length;
    if (added > 0) {
      _updatedAt = _nowMs();
    }
    if (!_online) {
      _setEnvironmentNotice(previousCode: NotificationMirrorFrames.codeOffline);
      _emitState();
      return;
    }
    if (!_hasUnsent()) {
      _emitState();
      return;
    }
    final now = _nowMs();
    final dueAt = _nextFlushAt;
    if (dueAt == null || now >= dueAt) {
      // Queue idle or batch window elapsed: send immediately (first item never
      // waits for the 1200ms batch window).
      await _sendBatch(replay: _replaying, now: now);
      _nextFlushAt = now + batchWindowMs;
    } else {
      _emitState();
    }
  }

  bool _hasUnsent() =>
      _pending.keys.any((id) => !_sentIds.contains(id));

  /// 250ms fallback tick + due batch flush. First item is sent immediately by
  /// handlePending; this drains queued follow-ups up to batchMax per window.
  Future<void> flushDue() async {
    if (_disposed) return;
    if (!_enabled || !_authorized || !_online) return;
    final unsent = _pending.values
        .where((item) => !_sentIds.contains(item.id))
        .toList(growable: false);
    final now = _nowMs();
    final dueAt = _nextFlushAt;
    if (unsent.isEmpty) {
      if (dueAt != null && now >= dueAt) _nextFlushAt = null;
      return;
    }
    if (dueAt != null && now < dueAt) return;
    await _sendBatch(replay: _replaying, now: now);
    _nextFlushAt = now + batchWindowMs;
  }

  Future<void> handleLinkState({required bool online}) async {
    if (_disposed) return;
    final wasOnline = _online;
    _online = online;
    if (!online) {
      if (wasOnline) {
        _setEnvironmentNotice(previousCode: NotificationMirrorFrames.codeOffline);
        _emitState();
      }
      return;
    }
    if (!_enabled || !_authorized) {
      _setEnvironmentNotice();
      _emitState();
      return;
    }
    if (_pending.isNotEmpty) {
      await _replayPending();
    } else {
      _setEnvironmentNotice(previousCode: NotificationMirrorFrames.codeOffline);
      _emitState();
    }
  }

  Future<void> _replayPending() async {
    final now = _nowMs();
    _replaying = true;
    _sentIds.clear();
    _batchesByMsgId.clear();
    _batchesBySeq.clear();
    _nextFlushAt = null;
    await _sendBatch(replay: true, now: now);
    _nextFlushAt = now + batchWindowMs;
  }

  Future<void> handleInboundFrame(Map<String, dynamic> frame) async {
    if (_disposed) return;
    final type = _stringOf(frame['type']);
    if (type == NotificationMirrorFrames.read ||
        type == NotificationMirrorFrames.dismiss ||
        type == NotificationMirrorFrames.control) {
      await _handleControl(frame, type);
      return;
    }
    if (type == NotificationMirrorFrames.list) {
      // PC batches and control acks share `notification:list`; `ack:true` /
      // `ack_for` / `ack_seq` identify an acknowledgment, not a new list.
      await _handleAck(frame);
      return;
    }
    if (type == NotificationMirrorFrames.ack ||
        type == NotificationMirrorFrames.listAck) {
      await _handleAck(frame);
      return;
    }
    if (type == DeviceLinkFrames.error) {
      _handleErrorFrame(frame);
      return;
    }
  }

  Future<void> _handleAck(Map<String, dynamic> frame) async {
    final replyTo = _stringOf(
      frame['reply_to'] ??
          frame['replyTo'] ??
          frame['ack_for'] ??
          frame['ackFor'] ??
          frame['msg_id'] ??
          frame['msgId'],
    );
    if (replyTo.isNotEmpty && _stateMsgIds.contains(replyTo)) {
      // Acks for state-only frames must not clobber the queue notices.
      return;
    }
    var batch = replyTo.isNotEmpty ? _batchesByMsgId[replyTo] : null;
    final seq = _intOf(
      frame['seq'] ?? frame['ack_seq'] ?? frame['ackSeq'] ?? frame['batch_seq'],
    );
    if (batch == null && seq > 0) batch = _batchesBySeq[seq];
    final ids = <String>[];
    if (batch != null) {
      ids.addAll(batch.ids);
    } else {
      _addIds(frame['ids'], ids);
      _addIds(frame['keys'], ids);
    }
    if (batch == null && ids.isEmpty && seq <= 0) {
      // State-only / control ack without a matching local batch: nothing to clear.
      return;
    }
    var removed = 0;
    for (final id in ids) {
      if (_pending.remove(id) != null) removed += 1;
      _sentIds.remove(id);
    }
    if (batch != null) {
      _batchesByMsgId.remove(batch.msgId);
      _batchesBySeq.remove(batch.seq);
    }
    if (!_hasUnsent()) {
      _replaying = false;
      _nextFlushAt = null;
    }
    await _ackPendingFor(ids, seq > 0 ? seq : 0, false);
    _reportedPendingCount = _pending.length;
    _setNotice(
      NotificationMirrorFrames.codeAcked,
      '电脑端已确认通知批次：seq=${seq > 0 ? seq : '-'}，已从队列清除 $removed 条',
      '',
      emit: false,
    );
    _emitState();
  }

  Future<void> _handleControl(Map<String, dynamic> frame, String type) async {
    var action = type == NotificationMirrorFrames.read
        ? 'read'
        : (type == NotificationMirrorFrames.dismiss ? 'dismiss' : '');
    if (action.isEmpty) {
      action = _stringOf(frame['action'] ?? frame['op']);
    }
    if (action.isEmpty) action = 'dismiss';
    final keys = <String>[];
    _addIds(frame['keys'], keys);
    _addIds(frame['ids'], keys);
    _addIds(frame['notification_keys'], keys);
    _addIds(frame['id'], keys);
    _addIds(frame['notification_id'], keys);
    final all = frame['all'] == true;

    Map<String, dynamic> cancelResult = <String, dynamic>{};
    try {
      final result = await _cancelNotifications?.call(keys, all);
      if (result != null) cancelResult = Map<String, dynamic>.from(result);
    } catch (_) {
      cancelResult = <String, dynamic>{
        'ok': false,
        'code': 'cancel_failed',
        'message': '取消系统通知失败：原生通知监听未响应',
      };
    }
    final ok = cancelResult['ok'] != false;
    final canceledValue = cancelResult['canceled'];
    final canceledCount = canceledValue is num
        ? canceledValue.toInt()
        : (all ? 1 : keys.length);
    final failedValue = cancelResult['failed'];
    final failedCount = failedValue is num ? failedValue.toInt() : 0;

    final removedIds = <String>[];
    if (all) {
      removedIds.addAll(_pending.keys);
      _pending.clear();
      _sentIds.clear();
    } else {
      for (final key in keys) {
        if (_pending.remove(key) != null) removedIds.add(key);
        _sentIds.remove(key);
      }
    }
    if (removedIds.isNotEmpty || keys.isNotEmpty || all) {
      await _ackPendingFor(removedIds.isEmpty ? keys : removedIds, 0, all);
    }
    _reportedPendingCount = _pending.length;

    final incomingId = _stringOf(
      frame['msg_id'] ?? frame['msgId'] ?? frame['request_id'] ?? frame['id'] ?? '',
    );
    final now = _nowMs();
    final ack = <String, dynamic>{
      'type': NotificationMirrorFrames.ack,
      'protocol': DeviceLinkProtocol.protocolVersion,
      'msg_id': 'notif-control-${now}-${_msgSeq++}',
      'direction': DeviceLinkDirections.phoneToPc,
      'source': NotificationMirrorFrames.sourcePhone,
      'action': action,
      'control': 'ack',
      'ok': ok,
      'success': ok,
      'accepted': ok,
      'status': ok ? 'ok' : 'failed',
      'canceled': canceledCount,
      'failed': failedCount,
      'keys': keys,
      if (incomingId.isNotEmpty) 'reply_to': incomingId,
      if (incomingId.isNotEmpty) 'ack_for': incomingId,
      'timestamp': now,
      'ts': now,
    };
    final code = _stringOf(cancelResult['code']);
    final message = _stringOf(cancelResult['message']);
    if (!ok && code.isNotEmpty) ack['code'] = code;
    if (message.isNotEmpty) ack['message'] = message;
    _sendFrame(ack);

    final event = <String, dynamic>{
      'type': 'notificationControlResult',
      'action': action,
      'ok': ok,
      'canceled': canceledCount,
      'failed': failedCount,
      'msg_id': incomingId,
      'code': code,
      'message': message,
      'ts': now,
    };
    _onControlResult?.call(event);

    final actionLabel = action == 'read' ? '已读' : '清除';
    final messageText = ok
        ? '已处理电脑端$actionLabel请求：${all ? '全部通知' : '${keys.length} 个通知键'}，系统取消 $canceledCount 条（cancelNotification）'
        : '处理电脑端$actionLabel请求失败：${code.isEmpty ? 'cancel_failed' : code}${message.isEmpty ? '' : '（$message）'}；请确认系统「通知使用权」仍已开启';
    _setNotice(
      NotificationMirrorFrames.codeControlAck,
      messageText,
      ok ? '' : '重新开启通知使用权后，电脑端可再次清除',
      emit: false,
    );
    _emitState();
  }

  void _handleErrorFrame(Map<String, dynamic> frame) {
    final code = DeviceLinkProtocol.errorCodeOf(frame);
    final message = DeviceLinkProtocol.errorMessageOf(frame);
    final replyTo = _stringOf(frame['reply_to'] ?? frame['replyTo']);
    final relevant = replyTo.startsWith('notif-') ||
        _batchesByMsgId.containsKey(replyTo) ||
        code.contains('notification');
    if (!relevant) return;
    _setNotice(
      NotificationMirrorFrames.codeRemoteError,
      '电脑端未接收通知批次：${code.isEmpty ? 'unknown_error' : code}${message.isEmpty ? '' : '（$message）'}；通知保留在手机队列等待重试',
      '请确认电脑端已更新到支持通知镜像的版本',
      emit: true,
    );
  }

  Future<void> _sendBatch({required bool replay, required int now}) async {
    final items = _pending.values
        .where((item) => !_sentIds.contains(item.id))
        .take(batchMax)
        .toList(growable: false);
    if (items.isEmpty) return;

    _seq += 1;
    final msgId = 'notif-$now-${_msgSeq++}-$_seq';
    final frame = <String, dynamic>{
      'type': NotificationMirrorFrames.list,
      'protocol': DeviceLinkProtocol.protocolVersion,
      'msg_id': msgId,
      'direction': DeviceLinkDirections.phoneToPc,
      'source': NotificationMirrorFrames.sourcePhone,
      'seq': _seq,
      'state': _stateFields(),
      ..._stateFields(),
      'items': items.map((item) => item.toFrameItem()).toList(growable: false),
      'timestamp': now,
      'ts': now,
      if (replay) 'replay': true,
      if (replay) 'replay_reason': 'reconnect',
    };
    _sendFrame(frame);
    final ids = items.map((item) => item.id).toList(growable: false);
    _sentIds.addAll(ids);
    final batch = _MirrorBatch(msgId: msgId, seq: _seq, ids: ids);
    _batchesByMsgId[msgId] = batch;
    _batchesBySeq[_seq] = batch;
    if (_batchesByMsgId.length > 256) {
      final oldest = _batchesByMsgId.keys.first;
      final removed = _batchesByMsgId.remove(oldest);
      if (removed != null) _batchesBySeq.remove(removed.seq);
    }

    if (replay) {
      _setNotice(
        NotificationMirrorFrames.codeReplay,
        '补发中：正在补发 ${items.length} 条暂存通知到电脑（seq=$_seq，延迟可能>1s）',
        '等待电脑端确认后队列自动清除',
        emit: false,
      );
    } else {
      _setNotice(
        NotificationMirrorFrames.codeSent,
        '已镜像手机通知到电脑：seq=$_seq（本批 ${items.length} 条，待确认 ${_pending.length} 条）',
        '',
        emit: false,
      );
    }
    _emitState();
  }

  Future<void> _ackPendingFor(List<String> ids, int seq, bool clearAll) async {
    try {
      await _ackPending?.call(ids, seq, clearAll);
    } catch (_) {
      // Native ack is best-effort; queue state remains observable locally.
    }
  }

  void _setNotice(
    String code,
    String message,
    String nextStep, {
    bool emit = true,
  }) {
    _lastCode = code;
    _lastStatus = message;
    _lastMessage = NotificationMirrorNotice(
      code: code,
      message: message,
      nextStep: nextStep,
    ).text;
    _updatedAt = _nowMs();
    if (emit) _emitState();
  }

  Map<String, dynamic> _stateFields() => <String, dynamic>{
        'enabled': _enabled,
        'authorized': _authorized,
        'listener_connected': _listenerConnected,
        'whitelist_count': _whitelist.length,
        'block_sensitive': _blockSensitive,
        'blocked_count': _blockedCount,
        'seq': _seq,
        'replaying': _replaying,
      };

  void _emitState() {
    if (_disposed) return;
    final snapshot = state;
    final now = _nowMs();
    final fields = _stateFields();
    if (_online) {
      final msgId = 'notif-state-$now-${_msgSeq++}';
      final frame = <String, dynamic>{
        'type': NotificationMirrorFrames.state,
        'protocol': DeviceLinkProtocol.protocolVersion,
        'msg_id': msgId,
        'direction': DeviceLinkDirections.phoneToPc,
        'source': NotificationMirrorFrames.sourcePhone,
        NotificationMirrorFrames.stateOnlyField: true,
        'state': fields,
        ...fields,
        'pending_count': snapshot.pendingCount,
        'last_status': snapshot.lastStatus,
        'last_code': snapshot.lastCode,
        'last_message': snapshot.lastMessage,
        'timestamp': now,
        'ts': now,
      };
      _stateMsgIds.add(msgId);
      while (_stateMsgIds.length > 64) {
        _stateMsgIds.removeAt(0);
      }
      _sendFrame(frame);
    }
    try {
      _reportState?.call(snapshot.toMap());
    } catch (_) {
      // A reporting failure must not break mirroring.
    }
  }

  Future<Map<String, dynamic>> applyConfig({
    bool? enabled,
    Iterable<String>? whitelist,
    bool? blockSensitive,
  }) async {
    updateEnvironment(
      enabled: enabled,
      whitelist: whitelist,
      blockSensitive: blockSensitive,
    );
    return <String, dynamic>{'ok': true, ...state.toMap()};
  }

  void _addIds(Object? raw, List<String> out) {
    if (raw == null) return;
    void addOne(Object? item) {
      if (item == null) return;
      final text = item.toString().trim();
      if (text.isNotEmpty && !out.contains(text)) out.add(text);
    }

    if (raw is Iterable) {
      for (final item in raw) {
        addOne(item);
      }
      return;
    }
    addOne(raw);
  }

  void _clearLocalQueue() {
    _pending.clear();
    _sentIds.clear();
    _batchesByMsgId.clear();
    _batchesBySeq.clear();
    _stateMsgIds.clear();
    _nextFlushAt = null;
    _replaying = false;
    _reportedPendingCount = 0;
  }

  String _stringOf(Object? value) => value == null ? '' : value.toString().trim();

  int _intOf(Object? value) {
    if (value is num) return value.toInt();
    return int.tryParse(value?.toString() ?? '') ?? 0;
  }

  void dispose() {
    _disposed = true;
    _clearLocalQueue();
  }
}

/// Background runtime: wires [NotificationMirrorEngine] to BridgeLink frames,
/// native `link_events` / device channel, and the shared `link_bg` request
/// channel (native -> background `mirrorPending` / `mirrorConfig`).
class NotificationMirrorRuntime {
  NotificationMirrorRuntime._();

  static final NotificationMirrorRuntime instance = NotificationMirrorRuntime._();

  static const MethodChannel _deviceChannel =
      MethodChannel('com.khyos.khy_os_client/device');
  static const Duration _nativeTimeout = Duration(seconds: 3);

  NotificationMirrorEngine? _engine;
  StreamSubscription<Map<String, dynamic>>? _linkEventsSub;
  StreamSubscription<Map<String, dynamic>>? _framesSub;
  Timer? _flushTimer;
  Timer? _linkTimer;
  bool _started = false;
  bool _lastOnline = false;
  bool _syncing = false;

  NotificationMirrorEngine? get engine => _engine;

  Future<void> ensureStarted() async {
    if (_started) return;
    _started = true;
    try {
      final engine = NotificationMirrorEngine(
        sendFrame: (frame) => BridgeLink.instance.sendMessageCenterFrame(frame),
        ackPending: _ackPending,
        cancelNotifications: _cancelNotifications,
        reportState: _reportState,
        onControlResult: _broadcastControlResult,
        nowMs: () => DateTime.now().millisecondsSinceEpoch,
      );
      _engine = engine;
      _linkEventsSub = LinkEvents.stream.listen(_onLinkEvent);
      _framesSub = BridgeLink.instance.notificationEvents.listen((frame) {
        unawaited(engine.handleInboundFrame(Map<String, dynamic>.from(frame)));
      });
      await _syncAll();
      _lastOnline = _isOnline();
      await engine.handleLinkState(online: _lastOnline);
      // 250ms fallback tick drains due batches even if a batch window timer was
      // missed offline/Doze; the link check runs once per second.
      var ticks = 0;
      _flushTimer = Timer.periodic(const Duration(milliseconds: 250), (_) async {
        unawaited(engine.flushDue());
        ticks += 1;
        if (ticks >= 4) {
          ticks = 0;
          await _checkLink();
        }
      });
    } catch (_) {
      // Platform channels unavailable (unit tests): fail-soft.
    }
  }

  bool _isOnline() =>
      BridgeLink.instance.connected && BridgeLink.status.authState == 'ok';

  Future<void> _checkLink() async {
    final engine = _engine;
    if (engine == null) return;
    final online = _isOnline();
    if (online == _lastOnline) return;
    _lastOnline = online;
    await engine.handleLinkState(online: online);
  }

  void _onLinkEvent(Map<String, dynamic> event) {
    final engine = _engine;
    if (engine == null) return;
    // Our own broadcasts are fanned out to both engines; ignore echoes so
    // updateEnvironment -> reportState -> broadcast never loops.
    if (event['source']?.toString() == 'background') return;
    final type = event['type']?.toString() ?? '';
    if (type == 'mirrorPending') {
      unawaited(_refreshPending());
      return;
    }
    if (type == 'mirrorState' || type == 'mirrorListenerState') {
      engine.updateEnvironment(
        enabled: event['enabled'] is bool ? event['enabled'] as bool : null,
        authorized:
            event['authorized'] is bool ? event['authorized'] as bool : null,
        listenerConnected: event['listener_connected'] is bool
            ? event['listener_connected'] as bool
            : null,
        blockSensitive: event['block_sensitive'] is bool
            ? event['block_sensitive'] as bool
            : null,
        blockedCount:
            event['blocked_count'] is num ? (event['blocked_count'] as num).toInt() : null,
        pendingCount: event['pending_count'] is num
            ? (event['pending_count'] as num).toInt()
            : null,
      );
    }
  }

  Future<Map<Object?, Object?>?> _invokeNative(
    String method,
    Map<String, dynamic> args,
  ) async {
    try {
      return await _deviceChannel
          .invokeMethod<Map<Object?, Object?>>(method, args)
          .timeout(_nativeTimeout);
    } catch (_) {
      return null;
    }
  }

  Future<void> _syncAll() async {
    final engine = _engine;
    if (engine == null || _syncing) return;
    _syncing = true;
    try {
      final snapshot = await _invokeNative('mirrorGetState', <String, dynamic>{
        'source': 'background',
      });
      _applyNativeState(snapshot);
      final pending = await _invokeNative('mirrorListPending', <String, dynamic>{
        'source': 'background',
      });
      if (pending != null && pending['items'] is List) {
        final items = <Map<String, Object?>>[];
        for (final raw in pending['items'] as List) {
          if (raw is Map) {
            final map = <String, Object?>{};
            for (final entry in raw.entries) {
              map[entry.key.toString()] = entry.value;
            }
            items.add(map);
          }
        }
        await engine.handlePending(items);
      }
    } finally {
      _syncing = false;
    }
  }

  Future<void> _refreshPending() async {
    final engine = _engine;
    if (engine == null || _syncing) return;
    _syncing = true;
    try {
      final snapshot = await _invokeNative('mirrorGetState', <String, dynamic>{
        'source': 'background',
      });
      _applyNativeState(snapshot);
      final pending = await _invokeNative('mirrorListPending', <String, dynamic>{
        'source': 'background',
      });
      if (pending != null) {
        if (pending['authorized'] is bool) {
          engine.updateEnvironment(authorized: pending['authorized'] as bool);
        }
        if (pending['listener_connected'] is bool) {
          engine.updateEnvironment(
            listenerConnected: pending['listener_connected'] as bool,
          );
        }
        final rawItems = pending['items'];
        final items = <Map<String, Object?>>[];
        if (rawItems is List) {
          for (final raw in rawItems) {
            if (raw is Map) {
              final map = <String, Object?>{};
              for (final entry in raw.entries) {
                map[entry.key.toString()] = entry.value;
              }
              items.add(map);
            }
          }
        }
        await engine.handlePending(items);
      }
    } finally {
      _syncing = false;
    }
  }

  void _applyNativeState(Map<Object?, Object?>? snapshot) {
    final engine = _engine;
    if (engine == null || snapshot == null) return;
    final whitelist = <String>[];
    final rawWhitelist = snapshot['whitelist'];
    if (rawWhitelist is List) {
      for (final item in rawWhitelist) {
        if (item != null) whitelist.add(item.toString());
      }
    }
    int? intOf(Object? value) => value is num ? value.toInt() : null;
    engine.updateEnvironment(
      enabled: snapshot['enabled'] is bool ? snapshot['enabled'] as bool : null,
      authorized:
          snapshot['authorized'] is bool ? snapshot['authorized'] as bool : null,
      listenerConnected: snapshot['listener_connected'] is bool
          ? snapshot['listener_connected'] as bool
          : null,
      whitelist: snapshot.containsKey('whitelist') ? whitelist : null,
      blockSensitive: snapshot['block_sensitive'] is bool
          ? snapshot['block_sensitive'] as bool
          : null,
      blockedCount: intOf(snapshot['blocked_count']),
      pendingCount: intOf(snapshot['pending_count']),
    );
  }

  Future<Map<String, dynamic>> _ackPending(
    List<String> ids,
    int seq,
    bool clearAll,
  ) async {
    final reply = await _invokeNative('mirrorAck', <String, dynamic>{
      'source': 'background',
      'ids': ids,
      'seq': seq,
      'clearAll': clearAll,
    });
    if (reply == null) {
      return <String, dynamic>{'ok': false, 'code': 'native_unavailable'};
    }
    return <String, dynamic>{
      for (final entry in reply.entries) entry.key.toString(): entry.value,
    };
  }

  Future<Map<String, dynamic>> _cancelNotifications(
    List<String> keys,
    bool all,
  ) async {
    final reply = await _invokeNative('mirrorCancel', <String, dynamic>{
      'source': 'background',
      'keys': keys,
      'all': all,
    });
    if (reply == null) {
      return <String, dynamic>{
        'ok': false,
        'code': 'native_unavailable',
        'message': '取消系统通知失败：原生通道未应答',
      };
    }
    return <String, dynamic>{
      for (final entry in reply.entries) entry.key.toString(): entry.value,
    };
  }

  Future<void> _reportState(Map<String, dynamic> state) async {
    final payload = <String, dynamic>{'source': 'background', ...state};
    await _invokeNative('mirrorReportState', payload);
    await _broadcast(<String, dynamic>{
      'source': 'background',
      'type': 'mirrorState',
      ...state,
    });
  }

  Future<void> _broadcastControlResult(Map<String, dynamic> event) async {
    await _broadcast(<String, dynamic>{
      'source': 'background',
      'type': 'notificationControlResult',
      ...event,
    });
  }

  Future<void> _broadcast(Map<String, dynamic> event) async {
    final payload = <String, dynamic>{
      for (final entry in event.entries) entry.key.toString(): entry.value,
    };
    await _invokeNative('broadcastLinkEvent', payload);
  }

  bool handlesLinkBgMethod(String method) =>
      method == 'mirrorPending' ||
      method == 'mirrorConfig' ||
      method == 'mirrorGetState';

  Future<dynamic> handleLinkBgCall(MethodCall call) async {
    final engine = _engine;
    switch (call.method) {
      case 'mirrorPending':
        await _refreshPending();
        return <String, dynamic>{
          'ok': true,
          ...(engine?.state.toMap() ?? const NotificationMirrorState().toMap()),
        };
      case 'mirrorConfig':
        final args = <String, dynamic>{};
        final raw = call.arguments;
        if (raw is Map) {
          for (final entry in raw.entries) {
            args[entry.key.toString()] = entry.value;
          }
        }
        final saved = await _invokeNative('mirrorSetConfig', <String, dynamic>{
          'source': 'background',
          ...args,
        });
        if (saved == null) {
          return <String, dynamic>{
            'ok': false,
            'code': 'background_not_ready',
            'message': '切换通知镜像失败：后台通道未应答（background_not_ready）；请重新打开 App 后重试',
            'nextStep': '重新打开 App 后重试',
          };
        }
        _applyNativeState(saved);
        await _syncAll();
        await _checkLink();
        final snapshot = await _invokeNative('mirrorGetState', <String, dynamic>{
          'source': 'background',
        });
        if (snapshot != null) {
          final out = <String, dynamic>{'ok': true};
          for (final entry in snapshot.entries) {
            out[entry.key.toString()] = entry.value;
          }
          final engineState = engine?.state ?? const NotificationMirrorState();
          if (engineState.lastMessage.isNotEmpty) {
            out['last_status'] = engineState.lastStatus;
            out['last_code'] = engineState.lastCode;
            out['last_message'] = engineState.lastMessage;
          }
          out['seq'] = engineState.seq;
          out['pending_count'] = engineState.pendingCount;
          return out;
        }
        final state = engine?.state ?? const NotificationMirrorState();
        return <String, dynamic>{'ok': true, ...state.toMap()};
      case 'mirrorGetState':
        if (engine == null) {
          return <String, dynamic>{
            'ok': true,
            ...const NotificationMirrorState().toMap(),
          };
        }
        return <String, dynamic>{'ok': true, ...engine.state.toMap()};
    }
    return <String, dynamic>{'ok': false, 'code': 'unknown_method'};
  }

  /// Test hook: stop timers/subscriptions and detach the engine.
  Future<void> disposeForTest() async {
    _flushTimer?.cancel();
    _flushTimer = null;
    _linkTimer?.cancel();
    _linkTimer = null;
    try {
      await _linkEventsSub?.cancel();
    } catch (_) {}
    _linkEventsSub = null;
    try {
      await _framesSub?.cancel();
    } catch (_) {}
    _framesSub = null;
    _engine?.dispose();
    _engine = null;
    _started = false;
    _lastOnline = false;
    _syncing = false;
  }
}

/// UI-facing snapshot (native `mirrorGetState` / `getLinkSnapshot` / events).
class NotificationMirrorUiState {
  const NotificationMirrorUiState({
    this.enabled = false,
    this.authorized = false,
    this.listenerConnected = false,
    this.whitelist = const <String>[],
    this.whitelistCount = 0,
    this.blockSensitive = true,
    this.blockedCount = 0,
    this.seq = 0,
    this.pendingCount = 0,
    this.lastStatus = '',
    this.lastCode = '',
    this.lastMessage = '',
    this.updatedAt = 0,
  });

  final bool enabled;
  final bool authorized;
  final bool listenerConnected;
  final List<String> whitelist;
  final int whitelistCount;
  final bool blockSensitive;
  final int blockedCount;
  final int seq;
  final int pendingCount;
  final String lastStatus;
  final String lastCode;
  final String lastMessage;
  final int updatedAt;

  factory NotificationMirrorUiState.fromMap(
    Map<Object?, Object?>? map, {
    NotificationMirrorUiState? fallback,
  }) {
    final prev = fallback ?? const NotificationMirrorUiState();
    if (map == null) return prev;
    bool boolOf(String key, bool previous) =>
        map[key] is bool ? map[key] as bool : previous;
    int intOf(String key, int previous) {
      final value = map[key];
      if (value is num) return value.toInt();
      if (value is String) return int.tryParse(value) ?? previous;
      return previous;
    }

    String strOf(String key, String previous) {
      if (!map.containsKey(key)) return previous;
      final value = map[key];
      return value == null ? '' : value.toString();
    }

    var whitelist = prev.whitelist;
    final rawWhitelist = map['whitelist'];
    if (rawWhitelist is List) {
      whitelist = rawWhitelist
          .where((item) => item != null)
          .map((item) => item.toString())
          .toList(growable: false);
    }
    final whitelistCount = intOf('whitelist_count', whitelist.length);
    return NotificationMirrorUiState(
      enabled: boolOf('enabled', prev.enabled),
      authorized: boolOf('authorized', prev.authorized),
      listenerConnected: boolOf('listener_connected', prev.listenerConnected),
      whitelist: whitelist,
      whitelistCount: whitelistCount,
      blockSensitive: boolOf('block_sensitive', prev.blockSensitive),
      blockedCount: intOf('blocked_count', prev.blockedCount),
      seq: intOf('seq', prev.seq),
      pendingCount: intOf('pending_count', prev.pendingCount),
      lastStatus: strOf('last_status', prev.lastStatus),
      lastCode: strOf('last_code', prev.lastCode),
      lastMessage: strOf('last_message', prev.lastMessage),
      updatedAt: intOf('updated_at', prev.updatedAt),
    );
  }

  String get noticeText {
    if (lastMessage.isNotEmpty) return lastMessage;
    if (!enabled) {
      return '通知镜像默认关闭：不读取也不发送手机通知；打开开关后才会镜像';
    }
    if (!authorized) {
      return '通知监听未授权：无法读取手机通知（未授权）；请前往系统「通知使用权」为 khy-os 开启';
    }
    if (!listenerConnected) {
      return '通知监听未连接：系统尚未绑定通知监听服务（listener_disconnected）；'
          '请确认系统「通知使用权」已开启并重启 App';
    }
    if (pendingCount > 0) {
      return '等待发送：已排队 $pendingCount 条通知等待电脑端确认';
    }
    return '通知镜像已开启：等待新通知（白名单 $whitelistCount 个应用）';
  }
}

class NotificationMirrorLinkResult {
  const NotificationMirrorLinkResult({
    required this.ok,
    this.state = const NotificationMirrorUiState(),
    this.code = '',
    this.message = '',
    this.nextStep = '',
  });

  final bool ok;
  final NotificationMirrorUiState state;
  final String code;
  final String message;
  final String nextStep;

  String get failureText {
    if (message.isEmpty) return code.isEmpty ? '切换通知镜像失败' : code;
    if (nextStep.isEmpty) return message;
    return '$message；下一步：$nextStep';
  }
}

/// UI engine -> native `link_bg` client for notification mirror settings/state.
class NotificationMirrorLinkClient {
  NotificationMirrorLinkClient({MethodChannel? channel})
      : _channel = channel ??
            const MethodChannel('com.khyos.khy_os_client/link_bg');

  static final NotificationMirrorLinkClient instance =
      NotificationMirrorLinkClient();

  final MethodChannel _channel;
  static const Duration _rpcTimeout = Duration(seconds: 3);

  Future<NotificationMirrorUiState> getState() async {
    try {
      final reply = await _channel
          .invokeMethod<Map<Object?, Object?>>('mirrorGetState')
          .timeout(_rpcTimeout);
      if (reply != null) return NotificationMirrorUiState.fromMap(reply);
    } catch (_) {
      // Fall through to the combined link snapshot below.
    }
    try {
      final snap = await _channel
          .invokeMethod<Map<Object?, Object?>>('getLinkSnapshot')
          .timeout(_rpcTimeout);
      final mirror = snap?['mirror'];
      if (mirror is Map) {
        return NotificationMirrorUiState.fromMap(mirror.cast<Object?, Object?>());
      }
    } catch (_) {}
    return const NotificationMirrorUiState();
  }

  Future<NotificationMirrorLinkResult> setConfig({
    required bool enabled,
    required List<String> whitelist,
    required bool blockSensitive,
  }) async {
    try {
      final reply = await _channel.invokeMethod<Map<Object?, Object?>>(
        'mirrorConfig',
        <String, dynamic>{
          'enabled': enabled,
          'whitelist': whitelist,
          'blockSensitive': blockSensitive,
        },
      ).timeout(_rpcTimeout);
      if (reply == null) {
        return const NotificationMirrorLinkResult(
          ok: false,
          code: 'link_bg_empty',
          message: '切换通知镜像失败：后台通道返回了空结果',
          nextStep: '请重新打开 App 后重试',
        );
      }
      final ok = reply['ok'] == true;
      final state = NotificationMirrorUiState.fromMap(reply);
      if (ok) return NotificationMirrorLinkResult(ok: true, state: state);
      return NotificationMirrorLinkResult(
        ok: false,
        state: state,
        code: reply['code']?.toString() ?? '',
        message: reply['message']?.toString() ?? '切换通知镜像失败：后台通道拒绝了本次请求',
        nextStep: reply['nextStep']?.toString() ?? '请重新打开 App 后重试',
      );
    } on TimeoutException {
      return const NotificationMirrorLinkResult(
        ok: false,
        code: 'link_bg_timeout',
        message: '切换通知镜像失败：后台通道 3s 内没有应答',
        nextStep: '请确认 App 正在前台运行后重试',
      );
    } catch (_) {
      return const NotificationMirrorLinkResult(
        ok: false,
        code: 'link_bg_unavailable',
        message: '切换通知镜像失败：后台通道未就绪（当前构建未注册 link_bg 或后台引擎未启动）',
        nextStep: '请重新打开 App 或更新版本后重试',
      );
    }
  }
}
