// F-07 screen streaming runtime (phone side).
//
// Control frames (`screen:start` / `screen:stop` / `screen:ack`) arrive on
// BridgeLink's authenticated link. The native ScreenCaptureService produces
// raw frames through a dedicated background MethodChannel; this isolate wraps
// them in the shared KHYB binary header and sends them as binary WebSocket
// messages so frame bytes never pass through the JSON/base64 control plane.
import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/services.dart';

import 'package:khy_os_client/core/services/bridge_link.dart';
import 'package:khy_os_client/core/services/device_link_protocol.dart';

/// Native event channel name (mirrors ScreenStreamBridge.CHANNEL on Android).
const String kScreenStreamEventChannel = 'com.khyos.khy_os_client/screen_stream';

typedef ScreenNativeInvoke = Future<Map<String, dynamic>> Function(
  String method,
  Map<String, dynamic> args,
);
typedef ScreenSendJson = bool Function(Map<String, dynamic> frame);
typedef ScreenSendBinary = bool Function(List<int> bytes);

class ScreenStreamConfig {
  ScreenStreamConfig({
    required this.sessionId,
    required this.format,
    required this.fps,
    required this.quality,
    required this.bitrate,
    required this.maxLongSide,
    this.width = 0,
    this.height = 0,
  });

  final String sessionId;
  final String format;
  final int fps;
  final int quality;
  final int bitrate;
  final int maxLongSide;
  final int width;
  final int height;

  Map<String, dynamic> toNativeArgs() => <String, dynamic>{
        'session_id': sessionId,
        'format': format,
        'fps': fps,
        'quality': quality,
        'bitrate': bitrate,
        'max_long_side': maxLongSide,
        if (width > 0) 'width': width,
        if (height > 0) 'height': height,
      };
}

/// Pure validation mirror of PC `normalizeScreenStart` for phone-side defense.
class ScreenStreamPolicy {
  static ScreenStreamConfig? parseStart(Map<String, dynamic> frame) {
    final sessionId = (frame['session_id'] ?? frame['sessionId'] ?? '').toString().trim();
    if (sessionId.isEmpty) return null;
    final rawFormat = (frame['format'] ?? 'mjpeg').toString().toLowerCase();
    final format = rawFormat == 'h264' ? 'h264' : 'mjpeg';
    final fps = _clampInt(frame['fps'], DeviceLinkLimits.screenMinFps,
        format == 'h264' ? DeviceLinkLimits.screenMaxFps : DeviceLinkLimits.screenMaxFps,
        DeviceLinkLimits.screenDefaultFps);
    final quality = _clampInt(frame['quality'], DeviceLinkLimits.screenMinQuality,
        DeviceLinkLimits.screenMaxQuality, DeviceLinkLimits.screenDefaultQuality);
    final bitrate = _clampInt(frame['bitrate'], 150000, DeviceLinkLimits.screenMaxBitrate,
        DeviceLinkLimits.screenDefaultBitrate);
    final maxLongSide = _clampInt(
        frame['max_long_side'] ?? frame['long_side'], 480,
        DeviceLinkLimits.screenMaxLongSide, DeviceLinkLimits.screenDefaultLongSide);
    final width = _clampInt(frame['width'], 160, 1920, 0);
    final height = _clampInt(frame['height'], 160, 1920, 0);
    return ScreenStreamConfig(
      sessionId: sessionId,
      format: format,
      fps: fps,
      quality: quality,
      bitrate: bitrate,
      maxLongSide: maxLongSide,
      width: width,
      height: height,
    );
  }

  static int _clampInt(Object? raw, int min, int max, int fallback) {
    final n = raw is num ? raw.toInt() : int.tryParse('${raw ?? ''}');
    if (n == null) return fallback;
    return n < min ? min : (n > max ? max : n);
  }

  /// True when no viewer keepalive (`screen:ack`) arrived within idle window.
  static bool shouldStopIdle(int nowMs, int lastAckAtMs, int idleMs) =>
      lastAckAtMs > 0 && nowMs - lastAckAtMs >= idleMs;
}

