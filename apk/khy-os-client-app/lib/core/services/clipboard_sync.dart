// F-05 clipboard sync: background Dart engine + UI settings client.
//
// Default-off bidirectional text/URL clipboard sync over the outbound device
// link. Native `ClipboardWatcher` observes the Android clipboard while the app
// is in the foreground and emits `clipboardLocalChange` on `link_events`; this
// engine validates and rate-limits outbound updates, applies inbound PC
// updates (or parks them as a notification-tapped pending item), and suppresses
// echo loops through normalized-text digests. Clipboard text is never logged
// or persisted.
import 'dart:async';
import 'dart:collection';

import 'package:flutter/services.dart';

import 'package:khy_os_client/core/services/bridge_link.dart';
import 'package:khy_os_client/core/services/device_link_protocol.dart';
import 'package:khy_os_client/core/services/link_events.dart';

abstract final class ClipboardSyncFrames {
  static const String update = DeviceLinkFrames.clipboardUpdate;
  static const String ack = DeviceLinkFrames.clipboardAck;

  /// Optional PC-side enabled/config signal; tolerated as a prefix extension.
  static const String config = 'clipboard:config';

  static const String sourcePhone = 'phone';
  static const String sourcePc = 'pc';

  static const String statusApplied = 'applied';
  static const String statusPending = 'pending';
  static const String statusDuplicate = 'duplicate';
  static const String statusRejected = 'rejected';
  static const String statusDisabled = 'disabled';

  static const String codePcDisabled = 'pc_disabled';
  static const String codeEnabled = 'enabled';
  static const String codeDisabled = 'clipboard_disabled';
  static const String codeSent = 'sent';
  static const String codePending = 'pending';
  static const String codeDuplicate = 'duplicate';
  static const String codeTextTooLong = 'text_too_long';
  static const String codeDigestMismatch = 'digest_mismatch';
  static const String codeBadOrigin = 'bad_origin';
  static const String codeEmpty = 'empty';
  static const String codeRateLimited = 'rate_limited';
  static const String codeOffline = 'offline';
  static const String codeNonText = 'non_text';
  static const String codeWriteFailed = 'clipboard_write_failed';
  static const String codeApplied = 'applied';
}

class ClipboardSyncNotice {
  const ClipboardSyncNotice({
    required this.code,
    required this.message,
    this.nextStep = '',
  });

  final String code;

  /// Problem + cause, one line.
  final String message;

  /// Concrete next action for the user.
  final String nextStep;

  String get text =>
      nextStep.isEmpty ? message : '$message；下一步：$nextStep';
}

class _PendingClipboardUpdate {
  const _PendingClipboardUpdate({
    required this.text,
    required this.digest,
    required this.msgId,
    required this.receivedAt,
  });

  final String text;
  final String digest;
  final String msgId;
  final int receivedAt;
}

/// State-machine half of clipboard sync. Every side effect (wire send,
/// clipboard write, notification, clock) is injected so the unit test drives
/// it without a socket or Android runtime.
class ClipboardSyncEngine {
  ClipboardSyncEngine({
    required void Function(Map<String, dynamic> frame) sendFrame,
    required Future<bool> Function(String text) writeClipboard,
    required Future<bool> Function() showPendingNotification,
    required Future<void> Function() cancelPendingNotification,
    bool Function()? isForeground,
    bool Function()? isOnline,
    void Function(Map<String, dynamic> state)? onStateChanged,
    DateTime Function()? clock,
    this.maxChars = DeviceLinkLimits.clipboardMaxChars,
    this.minIntervalMs = DeviceLinkLimits.clipboardMinIntervalMs,
    this.maxPerMin = DeviceLinkLimits.clipboardMaxPerMin,
    this.echoCapacity = 16,
  })  : _sendFrame = sendFrame,
        _writeClipboard = writeClipboard,
        _showPendingNotification = showPendingNotification,
        _cancelPendingNotification = cancelPendingNotification,
        _isForeground = isForeground ?? (() => false),
        _isOnline = isOnline ?? (() => true),
        _onStateChanged = onStateChanged,
        _clock = clock ?? DateTime.now {
    _lastLinkOnline = _isOnline();
  }

  final void Function(Map<String, dynamic> frame) _sendFrame;
  final Future<bool> Function(String text) _writeClipboard;
  final Future<bool> Function() _showPendingNotification;
  final Future<void> Function() _cancelPendingNotification;
  final bool Function() _isForeground;
  final bool Function() _isOnline;
  final void Function(Map<String, dynamic> state)? _onStateChanged;
  final DateTime Function() _clock;

  int _nowMs() => _clock().millisecondsSinceEpoch;

  final int maxChars;
  final int minIntervalMs;
  final int maxPerMin;
  final int echoCapacity;

  bool _enabled = false;
  bool _pcDisabled = false;
  ClipboardSyncNotice? _notice;
  _PendingClipboardUpdate? _pending;
  final LinkedHashMap<String, int> _echo = LinkedHashMap<String, int>();
  final List<int> _sendTimes = <int>[];
  int? _lastSentAtMs;
  String? _lastSentDigest;
  String? _lastAppliedDigest;
  String _lastUpdateMsgId = '';
  String _lastAckStatus = '';
  bool _lastLinkOnline = true;
  int _msgSeq = 0;
  bool _disposed = false;

