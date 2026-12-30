// F-08 phone-side reverse control engine.
//
// PC sends `remote:control:start` (operator only), `remote:input` and
// `remote:control:stop` over the authenticated device link. This isolate
// validates coordinates/kinds/rate limits, invokes native accessibility
// gestures through the background device channel, and acknowledges every
// input back to PC. The user-visible "computer is controlling" indicator and
// one-tap stop live in RemoteControlNative; a stop from the phone arrives as a
// native event on kRemoteControlEventChannel and ends the session here too.
import 'dart:async';

import 'package:flutter/services.dart';

import 'package:khy_os_client/core/services/bridge_link.dart';
import 'package:khy_os_client/core/services/device_link_protocol.dart';

const String kRemoteControlEventChannel = 'com.khyos.khy_os_client/remote_control';

typedef RemoteNativeInvoke = Future<Map<String, dynamic>> Function(
  String method,
  Map<String, dynamic> args,
);

abstract final class RemoteControlKinds {
  static const Set<String> all = {
    'tap',
    'click',
    'longpress',
    'swipe',
    'scroll',
    'move',
    'key',
    'text',
    'back',
    'home',
    'recents',
  };
  static const Set<String> keys = {
    'back',
    'home',
    'recents',
    'enter',
    'delete',
    'tab',
    'escape',
    'up',
    'down',
    'left',
    'right',
    'volume_up',
    'volume_down',
    'power',
  };
}

class RemoteControlPolicy {
  static bool isUnit(Object? v) {
    final n = v is num ? v.toDouble() : double.tryParse('${v ?? ''}');
    return n != null && n >= 0 && n <= 1;
  }

  /// Validate/normalize one input frame; mirror of PC validateRemoteInput.
  static Map<String, dynamic>? validateInput(Map<String, dynamic> raw) {
    final kind = (raw['kind'] ?? '').toString().trim().toLowerCase();
    if (!RemoteControlKinds.all.contains(kind)) return null;
    final out = <String, dynamic>{'kind': kind};
    if (kind == 'tap' || kind == 'click' || kind == 'longpress' || kind == 'move') {
      if (!isUnit(raw['x']) || !isUnit(raw['y'])) return null;
      out['x'] = (raw['x'] as num).toDouble();
      out['y'] = (raw['y'] as num).toDouble();
      if (kind == 'longpress') {
        final d = raw['duration_ms'] is num ? (raw['duration_ms'] as num).toInt() : 600;
        out['duration_ms'] = d.clamp(100, 5000);
      }
      return out;
    }
    if (kind == 'swipe') {
      for (final k in ['x', 'y', 'x2', 'y2']) {
        if (!isUnit(raw[k])) return null;
        out[k] = (raw[k] as num).toDouble();
      }
      final d = raw['duration_ms'] is num ? (raw['duration_ms'] as num).toInt() : 300;
      out['duration_ms'] = d.clamp(50, 5000);
      return out;
    }
    if (kind == 'scroll') {
      if (!isUnit(raw['x']) || !isUnit(raw['y'])) return null;
      out['x'] = (raw['x'] as num).toDouble();
      out['y'] = (raw['y'] as num).toDouble();
      final dy = raw['delta_y'] is num ? (raw['delta_y'] as num).toDouble() : 0.0;
      final dx = raw['delta_x'] is num ? (raw['delta_x'] as num).toDouble() : 0.0;
      out['delta_y'] = dy.clamp(-10, 10).toDouble();
      out['delta_x'] = dx.clamp(-10, 10).toDouble();
      if ((out['delta_y'] as double) == 0 && (out['delta_x'] as double) == 0) out['delta_y'] = 1.0;
      return out;
    }
    if (kind == 'key') {
      final key = (raw['key'] ?? '').toString().trim().toLowerCase();
      if (!RemoteControlKinds.keys.contains(key)) return null;
      out['key'] = key;
      return out;
    }
    if (kind == 'text') {
      final text = (raw['text'] ?? '').toString();
      if (text.trim().isEmpty) return null;
      if (text.length > DeviceLinkLimits.remoteInputMaxText) return null;
      if (text.contains('\u0000')) return null;
      out['text'] = text;
      return out;
    }
    return out; // back/home/recents
  }

  static bool allowRate(List<int> recentAt, int nowMs, int maxPerSec) {
    final fresh = recentAt.where((t) => nowMs - t < 1000).toList();
    return fresh.length < maxPerSec;
  }
}