class ScreenStreamEngine {
  ScreenStreamEngine({
    required ScreenSendJson sendJson,
    required ScreenSendBinary sendBinary,
    required ScreenNativeInvoke nativeInvoke,
    int Function()? clock,
    int idleStopMs = DeviceLinkLimits.screenIdleStopMs,
  })  : _sendJson = sendJson,
        _sendBinary = sendBinary,
        _nativeInvoke = nativeInvoke,
        _clock = clock ?? (() => DateTime.now().millisecondsSinceEpoch),
        _idleStopMs = idleStopMs;

  final ScreenSendJson _sendJson;
  final ScreenSendBinary _sendBinary;
  final ScreenNativeInvoke _nativeInvoke;
  final int Function() _clock;
  final int _idleStopMs;

  ScreenStreamConfig? _active;
  bool _nativeRunning = false;
  int _lastAckAt = 0;
  int _lastSeq = -1;
  int _framesSent = 0;
  int _bytesSent = 0;
  int _seq = 0;
  Timer? _watchdog;

  ScreenStreamConfig? get activeConfig => _active;
  bool get streaming => _nativeRunning;
  int get framesSent => _framesSent;
  int get bytesSent => _bytesSent;

  String _newMsgId(String tag) => 'phone-$tag-${_clock()}-${++_seq}';

  void _sendState(String sessionId, String state,
      {String? format, int? width, int? height, int? fps, int? rotation, String? encoder, String? code, String? message}) {
    _sendJson(<String, dynamic>{
      'type': DeviceLinkFrames.screenState,
      'protocol': kDeviceLinkProtocolVersion,
      'session_id': sessionId,
      'state': state,
      'format': format,
      'width': width,
      'height': height,
      'fps': fps,
      if (rotation != null) 'rotation': rotation,
      if (encoder != null) 'encoder': encoder,
      if (code != null) 'code': code,
      if (message != null) 'message': message,
      'timestamp': _clock(),
      'msg_id': _newMsgId('state'),
    });
  }

  void _sendError(String replyTo, String code, String message) {
    _sendJson(<String, dynamic>{
      'type': DeviceLinkFrames.error,
      'protocol': kDeviceLinkProtocolVersion,
      'code': code,
      'message': message,
      if (replyTo.isNotEmpty) 'reply_to': replyTo,
      'msg_id': _newMsgId('error'),
      'timestamp': _clock(),
    });
  }

  Future<void> handleFrame(Map<String, dynamic> frame) async {
    final type = (frame['type'] ?? '').toString();
    if (type == DeviceLinkFrames.screenStart) {
      await _handleStart(frame);
      return;
    }
    if (type == DeviceLinkFrames.screenStop) {
      await _handleStop(frame);
      return;
    }
    if (type == DeviceLinkFrames.screenAck) {
      _handleAck(frame);
      return;
    }
    if (type == DeviceLinkFrames.error) {
      final code = DeviceLinkProtocol.errorCodeOf(frame);
      if (_active != null && code == DeviceLinkErrorCodes.deviceNotConnected) {
        _lastAckAt = 0;
      }
    }
  }

  Future<void> _handleStart(Map<String, dynamic> frame) async {
    final cfg = ScreenStreamPolicy.parseStart(frame);
    final replyTo = (frame['msg_id'] ?? '').toString();
    if (cfg == null) {
      _sendError(replyTo, DeviceLinkErrorCodes.validationError, 'screen:start 缺少 session_id：请重新发起查看');
      return;
    }
    if (_active != null && _active!.sessionId != cfg.sessionId) {
      await _stopActive(reason: 'replaced');
    }
    try {
      final res = await _nativeInvoke('screenStreamStart', cfg.toNativeArgs());
      if (res['ok'] != true) {
        final code = (res['code'] ?? DeviceLinkErrorCodes.screenUnavailable).toString();
        final message = (res['message'] ?? '手机端屏幕串流启动失败：请检查屏幕捕获授权').toString();
        _sendState(cfg.sessionId, 'error', format: cfg.format, code: code, message: message);
        return;
      }
    } catch (err) {
      _sendState(cfg.sessionId, 'error',
          format: cfg.format,
          code: DeviceLinkErrorCodes.screenUnavailable,
          message: '手机端屏幕串流通道不可用：请重新打开 App 后重试（$err）');
      return;
    }
    _active = cfg;
    _nativeRunning = true;
    _lastAckAt = _clock();
    _lastSeq = -1;
    _startWatchdog();
  }