  bool get enabled => _enabled;
  bool get pcDisabled => _pcDisabled;
  bool get pending => _pending != null;
  ClipboardSyncNotice? get notice => _notice;
  String get lastAckStatus => _lastAckStatus;
  String get lastSentDigest => _lastSentDigest ?? '';

  Map<String, dynamic> snapshotState() {
    final notice = _notice;
    return <String, dynamic>{
      'enabled': _enabled,
      'pending': _pending != null,
      'pcDisabled': _pcDisabled,
      'foreground': _isForeground(),
      'lastStatus': notice?.message ?? '',
      'lastCode': notice?.code ?? '',
      'lastMessage': notice?.text ?? '',
      'updatedAt': _nowMs(),
    };
  }

  void setEnabled(bool value, {bool initial = false}) {
    if (_disposed) return;
    if (_enabled == value) return;
    _enabled = value;
    if (value) {
      _pcDisabled = false;
      _pending = null;
      _echo.clear();
      _sendTimes.clear();
      _lastSentAtMs = null;
      _lastSentDigest = null;
      _lastAppliedDigest = null;
      _lastUpdateMsgId = '';
      _lastAckStatus = '';
      _notice = initial
          ? null
          : ClipboardSyncNotice(
              code: ClipboardSyncFrames.codeEnabled,
              message:
                  '剪贴板同步已开启：仅同步文本与 URL（上限 $maxChars 字符）',
              nextStep: '电脑端也需开启剪贴板同步（默认关闭），否则会提示 pc_disabled',
            );
    } else {
      final hadPending = _pending != null;
      _pending = null;
      _pcDisabled = false;
      _lastUpdateMsgId = '';
      _notice = const ClipboardSyncNotice(
        code: ClipboardSyncFrames.codeDisabled,
        message: '剪贴板同步已关闭：不发送也不接收剪贴板内容',
      );
      if (hadPending) unawaited(_safeCancelNotification());
    }
    if (!initial) _notifyState();
  }

  void handleLinkState({required bool online}) {
    if (_disposed) return;
    if (online == _lastLinkOnline) return;
    final wasOnline = _lastLinkOnline;
    _lastLinkOnline = online;
    if (online && !wasOnline && _pcDisabled) {
      // A reconnect may reach a PC whose env switch changed; probe once again.
      _pcDisabled = false;
      _notifyState();
    }
  }

  Future<void> handleLocalChange(Map<String, dynamic> event) async {
    if (_disposed || !_enabled) return;
    final accepted = event['accepted'] != false;
    final reason = _stringOf(event['reason']).trim().toLowerCase();
    if (!accepted) {
      final code = reason.isEmpty ? 'local_rejected' : reason;
      _setNotice(
        code: code,
        message: _localRejectMessage(code, reason),
      );
      return;
    }
    final source = _stringOf(event['source'] ?? 'phone').trim().toLowerCase();
    final origin = _stringOf(event['origin'] ?? 'local').trim().toLowerCase();
    const allowedOrigins = <String>{'local', 'phone', 'resume', 'poll', 'listener'};
    if (source != ClipboardSyncFrames.sourcePhone ||
        !allowedOrigins.contains(origin)) {
      _setNotice(
        code: ClipboardSyncFrames.codeBadOrigin,
        message:
            '未同步手机剪贴板：来源标识无效（bad_origin：期望 phone/local，实际 $source/$origin）；请检查系统剪贴板监听事件后重试',
      );
      return;
    }
    final rawText = _stringOf(event['text']);
    final normalized = DeviceLinkProtocol.normalizeClipboardText(rawText);
    if (normalized.isEmpty) {
      _setNotice(
        code: ClipboardSyncFrames.codeEmpty,
        message: '未同步手机剪贴板：复制内容为空（empty）；请复制文本或 URL 后重试',
      );
      return;
    }
    if (normalized.length > maxChars) {
      _setNotice(
        code: ClipboardSyncFrames.codeTextTooLong,
        message:
            '未同步手机剪贴板：内容 ${normalized.length} 字符超过上限 $maxChars（text_too_long）；请缩短文本后重试',
      );
      return;
    }
    final digest = DeviceLinkProtocol.sha256Hex(normalized);
    final eventDigest =
        _stringOf(event['digest']).trim().toLowerCase();
    if (eventDigest.isNotEmpty && eventDigest != digest) {
      _setNotice(
        code: ClipboardSyncFrames.codeDigestMismatch,
        message:
            '未同步手机剪贴板：内容摘要不一致（digest_mismatch：事件摘要与归一化文本不匹配）；请重新复制文本后重试',
      );
      return;
    }
    if (_echoContains(digest)) {
      _touchEcho(digest);
      return;
    }
    if (_pcDisabled) {
      _setNotice(
        code: ClipboardSyncFrames.codePcDisabled,
        message: _pcDisabledMessage(),
        nextStep: '在电脑端开启剪贴板同步后重新复制手机文本',
      );
      return;
    }
    if (!_isOnline()) {
      _setNotice(
        code: ClipboardSyncFrames.codeOffline,
        message: '未发送手机剪贴板到电脑：出向链路当前未连接（offline）；请等待链路恢复后重新复制或回到前台重试',
      );
      return;
    }
    final now = _nowMs();
    final limited = _rateLimitReason(now);
    if (limited != null) {
      _setNotice(
        code: ClipboardSyncFrames.codeRateLimited,
        message: '未发送手机剪贴板到电脑：$limited（rate_limited）；请稍后重试',
      );
      return;
    }
    final msgId = _newMsgId('clip');
    final frame = <String, dynamic>{
      'type': ClipboardSyncFrames.update,
      'protocol': DeviceLinkProtocol.protocolVersion,
      'msg_id': msgId,
      'source': ClipboardSyncFrames.sourcePhone,
      'origin': ClipboardSyncFrames.sourcePhone,
      'direction': DeviceLinkDirections.phoneToPc,
      'text': normalized,
      'digest': digest,
      'chars': normalized.length,
      'ts': now,
      'timestamp': now,
    };
    _sendFrame(frame);
    _lastSentAtMs = now;
    _sendTimes.add(now);
    _lastSentDigest = digest;
    _lastUpdateMsgId = msgId;
    _rememberEcho(digest);
    _setNotice(
      code: ClipboardSyncFrames.codeSent,
      message: '已同步手机剪贴板到电脑（${normalized.length} 字符）',
    );
  }