class RemoteControlAuditEntry {
  RemoteControlAuditEntry({
    required this.timestamp,
    required this.sessionId,
    required this.kind,
    required this.seq,
    required this.ok,
    this.code,
    this.textLength,
  });

  final int timestamp;
  final String sessionId;
  final String kind;
  final int seq;
  final bool ok;
  final String? code;
  final int? textLength;

  Map<String, dynamic> toJson() => <String, dynamic>{
        'timestamp': timestamp,
        'session_id': sessionId,
        'kind': kind,
        'seq': seq,
        'ok': ok,
        if (code != null) 'code': code,
        if (textLength != null) 'text_length': textLength,
      };
}

class RemoteControlEngine {
  RemoteControlEngine({
    required bool Function(Map<String, dynamic> frame) sendJson,
    required RemoteNativeInvoke nativeInvoke,
    int Function()? clock,
    bool phoneEnabled = true,
    int maxPerSec = DeviceLinkLimits.remoteInputMaxPerSec,
    int auditMax = DeviceLinkLimits.remoteInputAuditMax,
  })  : _sendJson = sendJson,
        _nativeInvoke = nativeInvoke,
        _clock = clock ?? (() => DateTime.now().millisecondsSinceEpoch),
        _phoneEnabled = phoneEnabled,
        _maxPerSec = maxPerSec,
        _auditMax = auditMax;

  final bool Function(Map<String, dynamic> frame) _sendJson;
  final RemoteNativeInvoke _nativeInvoke;
  final int Function() _clock;
  final int _maxPerSec;
  final int _auditMax;

  bool _phoneEnabled;
  Map<String, dynamic>? _session; // {sessionId, role, openedAt, seq, recentAt, inputCount}
  int _seq = 0;
  final List<RemoteControlAuditEntry> _audit = [];

  bool get active => _session != null;
  String? get activeSessionId => _session?['sessionId']?.toString();
  List<Map<String, dynamic>> get audit => _audit.map((e) => e.toJson()).toList();

  void setPhoneEnabled(bool enabled) {
    _phoneEnabled = enabled;
  }

  void _sendState(String sessionId, String state, {String role = 'operator', String? code, String? message}) {
    _sendJson(<String, dynamic>{
      'type': DeviceLinkFrames.remoteControlState,
      'protocol': kDeviceLinkProtocolVersion,
      'session_id': sessionId,
      'state': state,
      'role': role,
      if (code != null) 'code': code,
      if (message != null) 'message': message,
      'timestamp': _clock(),
      'msg_id': 'phone-control-state-${_clock()}-${++_seq}',
    });
  }

  void _sendAck(String sessionId, int seq, {required bool ok, String? code, String? message}) {
    _sendJson(<String, dynamic>{
      'type': DeviceLinkFrames.remoteInputAck,
      'protocol': kDeviceLinkProtocolVersion,
      'session_id': sessionId,
      'seq': seq,
      'ok': ok,
      if (code != null) 'code': code,
      if (message != null) 'message': message,
      'msg_id': 'phone-input-ack-${_clock()}-${++_seq}',
    });
  }

  void _recordAudit(String sessionId, String kind, int seq, {required bool ok, String? code, int? textLength}) {
    _audit.add(RemoteControlAuditEntry(
      timestamp: _clock(),
      sessionId: sessionId,
      kind: kind,
      seq: seq,
      ok: ok,
      code: code,
      textLength: textLength,
    ));
    while (_audit.length > _auditMax) {
      _audit.removeAt(0);
    }
  }

  Future<void> handleFrame(Map<String, dynamic> frame) async {
    final type = (frame['type'] ?? '').toString();
    if (type == DeviceLinkFrames.remoteControlStart) {
      await _handleStart(frame);
    } else if (type == DeviceLinkFrames.remoteControlStop) {
      await _handleStop(frame);
    } else if (type == DeviceLinkFrames.remoteInput) {
      await _handleInput(frame);
    }
  }