  Future<void> _handleStop(Map<String, dynamic> frame) async {
    final sessionId = (frame['session_id'] ?? frame['sessionId'] ?? '').toString();
    final reason = (frame['reason'] ?? 'stopped').toString();
    if (_active == null || (sessionId.isNotEmpty && _active!.sessionId != sessionId)) {
      _sendState(sessionId, 'stopped', message: '未在串流');
      return;
    }
    await _stopActive(reason: reason);
  }

  void _handleAck(Map<String, dynamic> frame) {
    final sessionId = (frame['session_id'] ?? frame['sessionId'] ?? '').toString();
    if (_active == null) return;
    if (sessionId.isNotEmpty && _active!.sessionId != sessionId) return;
    _lastAckAt = _clock();
  }

  Future<void> _stopActive({required String reason}) async {
    final cfg = _active;
    if (cfg == null) return;
    _nativeRunning = false;
    _watchdog?.cancel();
    _watchdog = null;
    _active = null;
    try {
      await _nativeInvoke('screenStreamStop', <String, dynamic>{
        'session_id': cfg.sessionId,
        'reason': reason,
      });
    } catch (_) {
      // Native may already be gone; state notification below still tells PC.
    }
    _sendState(cfg.sessionId, 'stopped', format: cfg.format, message: reason);
  }

  void _startWatchdog() {
    _watchdog?.cancel();
    _watchdog = Timer.periodic(const Duration(seconds: 1), (_) {
      checkIdle(_clock());
    });
  }

  /// Let tests drive the idle check deterministically without real timers.
  void checkIdle(int nowMs) {
    if (_active == null || !_nativeRunning) return;
    if (ScreenStreamPolicy.shouldStopIdle(nowMs, _lastAckAt, _idleStopMs)) {
      unawaited(_stopActive(reason: 'no_viewer'));
    }
  }

  Future<void> handleNativeEvent(Object? raw) async {
    if (raw is! Map) return;
    final event = Map<String, dynamic>.from(raw);
    final kind = (event['kind'] ?? '').toString();
    final sessionId = (event['session_id'] ?? '').toString();
    if (kind == 'state') {
      final state = (event['state'] ?? '').toString();
      final cfg = _active;
      if (state == 'error' || state == 'stopped' || state == 'locked' || state == 'background') {
        if (cfg != null && (sessionId.isEmpty || sessionId == cfg.sessionId)) {
          _nativeRunning = false;
          _watchdog?.cancel();
          _watchdog = null;
          _active = null;
          _sendState(sessionId.isNotEmpty ? sessionId : cfg.sessionId, state,
              format: cfg.format,
              width: (event['width'] as num?)?.toInt(),
              height: (event['height'] as num?)?.toInt(),
              rotation: (event['rotation'] as num?)?.toInt(),
              encoder: event['encoder']?.toString(),
              code: (event['code'] ?? '').toString().isEmpty ? null : event['code'].toString(),
              message: (event['message'] ?? '').toString().isEmpty ? null : event['message'].toString());
        }
        return;
      }
      _sendState(sessionId.isNotEmpty ? sessionId : (cfg?.sessionId ?? ''), state,
          format: event['format']?.toString() ?? cfg?.format,
          width: (event['width'] as num?)?.toInt(),
          height: (event['height'] as num?)?.toInt(),
          fps: (event['fps'] as num?)?.toInt(),
          rotation: (event['rotation'] as num?)?.toInt(),
          encoder: event['encoder']?.toString(),
          code: (event['code'] ?? '').toString().isEmpty ? null : event['code'].toString(),
          message: (event['message'] ?? '').toString().isEmpty ? null : event['message'].toString());
      return;
    }
    if (kind == 'frame') {
      final cfg = _active;
      if (cfg == null) return;
      if (sessionId.isNotEmpty && sessionId != cfg.sessionId) return;
      final bytesRaw = event['bytes'];
      List<int> payload;
      if (bytesRaw is Uint8List) {
        payload = bytesRaw;
      } else if (bytesRaw is List<int>) {
        payload = Uint8List.fromList(bytesRaw);
      } else if (bytesRaw is List) {
        payload = Uint8List.fromList(bytesRaw.whereType<int>().toList());
      } else {
        return;
      }
      final frameKind = (event['frame_kind'] as num?)?.toInt() ??
          (cfg.format == 'h264' ? DeviceLinkBinary.screenH264Delta : DeviceLinkBinary.screenMjpeg);
      final seq = (event['seq'] as num?)?.toInt() ?? (_lastSeq + 1);
      if (seq <= _lastSeq) return;
      _lastSeq = seq;
      final ts = (event['ts'] as num?)?.toInt() ?? _clock();
      final packet = DeviceLinkBinary.encode(kind: frameKind, seq: seq, timestampMs: ts, payload: payload);
      if (_sendBinary(packet)) {
        _framesSent += 1;
        _bytesSent += payload.length;
      }
    }
  }