  Future<void> handleInboundFrame(Map<String, dynamic> frame) async {
    if (_disposed || !_enabled) return;
    final type = _stringOf(frame['type']);
    if (type == ClipboardSyncFrames.update) {
      await _handleRemoteUpdate(frame);
      return;
    }
    if (type == ClipboardSyncFrames.ack) {
      _handleAck(frame);
      return;
    }
    if (type == ClipboardSyncFrames.config) {
      _handleConfig(frame);
      return;
    }
    if (type == DeviceLinkFrames.error || type == 'clipboard:error') {
      _handleErrorFrame(frame);
    }
  }

  Future<bool> applyPending({String trigger = 'notification'}) async {
    if (_disposed || !_enabled) return false;
    final item = _pending;
    if (item == null) return false;
    // Remove before awaiting write so a concurrent tap/poll cannot apply twice.
    _pending = null;
    final digest = item.digest.isEmpty
        ? DeviceLinkProtocol.sha256Hex(item.text)
        : item.digest;
    _rememberEcho(digest);
    bool ok;
    try {
      ok = await _writeClipboard(item.text);
    } catch (_) {
      ok = false;
    }
    if (!ok) {
      _forgetEcho(digest);
      _pending = item;
      const message =
          '应用电脑剪贴板到手机失败：写入系统剪贴板被拒绝（clipboard_write_failed）；请解锁手机并允许剪贴板访问后重试';
      _sendAckFor(
        msgId: item.msgId,
        digest: digest,
        status: ClipboardSyncFrames.statusRejected,
        applied: false,
        code: ClipboardSyncFrames.codeWriteFailed,
        message: message,
      );
      _setNotice(code: ClipboardSyncFrames.codeWriteFailed, message: message);
      return false;
    }
    _lastAppliedDigest = digest;
    await _safeCancelNotification();
    _sendAckFor(
      msgId: item.msgId,
      digest: digest,
      status: ClipboardSyncFrames.statusApplied,
      applied: true,
    );
    final nextStep =
        trigger == 'notification' ? '现在可在任意应用中粘贴' : '';
    _setNotice(
      code: ClipboardSyncFrames.codeApplied,
      message: '已应用电脑剪贴板到手机（${item.text.length} 字符）',
      nextStep: nextStep,
    );
    return true;
  }