  Future<void> _handleStart(Map<String, dynamic> frame) async {
    final sessionId = (frame['session_id'] ?? frame['sessionId'] ?? '').toString().trim();
    final role = (frame['role'] ?? 'viewer').toString().trim().toLowerCase();
    if (sessionId.isEmpty) return;
    if (role != 'operator') {
      _sendState(sessionId, 'error', role: role, code: DeviceLinkErrorCodes.controlForbidden,
          message: '仅 operator 可以控制手机：请切换操作者权限后重试');
      return;
    }
    if (!_phoneEnabled) {
      _sendState(sessionId, 'error', code: DeviceLinkErrorCodes.controlDisabled,
          message: '手机端已关闭「允许电脑控制」：请在手机 App 权限中心重新开启后重试');
      return;
    }
    if (_session != null && _session!['sessionId'] != sessionId) {
      await _handleStop(<String, dynamic>{'session_id': _session!['sessionId'], 'reason': 'replaced'});
    }
    try {
      final res = await _nativeInvoke('remoteControlStart', <String, dynamic>{
        'session_id': sessionId,
        'role': 'operator',
      });
      if (res['ok'] != true) {
        final code = (res['code'] ?? DeviceLinkErrorCodes.controlForbidden).toString();
        final message = (res['message'] ?? '手机端无障碍服务未就绪：请在权限中心开启无障碍后重试').toString();
        _sendState(sessionId, 'error', code: code, message: message);
        return;
      }
    } catch (err) {
      _sendState(sessionId, 'error', code: DeviceLinkErrorCodes.controlForbidden,
          message: '手机端控制通道不可用：请重启 App 后重试（$err）');
      return;
    }
    _session = <String, dynamic>{
      'sessionId': sessionId,
      'role': 'operator',
      'openedAt': _clock(),
      'seq': 0,
      'recentAt': <int>[],
      'inputCount': 0,
    };
    _sendState(sessionId, 'active');
  }

  Future<void> _handleStop(Map<String, dynamic> frame) async {
    final sessionId = (frame['session_id'] ?? frame['sessionId'] ?? '').toString().trim();
    final reason = (frame['reason'] ?? 'stopped').toString();
    final current = _session;
    if (current == null) {
      if (sessionId.isNotEmpty) _sendState(sessionId, 'stopped', message: reason);
      return;
    }
    if (sessionId.isNotEmpty && current['sessionId'] != sessionId) return;
    _session = null;
    try {
      await _nativeInvoke('remoteControlStop', <String, dynamic>{
        'session_id': current['sessionId'],
        'reason': reason,
      });
    } catch (_) {
      // Native indicator cleanup is best effort; state reply still tells PC.
    }
    _sendState(current['sessionId'] as String, 'stopped', message: reason);
  }

  Future<void> _handleInput(Map<String, dynamic> frame) async {
    final sessionId = (frame['session_id'] ?? frame['sessionId'] ?? '').toString().trim();
    final seq = (frame['seq'] as num?)?.toInt() ?? 0;
    final current = _session;
    if (current == null) {
      _sendAck(sessionId, seq, ok: false, code: DeviceLinkErrorCodes.controlForbidden,
          message: '当前没有已授权的控制会话：请先在电脑端申请控制权限');
      _recordAudit(sessionId, 'unknown', seq, ok: false, code: DeviceLinkErrorCodes.controlForbidden);
      return;
    }
    if (sessionId.isNotEmpty && current['sessionId'] != sessionId) {
      _sendAck(sessionId, seq, ok: false, code: DeviceLinkErrorCodes.controlForbidden,
          message: '控制会话不匹配：请重新申请控制权限');
      return;
    }
    final validated = RemoteControlPolicy.validateInput(frame);
    if (validated == null) {
      _sendAck(sessionId, seq, ok: false, code: DeviceLinkErrorCodes.controlBadInput,
          message: '控制指令字段非法：请检查坐标/文本/按键类型后重试');
      _recordAudit(sessionId, (frame['kind'] ?? 'invalid').toString(), seq, ok: false, code: DeviceLinkErrorCodes.controlBadInput);
      return;
    }
    final nowMs = _clock();
    final recent = (current['recentAt'] as List<int>).where((t) => nowMs - t < 1000).toList();
    if (recent.length >= _maxPerSec) {
      current['recentAt'] = recent;
      _sendAck(sessionId, seq, ok: false, code: DeviceLinkErrorCodes.controlRateLimited,
          message: '控制指令过快：已限流，请稍慢后重试');
      _recordAudit(sessionId, validated['kind'] as String, seq, ok: false, code: DeviceLinkErrorCodes.controlRateLimited);
      return;
    }
    recent.add(nowMs);
    current['recentAt'] = recent;
    current['seq'] = seq;
    current['inputCount'] = (current['inputCount'] as int) + 1;
    Map<String, dynamic> res;
    try {
      res = await _nativeInvoke('remoteControlInput', <String, dynamic>{
        ...validated,
        'session_id': current['sessionId'],
        'seq': seq,
      });
    } catch (err) {
      res = <String, dynamic>{'ok': false, 'code': DeviceLinkErrorCodes.controlBadInput, 'message': '手机端执行控制指令失败：$err'};
    }
    final ok = res['ok'] == true;
    final code = ok ? null : (res['code'] ?? DeviceLinkErrorCodes.controlBadInput).toString();
    final message = ok ? null : (res['message'] ?? '手机端未能执行该控制指令').toString();
    _sendAck(sessionId, seq, ok: ok, code: code, message: message);
    _recordAudit(sessionId, validated['kind'] as String, seq, ok: ok, code: code,
        textLength: validated['text'] is String ? (validated['text'] as String).length : null);
  }