  Future<void> dispose() async {
    _watchdog?.cancel();
    _watchdog = null;
    _active = null;
    _nativeRunning = false;
  }
}

class ScreenStreamRuntime {
  ScreenStreamRuntime._();

  static final ScreenStreamRuntime instance = ScreenStreamRuntime._();

  static const MethodChannel _eventChannel = MethodChannel(kScreenStreamEventChannel);
  static const MethodChannel _deviceChannel = MethodChannel('com.khyos.khy_os_client/device');

  ScreenStreamEngine? _engine;
  StreamSubscription<Map<String, dynamic>>? _sub;
  bool _started = false;

  ScreenStreamEngine? get engine => _engine;

  Future<void> ensureStarted() async {
    if (_started) return;
    _started = true;
    final engine = ScreenStreamEngine(
      sendJson: (frame) => BridgeLink.instance.sendDeviceFrame(frame),
      sendBinary: (bytes) => BridgeLink.instance.sendBinaryFrame(bytes),
      nativeInvoke: _invokeNative,
    );
    _engine = engine;
    _eventChannel.setMethodCallHandler((call) async {
      if (call.method == 'screenStreamEvent') {
        await engine.handleNativeEvent(call.arguments);
      }
      return null;
    });
    _sub = BridgeLink.instance.screenEvents.listen((frame) {
      unawaited(engine.handleFrame(Map<String, dynamic>.from(frame)));
    });
  }

  static Future<Map<String, dynamic>> _invokeNative(String method, Map<String, dynamic> args) async {
    try {
      final res = await _deviceChannel.invokeMethod<Map<Object?, Object?>>(method, args)
          .timeout(const Duration(seconds: 5));
      if (res == null) return <String, dynamic>{'ok': false, 'code': DeviceLinkErrorCodes.screenUnavailable, 'message': '手机端屏幕捕获服务未返回结果：请重新打开 App 后重试'};
      return Map<String, dynamic>.from(res);
    } on MissingPluginException {
      return <String, dynamic>{'ok': false, 'code': DeviceLinkErrorCodes.screenUnavailable, 'message': '当前客户端未接入屏幕串流能力：请更新 APK 后重试'};
    } on PlatformException catch (e) {
      return <String, dynamic>{'ok': false, 'code': e.code, 'message': e.message ?? '手机端屏幕串流调用失败'};
    } catch (e) {
      return <String, dynamic>{'ok': false, 'code': DeviceLinkErrorCodes.screenUnavailable, 'message': '手机端屏幕串流调用异常：$e'};
    }
  }

  Future<void> stopForTest() async {
    await _sub?.cancel();
    await _engine?.dispose();
    _engine = null;
    _started = false;
  }
}