  Future<void> _handleRemoteUpdate(Map<String, dynamic> frame) async {
    final direction = _stringOf(frame['direction']).trim();
    final source = _stringOf(
      frame['source'] ?? frame['origin'] ?? frame['from'] ?? frame['sender'],
    ).trim().toLowerCase();
    final isEchoSource = source == 'phone' ||
        source == 'mobile' ||
        source == 'local' ||
        direction == DeviceLinkDirections.phoneToPc;
    if (isEchoSource) {
      final echoedDigest = _digestOf(frame);
      if (echoedDigest.isNotEmpty) _rememberEcho(echoedDigest);
      _setNotice(
        code: ClipboardSyncFrames.codeDuplicate,
        message: '已忽略电脑端回传的手机剪贴板内容（防回环）',
      );
      return;
    }
    final isPcSource = source == ClipboardSyncFrames.sourcePc ||
        source == 'desktop' ||
        source == 'computer' ||
        (source.isEmpty &&
            (direction == DeviceLinkDirections.pcToPhone ||
                direction == 'pc_to_phone'));
    if (!isPcSource) {
      const message =
          '拒绝电脑剪贴板更新：来源端无效（bad_origin：期望 pc）；请确认由电脑端发起后重试';
      _sendAckFor(
        msgId: _msgIdOf(frame),
        digest: _digestOf(frame),
        status: ClipboardSyncFrames.statusRejected,
        applied: false,
        code: ClipboardSyncFrames.codeBadOrigin,
        message: message,
      );
      _setNotice(code: ClipboardSyncFrames.codeBadOrigin, message: message);
      return;
    }
    if (direction.isNotEmpty &&
        direction != DeviceLinkDirections.pcToPhone &&
        direction != 'pc_to_phone') {
      const message =
          '拒绝电脑剪贴板更新：方向无效（bad_origin：期望 pc2phone）；请检查两端协议版本';
      _sendAckFor(
        msgId: _msgIdOf(frame),
        digest: _digestOf(frame),
        status: ClipboardSyncFrames.statusRejected,
        applied: false,
        code: ClipboardSyncFrames.codeBadOrigin,
        message: message,
      );
      _setNotice(code: ClipboardSyncFrames.codeBadOrigin, message: message);
      return;
    }
    final normalized =
        DeviceLinkProtocol.normalizeClipboardText(_stringOf(frame['text']));
    if (normalized.isEmpty) {
      const message =
          '拒绝电脑剪贴板更新：内容为空（empty）；请重新复制文本后再试';
      _sendAckFor(
        msgId: _msgIdOf(frame),
        digest: _digestOf(frame),
        status: ClipboardSyncFrames.statusRejected,
        applied: false,
        code: ClipboardSyncFrames.codeEmpty,
        message: message,
      );
      _setNotice(code: ClipboardSyncFrames.codeEmpty, message: message);
      return;
    }
    if (normalized.length > maxChars) {
      final message =
          '拒绝电脑剪贴板更新：内容 ${normalized.length} 字符超过上限 $maxChars（text_too_long）；请缩短文本后重试';
      _sendAckFor(
        msgId: _msgIdOf(frame),
        digest: _digestOf(frame),
        status: ClipboardSyncFrames.statusRejected,
        applied: false,
        code: ClipboardSyncFrames.codeTextTooLong,
        message: message,
      );
      _setNotice(
        code: ClipboardSyncFrames.codeTextTooLong,
        message: message,
      );
      return;
    }
    final digest = DeviceLinkProtocol.sha256Hex(normalized);
    final frameDigest = _digestOf(frame);
    if (frameDigest.isEmpty) {
      const message =
          '拒绝电脑剪贴板更新：缺少内容摘要（digest_mismatch：摘要为空）；请确认电脑端为最新版本后重试';
      _sendAckFor(
        msgId: _msgIdOf(frame),
        digest: digest,
        status: ClipboardSyncFrames.statusRejected,
        applied: false,
        code: ClipboardSyncFrames.codeDigestMismatch,
        message: message,
      );
      _setNotice(
        code: ClipboardSyncFrames.codeDigestMismatch,
        message: message,
      );
      return;
    }
    if (frameDigest != digest) {
      const message =
          '拒绝电脑剪贴板更新：内容摘要不一致（digest_mismatch：摘要与归一化文本不匹配）；请重新复制后再试';
      _sendAckFor(
        msgId: _msgIdOf(frame),
        digest: digest,
        status: ClipboardSyncFrames.statusRejected,
        applied: false,
        code: ClipboardSyncFrames.codeDigestMismatch,
        message: message,
      );
      _setNotice(
        code: ClipboardSyncFrames.codeDigestMismatch,
        message: message,
      );
      return;
    }
    if (_echoContains(digest) ||
        _lastAppliedDigest == digest ||
        _pending?.digest == digest) {
      _sendAckFor(
        msgId: _msgIdOf(frame),
        digest: digest,
        status: ClipboardSyncFrames.statusDuplicate,
        applied: false,
        code: ClipboardSyncFrames.codeDuplicate,
        message: '重复内容已忽略（防回环/去重）',
      );
      _setNotice(
        code: ClipboardSyncFrames.codeDuplicate,
        message: '已忽略电脑端重复的剪贴板更新（防回环/去重）',
      );
      return;
    }
    if (!_isForeground()) {
      final msgId = _msgIdOf(frame);
      _pending = _PendingClipboardUpdate(
        text: normalized,
        digest: digest,
        msgId: msgId,
        receivedAt: _nowMs(),
      );
      bool notified;
      try {
        notified = await _showPendingNotification();
      } catch (_) {
        notified = false;
      }
      _setNotice(
        code: ClipboardSyncFrames.codePending,
        message: notified
            ? '电脑剪贴板已收到并暂存（1 条待应用）：手机当前在后台，点击通知后写入剪贴板并确认'
            : '电脑剪贴板已收到并暂存（1 条待应用）：后台通知发送失败',
        nextStep: notified
            ? '点击通知打开 khy-os 后自动应用'
            : '检查通知权限，或回到 khy-os 前台后重试',
      );
      return;
    }
    _rememberEcho(digest);
    bool ok;
    try {
      ok = await _writeClipboard(normalized);
    } catch (_) {
      ok = false;
    }
    if (!ok) {
      _forgetEcho(digest);
      const message =
          '应用电脑剪贴板到手机失败：写入系统剪贴板被拒绝（clipboard_write_failed）；请解锁手机并允许剪贴板访问后重试';
      _sendAckFor(
        msgId: _msgIdOf(frame),
        digest: digest,
        status: ClipboardSyncFrames.statusRejected,
        applied: false,
        code: ClipboardSyncFrames.codeWriteFailed,
        message: message,
      );
      _setNotice(code: ClipboardSyncFrames.codeWriteFailed, message: message);
      return;
    }
    _lastAppliedDigest = digest;
    if (_pending != null) {
      _pending = null;
      unawaited(_safeCancelNotification());
    }
    _sendAckFor(
      msgId: _msgIdOf(frame),
      digest: digest,
      status: ClipboardSyncFrames.statusApplied,
      applied: true,
    );
    _setNotice(
      code: ClipboardSyncFrames.codeApplied,
      message: '已应用电脑剪贴板到手机（${normalized.length} 字符）',
      nextStep: '现在可在任意应用中粘贴',
    );
  }