  Future<void> handleNativeEvent(Object? raw) async {
    if (raw is! Map) return;
    final event = Map<String, dynamic>.from(raw);
    final kind = (event['kind'] ?? '').toString();
    if (kind == 'stopped' || kind == 'error') {
      final current = _session;
      if (current != null) {
        final sessionId = current['sessionId'] as String;
        _session = null;
        _sendState(sessionId, kind == 'stopped' ? 'stopped' : 'error',
            code: event['code']?.toString(),
            message: (event['message'] ?? (kind == 'stopped' ? '手机端已一键停止控制' : '手机端控制中止')).toString());
      }
    }
  }

  Future<void> dispose() async {
    _session = null;
  }
}

class RemoteControlRuntime {
  RemoteControlRuntime._();
  static final RemoteControlRuntime instance = RemoteControlRuntime._();

  static const MethodChannel _eventChannel = MethodChannel(kRemoteControlEventChannel);
  static const MethodChannel _deviceChannel = MethodChannel('com.khyos.khy_os_client/device');

  RemoteControlEngine? _engine;
  StreamSubscription<Map<String, dynamic>>? _sub;
  bool _started = false;

  RemoteControlEngine? get engine => _engine;

  Future<void> ensureStarted() async {
    if (_started) return;
    _started = true;
    var enabled = true;
    try {
      final st = await _deviceChannel.invokeMethod<Map<Object?, Object?>>('remoteControlGetState')
          .timeout(const Duration(seconds: 3));
      if (st != null && st['enabled'] is bool) enabled = st['enabled'] as bool;
    } catch (_) {
      enabled = true;
    }
    final engine = RemoteControlEngine(
      sendJson: (frame) => BridgeLink.instance.sendDeviceFrame(frame),
      nativeInvoke: _invokeNative,
      phoneEnabled: enabled,
    );
    _engine = engine;
    _eventChannel.setMethodCallHandler((call) async {
      if (call.method == 'remoteControlEvent') {
        await engine.handleNativeEvent(call.arguments);
      }
      return null;
    });
    _sub = BridgeLink.instance.controlEvents.listen((frame) {
      unawaited(engine.handleFrame(Map<String, dynamic>.from(frame)));
    });
  }

  static Future<Map<String, dynamic>> _invokeNative(String method, Map<String, dynamic> args) async {
    try {
      final res = await _deviceChannel.invokeMethod<Map<Object?, Object?>>(method, args)
          .timeout(const Duration(seconds: 5));
      if (res == null) return <String, dynamic>{'ok': false, 'code': DeviceLinkErrorCodes.controlForbidden, 'message': '手机端未返回控制结果：请重试'};
      return Map<String, dynamic>.from(res);
    } on MissingPluginException {
      return <String, dynamic>{'ok': false, 'code': DeviceLinkErrorCodes.controlForbidden, 'message': '当前客户端未接入反向控制能力：请更新 APK 后重试'};
    } on PlatformException catch (e) {
      return <String, dynamic>{'ok': false, 'code': e.code, 'message': e.message ?? '手机端控制调用失败'};
    } catch (e) {
      return <String, dynamic>{'ok': false, 'code': DeviceLinkErrorCodes.controlForbidden, 'message': '手机端控制调用异常：$e'};
    }
  }

  Future<void> stopForTest() async {
    await _sub?.cancel();
    await _engine?.dispose();
    _engine = null;
    _started = false;
  }
}