  void _handleAck(Map<String, dynamic> frame) {
    final status = _stringOf(
      frame['status'] ?? frame['result'] ?? frame['state'],
    ).trim().toLowerCase();
    final appliedFlag = frame['applied'] is bool
        ? frame['applied'] as bool
        : (status == ClipboardSyncFrames.statusApplied ||
            status == 'ok' ||
            status == 'success');
    final code = _codeOf(frame);
    final message = _messageOf(frame);
    _lastAckStatus = status.isEmpty ? (appliedFlag ? 'applied' : status) : status;
    if (code == ClipboardSyncFrames.codePcDisabled ||
        status == ClipboardSyncFrames.codePcDisabled ||
        status == ClipboardSyncFrames.statusDisabled) {
      _pcDisabled = true;
      _setNotice(
        code: ClipboardSyncFrames.codePcDisabled,
        message: _pcDisabledMessage(message),
        nextStep: '在电脑端开启剪贴板同步后重新复制手机文本',
      );
      return;
    }
    if (appliedFlag) {
      if (status == ClipboardSyncFrames.statusPending) {
        _setNotice(
          code: ClipboardSyncFrames.codePending,
          message: '电脑端已收到手机剪贴板更新，正在等待应用',
        );
        return;
      }
      _setNotice(
        code: ClipboardSyncFrames.codeApplied,
        message: '电脑端已应用手机剪贴板更新（${_shortDigest(_digestOf(frame))}）',
      );
      return;
    }
    if (status == ClipboardSyncFrames.statusPending) {
      _setNotice(
        code: ClipboardSyncFrames.codePending,
        message: '电脑端已收到手机剪贴板更新，正在等待应用',
      );
      return;
    }
    if (status == ClipboardSyncFrames.statusDuplicate) {
      _setNotice(
        code: ClipboardSyncFrames.codeDuplicate,
        message: '电脑端已忽略重复的手机剪贴板更新（防回环/去重）',
      );
      return;
    }
    final effectiveCode = code.isEmpty ? 'rejected' : code;
    _setNotice(
      code: effectiveCode,
      message: _remoteRejectMessage(effectiveCode, message),
    );
  }

  void _handleConfig(Map<String, dynamic> frame) {
    final raw =
        frame['enabled'] ?? frame['pcEnabled'] ?? frame['pc_enabled'];
    if (raw == true) {
      _pcDisabled = false;
      _setNotice(
        code: ClipboardSyncFrames.codeEnabled,
        message: '电脑端剪贴板同步已开启：可以继续同步',
      );
      return;
    }
    if (raw == false) {
      _pcDisabled = true;
      _setNotice(
        code: ClipboardSyncFrames.codePcDisabled,
        message: _pcDisabledMessage(_messageOf(frame)),
        nextStep: '在电脑端开启剪贴板同步后重新复制手机文本',
      );
    }
  }

  void _handleErrorFrame(Map<String, dynamic> frame) {
    final code = _codeOf(frame);
    final message = _messageOf(frame);
    final replyTo = _msgIdOf(frame, key: 'reply_to');
    final clipboardScoped = code == ClipboardSyncFrames.codePcDisabled ||
        code == ClipboardSyncFrames.codeTextTooLong ||
        code == ClipboardSyncFrames.codeRateLimited ||
        code == ClipboardSyncFrames.codeDigestMismatch ||
        code == ClipboardSyncFrames.codeBadOrigin ||
        code == ClipboardSyncFrames.codeEmpty ||
        code == ClipboardSyncFrames.codeDisabled ||
        code.startsWith('clipboard');
    if (!clipboardScoped &&
        (replyTo.isEmpty ||
            _lastUpdateMsgId.isEmpty ||
            replyTo != _lastUpdateMsgId)) {
      return;
    }
    final effectiveCode = code.isEmpty ? DeviceLinkErrorCodes.internal : code;
    if (effectiveCode == ClipboardSyncFrames.codePcDisabled) {
      _pcDisabled = true;
      _setNotice(
        code: ClipboardSyncFrames.codePcDisabled,
        message: _pcDisabledMessage(message),
        nextStep: '在电脑端开启剪贴板同步后重新复制手机文本',
      );
      return;
    }
    _setNotice(
      code: effectiveCode,
      message: _remoteRejectMessage(effectiveCode, message),
    );
  }

  void _sendAckFor({
    required String msgId,
    required String digest,
    required String status,
    required bool applied,
    String code = '',
    String message = '',
  }) {
    final now = _nowMs();
    final frame = <String, dynamic>{
      'type': ClipboardSyncFrames.ack,
      'protocol': DeviceLinkProtocol.protocolVersion,
      'msg_id': _newMsgId('clip-ack'),
      'source': ClipboardSyncFrames.sourcePhone,
      'origin': ClipboardSyncFrames.sourcePhone,
      'direction': DeviceLinkDirections.phoneToPc,
      'status': status,
      'applied': applied,
      'digest': digest,
      'ts': now,
      'timestamp': now,
    };
    if (msgId.isNotEmpty) frame['reply_to'] = msgId;
    if (code.isNotEmpty) frame['code'] = code;
    if (message.isNotEmpty) frame['message'] = message;
    _sendFrame(frame);
  }

  String _newMsgId(String prefix) =>
      '$prefix-${_nowMs()}-${_msgSeq++}';

  String? _rateLimitReason(int now) {
    _sendTimes.removeWhere((t) => now - t >= 60000 || t > now);
    final last = _lastSentAtMs;
    if (last != null && now - last < minIntervalMs) {
      return '距上次发送 ${now - last}ms，低于最小间隔 ${minIntervalMs}ms';
    }
    if (_sendTimes.length >= maxPerMin) {
      return '最近 60s 已发送 ${_sendTimes.length} 次，达到每分钟上限 $maxPerMin 次';
    }
    return null;
  }

  bool _echoContains(String digest) =>
      digest.isNotEmpty && _echo.containsKey(digest);

  void _rememberEcho(String digest) {
    if (digest.isEmpty) return;
    _echo.remove(digest);
    _echo[digest] = _nowMs();
    while (_echo.length > echoCapacity) {
      _echo.remove(_echo.keys.first);
    }
  }

  void _touchEcho(String digest) {
    if (digest.isEmpty) return;
    if (_echo.containsKey(digest)) _rememberEcho(digest);
  }

  void _forgetEcho(String digest) {
    _echo.remove(digest);
  }

  void _setNotice({
    required String code,
    required String message,
    String nextStep = '',
  }) {
    _notice = ClipboardSyncNotice(
      code: code,
      message: message,
      nextStep: nextStep,
    );
    _notifyState();
  }

  void _notifyState() {
    final cb = _onStateChanged;
    if (cb == null) return;
    try {
      cb(snapshotState());
    } catch (_) {
      // A state observer must not break clipboard sync itself.
    }
  }

  Future<void> _safeCancelNotification() async {
    try {
      await _cancelPendingNotification();
    } catch (_) {}
  }

  String _localRejectMessage(String code, String reason) {
    switch (code) {
      case ClipboardSyncFrames.codeNonText:
        return '未同步手机剪贴板：非文本内容被跳过（non_text：仅支持文本/URL）；请复制文本或 URL 后重试';
      case ClipboardSyncFrames.codeEmpty:
        return '未同步手机剪贴板：复制内容为空（empty）；请复制文本或 URL 后重试';
      default:
        return '未同步手机剪贴板：内容被拒绝（$code${reason.isEmpty ? '' : '：$reason'}）；请复制文本或 URL 后重试';
    }
  }

  String _pcDisabledMessage([String detail = '']) {
    final suffix = detail.trim().isEmpty ? '' : '（电脑端消息：${detail.trim()}）';
    return '电脑端剪贴板同步未开启（pc_disabled）：电脑端开关默认关闭，请在电脑端开启后重试$suffix';
  }

  String _remoteRejectMessage(String code, String detail) {
    final extra = detail.trim().isEmpty ? '' : '；电脑端消息：${detail.trim()}';
    switch (code) {
      case ClipboardSyncFrames.codePcDisabled:
        return _pcDisabledMessage(detail);
      case ClipboardSyncFrames.codeRateLimited:
        return '电脑端拒绝剪贴板更新：发送过于频繁（rate_limited）；请稍后重试$extra';
      case ClipboardSyncFrames.codeTextTooLong:
        return '电脑端拒绝剪贴板更新：内容超过 16384 字符上限（text_too_long）；请缩短文本后重试$extra';
      case ClipboardSyncFrames.codeDigestMismatch:
        return '电脑端拒绝剪贴板更新：内容摘要不一致（digest_mismatch）；请重新复制后重试$extra';
      default:
        return '电脑端拒绝剪贴板更新：$code；请稍后重试或检查两端版本$extra';
    }
  }

  String _shortDigest(String digest) {
    if (digest.length <= 8) return digest;
    return '${digest.substring(0, 8)}…';
  }

  String _digestOf(Map<String, dynamic> frame) => _stringOf(
        frame['digest'] ?? frame['sha256'] ?? frame['hash'],
      ).trim().toLowerCase();

  String _msgIdOf(Map<String, dynamic> frame, {String key = 'msg_id'}) =>
      _stringOf(frame[key] ?? frame['msgId'] ?? frame['id']).trim();

  String _codeOf(Map<String, dynamic> frame) =>
      _stringOf(frame['code'] ?? frame['error']).trim();

  String _messageOf(Map<String, dynamic> frame) => _stringOf(
        frame['message'] ?? frame['reason'] ?? frame['detail'] ?? '',
      ).trim();

  String _stringOf(Object? value) => value == null ? '' : value.toString();

  void dispose() {
    _disposed = true;
    _pending = null;
    _sendTimes.clear();
    _echo.clear();
  }
}

/// Runtime glue for the background isolate: wires [ClipboardSyncEngine] to
/// BridgeLink frames, native `link_events`, and the background device channel.
class ClipboardSyncRuntime {
  ClipboardSyncRuntime._();

  static final ClipboardSyncRuntime instance = ClipboardSyncRuntime._();

  static const MethodChannel _deviceChannel =
      MethodChannel('com.khyos.khy_os_client/device');

  ClipboardSyncEngine? _engine;
  StreamSubscription<Map<String, dynamic>>? _linkEventsSub;
  StreamSubscription<Map<String, dynamic>>? _framesSub;
  Timer? _linkTimer;
  bool _started = false;
  bool _foreground = false;
  bool _lastOnline = false;

  ClipboardSyncEngine? get engine => _engine;

  Future<void> ensureStarted() async {
    if (_started) return;
    _started = true;
    try {
      final engine = ClipboardSyncEngine(
        sendFrame: (frame) => BridgeLink.instance.sendMessageCenterFrame(frame),
        writeClipboard: _applyRemoteText,
        showPendingNotification: _showPendingNotification,
        cancelPendingNotification: _cancelPendingNotification,
        isForeground: () => _foreground,
        isOnline: () =>
            BridgeLink.instance.connected &&
            BridgeLink.status.authState == 'ok',
        onStateChanged: _reportState,
        clock: () => DateTime.now(),
      );
      _engine = engine;
      _linkEventsSub = LinkEvents.stream.listen(_onLinkEvent);
      _framesSub = BridgeLink.instance.clipboardEvents.listen((frame) {
        final typed = Map<String, dynamic>.from(frame);
        unawaited(engine.handleInboundFrame(typed));
      });
      Map<Object?, Object?>? nativeState;
      try {
        nativeState = await _deviceChannel
            .invokeMethod<Map<Object?, Object?>>('clipboardGetState')
            .timeout(const Duration(seconds: 3));
      } catch (_) {
        nativeState = null;
      }
      _foreground = nativeState?['foreground'] == true;
      final enabled = nativeState?['enabled'] == true;
      if (enabled) engine.setEnabled(true, initial: true);
      _lastOnline = BridgeLink.instance.connected &&
          BridgeLink.status.authState == 'ok';
      var pendingApply = false;
      try {
        final pendingReply = await _deviceChannel
            .invokeMethod<Map<Object?, Object?>>('clipboardPendingApply')
            .timeout(const Duration(seconds: 2));
        pendingApply = pendingReply?['pendingApply'] == true;
      } catch (_) {
        pendingApply = false;
      }
      if (pendingApply) {
        unawaited(engine.applyPending(trigger: 'notification'));
      }
      // BridgeLink exposes status through a mutable holder; poll 1s for
      // reconnect transitions that should clear a cached pc_disabled.
      _linkTimer = Timer.periodic(const Duration(seconds: 1), (_) => _checkLink());
    } catch (_) {
      // Fail-soft when platform channels are unavailable (unit tests).
    }
  }

  /// Test hook: stop timers/subscriptions and detach the engine.
  Future<void> disposeForTest() async {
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
  }

  void _checkLink() {
    final online = BridgeLink.instance.connected &&
        BridgeLink.status.authState == 'ok';
    if (online == _lastOnline) return;
    _lastOnline = online;
    _engine?.handleLinkState(online: online);
  }

  void _onLinkEvent(Map<String, dynamic> event) {
    final engine = _engine;
    if (engine == null) return;
    final type = event['type']?.toString() ?? '';
    switch (type) {
      case 'clipboardLocalChange':
        unawaited(engine.handleLocalChange(Map<String, dynamic>.from(event)));
        return;
      case 'clipboardState':
        _foreground = event['foreground'] == true;
        final enabledValue = event['enabled'];
        if (enabledValue is bool && engine.enabled != enabledValue) {
          engine.setEnabled(enabledValue);
        }
        return;
      case 'clipboardApplyPending':
        unawaited(engine.applyPending(trigger: 'notification'));
        return;
    }
  }

  Future<bool> _applyRemoteText(String text) async {
    try {
      final reply = await _deviceChannel
          .invokeMethod<Map<Object?, Object?>>('clipboardApplyPending', {
        'text': text,
      }).timeout(const Duration(seconds: 3));
      return reply != null && reply['ok'] == true;
    } catch (_) {
      return false;
    }
  }

  Future<bool> _showPendingNotification() async {
    try {
      final reply = await _deviceChannel
          .invokeMethod<Map<Object?, Object?>>('clipboardNotifyPending')
          .timeout(const Duration(seconds: 2));
      return reply != null && reply['ok'] == true;
    } catch (_) {
      return false;
    }
  }

  Future<void> _cancelPendingNotification() async {
    try {
      await _deviceChannel
          .invokeMethod('clipboardCancelPending')
          .timeout(const Duration(seconds: 2));
    } catch (_) {}
  }

  Future<void> _reportState(Map<String, dynamic> state) async {
    try {
      await _deviceChannel.invokeMethod('clipboardReportState', {
        'pending': state['pending'] == true,
        'pcDisabled': state['pcDisabled'] == true,
        'lastStatus': state['lastStatus'] ?? '',
        'lastCode': state['lastCode'] ?? '',
        'lastMessage': state['lastMessage'] ?? '',
      }).timeout(const Duration(seconds: 2));
    } catch (_) {}
  }

  bool handlesLinkBgMethod(String method) =>
      method == 'clipboardSetEnabled' ||
      method == 'clipboardGetState' ||
      method == 'clipboardApplyPending';

  Future<dynamic> handleLinkBgCall(MethodCall call) async {
    final engine = _engine;
    switch (call.method) {
      case 'clipboardSetEnabled':
        final args = call.arguments;
        final enabled = args is Map && args['enabled'] == true;
        if (engine == null) {
          return <String, dynamic>{
            'ok': false,
            'code': 'background_not_ready',
            'message': '切换剪贴板同步失败：后台引擎未就绪（clipboard_sync_unavailable）；请重新打开 App 后重试',
          };
        }
        engine.setEnabled(enabled);
        return <String, dynamic>{
          'ok': true,
          ...engine.snapshotState(),
        };
      case 'clipboardGetState':
        if (engine == null) {
          return <String, dynamic>{
            'ok': true,
            'enabled': false,
            'pending': false,
            'pcDisabled': false,
            'foreground': _foreground,
            'lastStatus': '',
            'lastCode': '',
            'lastMessage': '',
            'updatedAt': 0,
          };
        }
        return <String, dynamic>{'ok': true, ...engine.snapshotState()};
      case 'clipboardApplyPending':
        final applied = engine == null
            ? false
            : await engine.applyPending(trigger: 'link_bg');
        return <String, dynamic>{'ok': true, 'applied': applied};
    }
    return <String, dynamic>{'ok': false, 'code': 'unknown_method'};
  }
}

class ClipboardSyncUiState {
  const ClipboardSyncUiState({
    this.enabled = false,
    this.foreground = false,
    this.pending = false,
    this.pcDisabled = false,
    this.lastStatus = '',
    this.lastCode = '',
    this.lastMessage = '',
    this.updatedAt = 0,
  });

  final bool enabled;
  final bool foreground;
  final bool pending;
  final bool pcDisabled;
  final String lastStatus;
  final String lastCode;
  final String lastMessage;
  final int updatedAt;

  factory ClipboardSyncUiState.fromMap(Map<Object?, Object?>? map) {
    if (map == null) return const ClipboardSyncUiState();
    bool boolOf(Object? value) => value == true;
    int intOf(Object? value) => value is num ? value.toInt() : 0;
    return ClipboardSyncUiState(
      enabled: boolOf(map['enabled']),
      foreground: boolOf(map['foreground']),
      pending: boolOf(map['pending']),
      pcDisabled: boolOf(map['pcDisabled']),
      lastStatus: map['lastStatus']?.toString() ?? '',
      lastCode: map['lastCode']?.toString() ?? '',
      lastMessage: map['lastMessage']?.toString() ?? '',
      updatedAt: intOf(map['updatedAt']),
    );
  }

  String get noticeText {
    if (lastMessage.isNotEmpty) {
      if (lastCode.isNotEmpty &&
          !lastMessage.contains(lastCode) &&
          lastCode != 'enabled' &&
          lastCode != 'disabled') {
        return '[$lastCode] $lastMessage';
      }
      return lastMessage;
    }
    if (lastStatus.isNotEmpty) return lastStatus;
    if (pcDisabled) {
      return '电脑端剪贴板同步未开启（pc_disabled）：请在电脑端开启后重试';
    }
    return '';
  }
}

class ClipboardSyncLinkResult {
  const ClipboardSyncLinkResult({
    required this.ok,
    this.state = const ClipboardSyncUiState(),
    this.code = '',
    this.message = '',
    this.nextStep = '',
  });

  final bool ok;
  final ClipboardSyncUiState state;
  final String code;
  final String message;
  final String nextStep;

  String get failureText {
    if (message.isEmpty) return code.isEmpty ? '切换剪贴板同步失败' : code;
    if (nextStep.isEmpty) return message;
    return '$message；下一步：$nextStep';
  }
}

/// UI engine → native `link_bg` client for the clipboard sync switch/state.
class ClipboardSyncLinkClient {
  ClipboardSyncLinkClient({MethodChannel? channel})
      : _channel = channel ??
            const MethodChannel('com.khyos.khy_os_client/link_bg');

  static final ClipboardSyncLinkClient instance = ClipboardSyncLinkClient();

  final MethodChannel _channel;

  Future<ClipboardSyncUiState> getState() async {
    try {
      final reply = await _channel
          .invokeMethod<Map<Object?, Object?>>('clipboardGetState');
      return ClipboardSyncUiState.fromMap(reply);
    } catch (_) {
      return const ClipboardSyncUiState();
    }
  }

  Future<ClipboardSyncLinkResult> setEnabled(bool enabled) async {
    try {
      final reply = await _channel
          .invokeMethod<Map<Object?, Object?>>('clipboardSetEnabled', {
        'enabled': enabled,
      });
      if (reply == null) {
        return const ClipboardSyncLinkResult(
          ok: false,
          code: 'link_bg_empty',
          message: '切换剪贴板同步失败：后台通道返回了空结果',
          nextStep: '请重新打开 App 后重试',
        );
      }
      final ok = reply['ok'] == true;
      final state = ClipboardSyncUiState.fromMap(reply);
      if (ok) return ClipboardSyncLinkResult(ok: true, state: state);
      return ClipboardSyncLinkResult(
        ok: false,
        state: state,
        code: reply['code']?.toString() ?? '',
        message: reply['message']?.toString() ??
            '切换剪贴板同步失败：后台通道拒绝了本次请求',
        nextStep: reply['nextStep']?.toString() ?? '请重新打开 App 后重试',
      );
    } catch (_) {
      return const ClipboardSyncLinkResult(
        ok: false,
        code: 'link_bg_unavailable',
        message:
            '切换剪贴板同步失败：后台通道未就绪（当前构建未注册 link_bg 或后台引擎未启动）',
        nextStep: '请重新打开 App 或更新版本后重试',
      );
    }
  }
}
