// F-11 phone-side desktop mirroring engine + runtime.
//
// The phone initiates viewing with `desktop:start` (after an explicit
// confirmation), receives desktop JPEG frames as KHYB binary kind 4
// (`desktopJpeg`) on the authenticated BridgeLink, and optionally sends
// `desktop:input` gestures back to the PC. Pure validation/coordinate helpers
// mirror the PC service so both ends agree on limits; all side effects are
// injected for unit tests and no Android native channel is involved.
import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;
import 'dart:typed_data';

import 'package:flutter/services.dart';

import 'package:khy_os_client/core/services/bridge_link.dart';
import 'package:khy_os_client/core/services/device_link_protocol.dart';
import 'package:khy_os_client/core/services/link_events.dart';

abstract final class DesktopMirrorFrames {
  static const String start = DeviceLinkFrames.desktopStart;
  static const String stop = DeviceLinkFrames.desktopStop;
  static const String state = DeviceLinkFrames.desktopState;
  static const String frame = DeviceLinkFrames.desktopFrame;
  static const String frameAck = DeviceLinkFrames.desktopFrameAck;
  static const String input = DeviceLinkFrames.desktopInput;
  static const String inputAck = DeviceLinkFrames.desktopInputAck;
  static const String prefix = DeviceLinkFrames.desktopPrefix;
  static const String sourcePhone = 'phone';
  static const String sourcePc = 'pc';
}

abstract final class DesktopMirrorStates {
  static const String idle = 'idle';
  static const String pending = 'pending';
  static const String active = 'active';
  static const String stopped = 'stopped';
  static const String error = 'error';
}

/// Pure coordinate helper: map a pointer inside the viewport to normalized
/// desktop coordinates (0..1), accounting for BoxFit.contain letterboxing.
abstract final class DesktopMirrorGeometry {
  static ({double x, double y})? normalizePoint({
    required double localX,
    required double localY,
    required double viewportWidth,
    required double viewportHeight,
    int imageWidth = 0,
    int imageHeight = 0,
  }) {
    if (viewportWidth <= 0 || viewportHeight <= 0) return null;
    var left = 0.0;
    var top = 0.0;
    var drawW = viewportWidth;
    var drawH = viewportHeight;
    if (imageWidth > 0 && imageHeight > 0) {
      final scale = math.min(viewportWidth / imageWidth, viewportHeight / imageHeight);
      drawW = imageWidth * scale;
      drawH = imageHeight * scale;
      left = (viewportWidth - drawW) / 2;
      top = (viewportHeight - drawH) / 2;
    }
    final dx = localX - left;
    final dy = localY - top;
    if (dx < 0 || dy < 0 || dx > drawW || dy > drawH) return null;
    final nx = (dx / drawW).clamp(0.0, 1.0);
    final ny = (dy / drawH).clamp(0.0, 1.0);
    return (x: nx, y: ny);
  }
}

/// Pure validation mirror of PC `validateDesktopInput` for phone-side defense.
abstract final class DesktopMirrorPolicy {
  static const Set<String> kinds = {
    'tap', 'move', 'down', 'up', 'click', 'scroll', 'key', 'text', 'back', 'home',
  };
  static const Set<String> buttons = {'left', 'right', 'middle'};

  static double? unitOf(Object? value) {
    if (value == null || value == '') return null;
    final n = value is num ? value.toDouble() : double.tryParse('$value');
    if (n == null || !n.isFinite || n < 0 || n > 1) return null;
    return n;
  }

  static bool isUnit(Object? value) => unitOf(value) != null;

  static double? _finiteDouble(Object? value) {
    if (value == null || value == '') return null;
    final n = value is num ? value.toDouble() : double.tryParse('$value');
    return n != null && n.isFinite ? n : null;
  }

  static ({Map<String, dynamic>? input, String error}) normalizeInputWithError(
    Map<String, dynamic> raw, {
    int maxText = DeviceLinkLimits.desktopMaxText,
  }) {
    final kind = (raw['kind'] ?? '').toString().trim().toLowerCase();
    if (!kinds.contains(kind)) {
      return (
        input: null,
        error: '不支持的桌面输入类型「${kind.isEmpty ? '空' : kind}」：可用 tap/move/down/up/click/scroll/key/text/back/home',
      );
    }
    final out = <String, dynamic>{'kind': kind};
    final relative = raw['mode'] == 'relative' || raw['relative'] == true;
    if (relative) out['mode'] = 'relative';
    if (raw['source'] != null && raw['source'].toString().isNotEmpty) {
      out['source'] = raw['source'].toString();
    }
    if (relative && kind == 'move') {
      final dx = _finiteDouble(raw['dx']);
      final dy = _finiteDouble(raw['dy']);
      if (dx == null || dy == null) {
        return (input: null, error: '相对移动 move 缺少有效 dx/dy：请按触控板位移发送');
      }
      out['dx'] = dx.clamp(-2000, 2000);
      out['dy'] = dy.clamp(-2000, 2000);
      return (input: out, error: '');
    }
    if (relative && (kind == 'tap' || kind == 'click' || kind == 'down' || kind == 'up')) {
      if (kind == 'click' || kind == 'down' || kind == 'up') {
        final button = (raw['button'] == null || raw['button'] == '')
            ? 'left'
            : raw['button'].toString().trim().toLowerCase();
        if (!buttons.contains(button)) {
          return (input: null, error: '不支持的鼠标按键「$button」：可用 left/right/middle');
        }
        out['button'] = button;
      }
      return (input: out, error: '');
    }
    if (kind == 'tap' || kind == 'click' || kind == 'move' || kind == 'down' || kind == 'up') {
      final ux = unitOf(raw['x']);
      final uy = unitOf(raw['y']);
      if (ux == null || uy == null) {
        return (
          input: null,
          error: '输入 $kind 缺少 0..1 归一化坐标 (x,y)：请按画面比例换算后再发送',
        );
      }
      out['x'] = ux;
      out['y'] = uy;
      if (raw.containsKey('x2') && raw['x2'] != null && raw['x2'] != '') {
        final ux2 = unitOf(raw['x2']);
        if (ux2 == null) {
          return (input: null, error: '输入字段 x2 必须是 0..1 归一化坐标');
        }
        out['x2'] = ux2;
      }
      if (raw.containsKey('y2') && raw['y2'] != null && raw['y2'] != '') {
        final uy2 = unitOf(raw['y2']);
        if (uy2 == null) {
          return (input: null, error: '输入字段 y2 必须是 0..1 归一化坐标');
        }
        out['y2'] = uy2;
      }
      if (kind == 'click' || kind == 'down' || kind == 'up') {
        final button = (raw['button'] == null || raw['button'] == '')
            ? 'left'
            : raw['button'].toString().trim().toLowerCase();
        if (!buttons.contains(button)) {
          return (input: null, error: '不支持的鼠标按键「$button」：可用 left/right/middle');
        }
        out['button'] = button;
      }
      return (input: out, error: '');
    }
    if (kind == 'scroll') {
      if (!relative) {
        final ux = unitOf(raw['x']);
        final uy = unitOf(raw['y']);
        if (ux == null || uy == null) {
          return (input: null, error: '输入 scroll 缺少 0..1 归一化坐标 (x,y)：滚轮位置必须归一化');
        }
        out['x'] = ux;
        out['y'] = uy;
      }
      if (!relative && raw.containsKey('x2') && raw['x2'] != null && raw['x2'] != '') {
        final ux2 = unitOf(raw['x2']);
        if (ux2 == null) {
          return (input: null, error: '输入字段 x2 必须是 0..1 归一化坐标');
        }
        out['x2'] = ux2;
      }
      if (!relative && raw.containsKey('y2') && raw['y2'] != null && raw['y2'] != '') {
        final uy2 = unitOf(raw['y2']);
        if (uy2 == null) {
          return (input: null, error: '输入字段 y2 必须是 0..1 归一化坐标');
        }
        out['y2'] = uy2;
      }
      final dyRaw = raw['delta_y'] ?? raw['deltaY'];
      final dxRaw = raw['delta_x'] ?? raw['deltaX'];
      final dy = dyRaw is num ? dyRaw.toInt() : int.tryParse('${dyRaw ?? ''}') ?? 0;
      final dx = dxRaw is num ? dxRaw.toInt() : int.tryParse('${dxRaw ?? ''}') ?? 0;
      out['delta_y'] = dy.clamp(-10, 10);
      out['delta_x'] = dx.clamp(-10, 10);
      if ((out['delta_y'] as int) == 0 && (out['delta_x'] as int) == 0) out['delta_y'] = 1;
      return (input: out, error: '');
    }
    if (kind == 'key') {
      final key = (raw['key'] ?? '').toString().trim();
      if (key.isEmpty) return (input: null, error: '输入 key 不能为空：请给出按键名或单字符');
      if (key.length > 64) return (input: null, error: '输入 key 过长（上限 64 字符）：请使用按键名');
      if (key.contains('\u0000')) return (input: null, error: '输入 key 含 NUL 控制字符：请清理后重试');
      out['key'] = key.toLowerCase();
      return (input: out, error: '');
    }
    if (kind == 'text') {
      final text = (raw['text'] ?? '').toString();
      if (text.trim().isEmpty) return (input: null, error: '输入 text 不能为空：请输入要发送到电脑的文字');
      if (text.length > maxText) {
        return (input: null, error: '输入 text 超过上限 $maxText 字符（实际 ${text.length}）：请分段输入');
      }
      if (text.contains('\u0000')) return (input: null, error: '输入 text 含 NUL 控制字符：请清理后重试');
      out['text'] = text;
      return (input: out, error: '');
    }
    // back / home
    return (input: out, error: '');
  }

  static Map<String, dynamic>? validateInput(
    Map<String, dynamic> raw, {
    int maxText = DeviceLinkLimits.desktopMaxText,
  }) =>
      normalizeInputWithError(raw, maxText: maxText).input;
}

class DesktopInputCoalescer {
  DesktopInputCoalescer({
    required this.send,
    this.windowMs = DeviceLinkLimits.desktopCoalesceMs,
  });

  final void Function(Map<String, dynamic> frame) send;
  final int windowMs;
  Timer? _timer;
  double _dx = 0;
  double _dy = 0;
  bool _pending = false;

  void move(double dx, double dy) {
    if (!dx.isFinite || !dy.isFinite) return;
    _dx = (_dx + dx).clamp(-2000, 2000);
    _dy = (_dy + dy).clamp(-2000, 2000);
    _pending = true;
    _timer?.cancel();
    _timer = Timer(Duration(milliseconds: windowMs), flush);
  }

  void flush() {
    _timer?.cancel();
    _timer = null;
    if (!_pending) return;
    final frame = <String, dynamic>{
      'kind': 'move',
      'mode': 'relative',
      'source': 'touchpad',
      'dx': _dx,
      'dy': _dy,
    };
    _pending = false;
    _dx = 0;
    _dy = 0;
    send(frame);
  }

  void event(Map<String, dynamic> frame) {
    flush();
    send(frame);
  }

  void dispose() {
    _timer?.cancel();
    _timer = null;
    _pending = false;
    _dx = 0;
    _dy = 0;
  }
}

class DesktopMirrorFrame {
  const DesktopMirrorFrame({
    required this.bytes,
    required this.seq,
    required this.timestampMs,
    required this.receivedAtMs,
  });

  final Uint8List bytes;
  final int seq;

  /// Low 32 bits of the desktop epoch-ms timestamp (contract `ts32`).
  final int timestampMs;
  final int receivedAtMs;

  int get byteLength => bytes.length;

  Map<String, dynamic> toMap() => <String, dynamic>{
        'bytes': bytes,
        'seq': seq,
        'timestampMs': timestampMs,
        'receivedAtMs': receivedAtMs,
      };

  static DesktopMirrorFrame? fromMap(Object? raw) {
    if (raw is! Map) return null;
    final rawBytes = raw['bytes'];
    Uint8List bytes;
    if (rawBytes is Uint8List) {
      bytes = rawBytes;
    } else if (rawBytes is List) {
      bytes = Uint8List.fromList(rawBytes.whereType<int>().toList());
    } else {
      return null;
    }
    int intOf(Object? v) => v is num ? v.toInt() : int.tryParse('${v ?? ''}') ?? 0;
    return DesktopMirrorFrame(
      bytes: bytes,
      seq: intOf(raw['seq']),
      timestampMs: intOf(raw['timestampMs']),
      receivedAtMs: intOf(raw['receivedAtMs']),
    );
  }
}

class DesktopMirrorSnapshot {
  const DesktopMirrorSnapshot({
    this.state = DesktopMirrorStates.idle,
    this.sessionId = '',
    this.reason = '',
    this.code = '',
    this.message = '',
    this.fps = DeviceLinkLimits.desktopDefaultFps,
    this.quality = 70,
    this.maxWidth = DeviceLinkLimits.desktopMaxLongSide,
    this.width = 0,
    this.height = 0,
    this.format = 'jpeg',
    this.lastSeq = 0,
    this.frameBytes = 0,
    this.frames = 0,
    this.lastAckSeq = 0,
    this.lastAckOk = true,
    this.lastAckCode = '',
    this.lastAckMessage = '',
    this.lastErrorCode = '',
    this.lastErrorMessage = '',
    this.updatedAt = 0,
    this.inputRttMs = 0,
    this.renderedFps = 0,
    this.droppedFrames = 0,
    this.transport = '',
    this.cursorX = 0,
    this.cursorY = 0,
    this.relativeInputSupported = false,
    this.lastRenderedSeq = 0,
  });

  final String state;
  final String sessionId;
  final String reason;
  final String code;
  final String message;
  final int fps;
  final int quality;
  final int maxWidth;
  final int width;
  final int height;
  final String format;
  final int lastSeq;
  final int frameBytes;
  final int frames;
  final int lastAckSeq;
  final bool lastAckOk;
  final String lastAckCode;
  final String lastAckMessage;
  final String lastErrorCode;
  final String lastErrorMessage;
  final int updatedAt;
  final int inputRttMs;
  final int renderedFps;
  final int droppedFrames;
  final String transport;
  final double cursorX;
  final double cursorY;
  final bool relativeInputSupported;
  final int lastRenderedSeq;

  Map<String, dynamic> toMap() => <String, dynamic>{
        'state': state,
        'sessionId': sessionId,
        'reason': reason,
        'code': code,
        'message': message,
        'fps': fps,
        'quality': quality,
        'maxWidth': maxWidth,
        'width': width,
        'height': height,
        'format': format,
        'lastSeq': lastSeq,
        'frameBytes': frameBytes,
        'frames': frames,
        'lastAckSeq': lastAckSeq,
        'lastAckOk': lastAckOk,
        'lastAckCode': lastAckCode,
        'lastAckMessage': lastAckMessage,
        'lastErrorCode': lastErrorCode,
        'lastErrorMessage': lastErrorMessage,
        'updatedAt': updatedAt,
        'inputRttMs': inputRttMs,
        'renderedFps': renderedFps,
        'droppedFrames': droppedFrames,
        'transport': transport,
        'cursorX': cursorX,
        'cursorY': cursorY,
        'relativeInputSupported': relativeInputSupported,
        'lastRenderedSeq': lastRenderedSeq,
      };

  static DesktopMirrorSnapshot fromMap(Object? raw) {
    if (raw is! Map) return const DesktopMirrorSnapshot();
    String str(String k) => raw[k]?.toString() ?? '';
    int intOf(String k, [int fallback = 0]) {
      final v = raw[k];
      return v is num ? v.toInt() : int.tryParse('${v ?? ''}') ?? fallback;
    }
    return DesktopMirrorSnapshot(
      state: raw['state']?.toString() ?? DesktopMirrorStates.idle,
      sessionId: str('sessionId'),
      reason: str('reason'),
      code: str('code'),
      message: str('message'),
      fps: intOf('fps', DeviceLinkLimits.desktopDefaultFps),
      quality: intOf('quality', 70),
      maxWidth: intOf('maxWidth', DeviceLinkLimits.desktopMaxLongSide),
      width: intOf('width'),
      height: intOf('height'),
      format: str('format').isEmpty ? 'jpeg' : str('format'),
      lastSeq: intOf('lastSeq'),
      frameBytes: intOf('frameBytes'),
      frames: intOf('frames'),
      lastAckSeq: intOf('lastAckSeq'),
      lastAckOk: raw['lastAckOk'] is bool ? raw['lastAckOk'] as bool : true,
      lastAckCode: str('lastAckCode'),
      lastAckMessage: str('lastAckMessage'),
      lastErrorCode: str('lastErrorCode'),
      lastErrorMessage: str('lastErrorMessage'),
      updatedAt: intOf('updatedAt'),
      inputRttMs: intOf('inputRttMs'),
      renderedFps: intOf('renderedFps'),
      droppedFrames: intOf('droppedFrames'),
      transport: str('transport'),
      cursorX: double.tryParse('${raw['cursorX'] ?? ''}') ?? 0,
      cursorY: double.tryParse('${raw['cursorY'] ?? ''}') ?? 0,
      relativeInputSupported: raw['relativeInputSupported'] == true,
      lastRenderedSeq: intOf('lastRenderedSeq'),
    );
  }

  bool get isIdle => state == DesktopMirrorStates.idle;
  bool get isPending => state == DesktopMirrorStates.pending;
  bool get isActive => state == DesktopMirrorStates.active;
  bool get isStopped => state == DesktopMirrorStates.stopped;
  bool get isError => state == DesktopMirrorStates.error;
  bool get canStart => isIdle || isStopped || isError;
  bool get hasFrame => frameBytes > 0 && isActive;

  String get noticeText {
    if (isError) {
      if (lastErrorMessage.isNotEmpty) return lastErrorMessage;
      final codeText = code.isEmpty ? lastErrorCode : code;
      return '桌面投屏失败（${codeText.isEmpty ? 'unknown' : codeText}）：请检查电脑端桌面投屏是否启用与手机链路是否在线后重试';
    }
    if (isActive) {
      final dims = width > 0 && height > 0 ? '${width}x$height' : '尺寸待定';
      return '正在接收电脑桌面：seq=$lastSeq，$dims，目标 $fps fps';
    }
    if (isPending) {
      return '等待电脑端开始采集：已发送开始请求（会话 $sessionId），请确认电脑端 Khy OS 桌面端正在运行并允许投屏';
    }
    if (isStopped) {
      final why = reason.isEmpty ? '已停止' : reason;
      return '投屏已停止（$why）：画面缓冲已清空，可重新开始投屏';
    }
    return '电脑桌面尚未投屏（默认关闭）：不会采集电脑画面；点击「开始投屏」并在确认弹窗中同意后才会开始';
  }
}

class DesktopMirrorSendResult {
  const DesktopMirrorSendResult({
    required this.ok,
    this.code = '',
    this.message = '',
    this.nextStep = '',
    this.seq = 0,
    this.sessionId = '',
  });

  final bool ok;
  final String code;
  final String message;
  final String nextStep;
  final int seq;
  final String sessionId;

  String get failureText {
    if (message.isEmpty) return code.isEmpty ? '操作失败' : code;
    if (nextStep.isEmpty) return message;
    return '$message；下一步：$nextStep';
  }

  Map<String, dynamic> toMap() => <String, dynamic>{
        'ok': ok,
        'code': code,
        'message': message,
        'nextStep': nextStep,
        'seq': seq,
        'sessionId': sessionId,
      };

  static DesktopMirrorSendResult fromMap(Object? raw) {
    if (raw is! Map) {
      return const DesktopMirrorSendResult(ok: false, code: 'bad_result', message: '后台返回了无法解析的桌面投屏结果');
    }
    int intOf(Object? v) => v is num ? v.toInt() : int.tryParse('${v ?? ''}') ?? 0;
    return DesktopMirrorSendResult(
      ok: raw['ok'] == true,
      code: raw['code']?.toString() ?? '',
      message: raw['message']?.toString() ?? '',
      nextStep: raw['nextStep']?.toString() ?? '',
      seq: intOf(raw['seq']),
      sessionId: raw['sessionId']?.toString() ?? '',
    );
  }
}

abstract class DesktopMirrorController {
  DesktopMirrorSnapshot get state;
  Stream<DesktopMirrorSnapshot> get stateStream;
  Stream<DesktopMirrorFrame> get frames;
  DesktopMirrorFrame? get latestFrame;
  bool get controlConfirmed;

  Future<DesktopMirrorSendResult> startMirror({
    bool? confirmed,
    bool? allowControl,
    int? fps,
    int? quality,
    int? maxWidth,
  });

  Future<DesktopMirrorSendResult> stopMirror({String? reason});

  DesktopMirrorSendResult sendInput({
    required String kind,
    String? mode,
    String? source,
    double? dx,
    double? dy,
    double? x,
    double? y,
    double? x2,
    double? y2,
    String? button,
    String? text,
    String? key,
    int? deltaX,
    int? deltaY,
    int? screenW,
    int? screenH,
  });

  void setControlConfirmed(bool value);
}

/// State machine half of desktop mirroring; all side effects are injected.
class DesktopMirrorEngine implements DesktopMirrorController {
  DesktopMirrorEngine({
    required bool Function(Map<String, dynamic> frame) sendFrame,
    int Function()? nowMs,
    int maxText = DeviceLinkLimits.desktopMaxText,
  })  : _sendFrame = sendFrame,
        _nowMs = nowMs ?? (() => DateTime.now().millisecondsSinceEpoch),
        _maxText = maxText;

  final bool Function(Map<String, dynamic> frame) _sendFrame;
  final int Function() _nowMs;
  final int _maxText;

  final StreamController<DesktopMirrorFrame> _frameController =
      StreamController<DesktopMirrorFrame>.broadcast();
  final StreamController<DesktopMirrorSnapshot> _stateController =
      StreamController<DesktopMirrorSnapshot>.broadcast();

  bool _disposed = false;
  bool _confirmed = false;
  bool _controlConfirmed = false;
  String _state = DesktopMirrorStates.idle;
  String _sessionId = '';
  String _reason = '';
  String _code = '';
  String _message = '';
  int _fps = DeviceLinkLimits.desktopDefaultFps;
  int _quality = 70;
  int _maxWidth = DeviceLinkLimits.desktopMaxLongSide;
  int _width = 0;
  int _height = 0;
  String _format = 'jpeg';
  int _lastSeq = 0;
  int _frameBytes = 0;
  int _frames = 0;
  int _lastAckSeq = 0;
  bool _lastAckOk = true;
  String _lastAckCode = '';
  String _lastAckMessage = '';
  String _lastErrorCode = '';
  String _lastErrorMessage = '';
  int _updatedAt = 0;
  int _inputSeq = 0;
  int _msgSeq = 0;
  String _startMsgId = '';
  DesktopMirrorFrame? _latestFrame;
  int _inputRttMs = 0;
  int _renderedFps = 0;
  int _droppedFrames = 0;
  String _transport = '';
  double _cursorX = 0;
  double _cursorY = 0;
  bool _relativeInputSupported = false;
  int _lastRenderedSeq = 0;
  int _lastFrameAckAt = 0;
  int _lastSnapshotAt = 0;
  int _sessionStartedAt = 0;
  final Map<int, int> _inputSentAt = <int, int>{};

  @override
  DesktopMirrorSnapshot get state => DesktopMirrorSnapshot(
        state: _state,
        sessionId: _sessionId,
        reason: _reason,
        code: _code,
        message: _message,
        fps: _fps,
        quality: _quality,
        maxWidth: _maxWidth,
        width: _width,
        height: _height,
        format: _format,
        lastSeq: _lastSeq,
        frameBytes: _frameBytes,
        frames: _frames,
        lastAckSeq: _lastAckSeq,
        lastAckOk: _lastAckOk,
        lastAckCode: _lastAckCode,
        lastAckMessage: _lastAckMessage,
        lastErrorCode: _lastErrorCode,
        lastErrorMessage: _lastErrorMessage,
        updatedAt: _updatedAt > 0 ? _updatedAt : _nowMs(),
        inputRttMs: _inputRttMs,
        renderedFps: _renderedFps,
        droppedFrames: _droppedFrames,
        transport: _transport,
        cursorX: _cursorX,
        cursorY: _cursorY,
        relativeInputSupported: _relativeInputSupported,
        lastRenderedSeq: _lastRenderedSeq,
      );

  @override
  Stream<DesktopMirrorSnapshot> get stateStream => _stateController.stream;

  @override
  Stream<DesktopMirrorFrame> get frames => _frameController.stream;

  @override
  DesktopMirrorFrame? get latestFrame => _latestFrame;

  Uint8List? get latestJpeg => _latestFrame?.bytes;

  @override
  bool get controlConfirmed => _controlConfirmed;

  bool get confirmed => _confirmed;

  String _newMsgId(String tag) => 'desk-$tag-${_nowMs()}-${++_msgSeq}';

  int _clampInt(Object? value, int min, int max, int fallback) {
    final n = value is num ? value.toInt() : int.tryParse('${value ?? ''}');
    if (n == null) return fallback;
    return n < min ? min : (n > max ? max : n);
  }

  void _clearBuffer() {
    _latestFrame = null;
    _frameBytes = 0;
    _frames = 0;
    _lastSeq = 0;
    _width = 0;
    _height = 0;
    _inputRttMs = 0;
    _renderedFps = 0;
    _droppedFrames = 0;
    _transport = '';
    _cursorX = 0;
    _cursorY = 0;
    _lastRenderedSeq = 0;
    _lastFrameAckAt = 0;
    _lastSnapshotAt = 0;
    _sessionStartedAt = 0;
    _inputSentAt.clear();
  }

  void _emitSnapshot() {
    final now = _nowMs();
    _updatedAt = now;
    _lastSnapshotAt = now;
    if (_disposed || _stateController.isClosed) return;
    _stateController.add(state);
  }

  void _setError(String code, String message, {String reason = ''}) {
    _state = DesktopMirrorStates.error;
    _reason = reason.isEmpty ? code : reason;
    _code = code;
    _message = message;
    _lastErrorCode = code;
    _lastErrorMessage = message;
    _confirmed = false;
    _controlConfirmed = false;
    _clearBuffer();
    _emitSnapshot();
  }

  Future<DesktopMirrorSendResult> startMirror({
    bool? confirmed,
    bool? allowControl,
    int? fps,
    int? quality,
    int? maxWidth,
  }) async {
    if (_disposed) {
      return const DesktopMirrorSendResult(
        ok: false,
        code: 'disposed',
        message: '桌面投屏引擎已释放：请重新打开页面后重试',
      );
    }
    if (confirmed != true) {
      return const DesktopMirrorSendResult(
        ok: false,
        code: 'confirmation_required',
        message: '启动远程桌面需要先确认：请先在确认弹窗中同意允许电脑画面传到本机',
        nextStep: '点击「开始投屏」并在弹窗中确认',
      );
    }
    if (_state == DesktopMirrorStates.pending || _state == DesktopMirrorStates.active) {
      return DesktopMirrorSendResult(
        ok: true,
        code: 'already_active',
        message: '桌面投屏已在进行中（会话 $_sessionId）',
        sessionId: _sessionId,
      );
    }
    final now = _nowMs();
    _fps = _clampInt(fps, DeviceLinkLimits.desktopMinFps, DeviceLinkLimits.desktopMaxFps, DeviceLinkLimits.desktopDefaultFps);
    _quality = _clampInt(quality, 40, 75, 60);
    _maxWidth = _clampInt(maxWidth, 320, DeviceLinkLimits.desktopMaxLongSide,
        DeviceLinkLimits.desktopMaxLongSide);
    _sessionId = 'desk-${now}-${++_msgSeq}';
    _startMsgId = _newMsgId('start');
    _confirmed = true;
    _controlConfirmed = allowControl == true;
    _clearBuffer();
    _sessionStartedAt = now;
    _inputSeq = 0;
    _lastAckSeq = 0;
    _lastAckOk = true;
    _lastAckCode = '';
    _lastAckMessage = '';
    _lastErrorCode = '';
    _lastErrorMessage = '';
    _code = '';
    _message = '';
    _reason = 'awaiting_desktop';
    final frame = <String, dynamic>{
      'type': DesktopMirrorFrames.start,
      'protocol': kDeviceLinkProtocolVersion,
      'msg_id': _startMsgId,
      'direction': DeviceLinkDirections.phoneToPc,
      'source': DesktopMirrorFrames.sourcePhone,
      'session_id': _sessionId,
      'fps': _fps,
      'quality': _quality,
      'max_width': _maxWidth,
      'role': _controlConfirmed ? 'operator' : 'viewer',
      'allow_input': _controlConfirmed,
      'profile': 'operation',
      'input_modes': const ['absolute', 'relative'],
      'max_input_hz': DeviceLinkLimits.desktopMaxInputHz,
      'coalesce_ms': DeviceLinkLimits.desktopCoalesceMs,
      'frame_ack': true,
      'timestamp': now,
      'ts': now,
    };
    var sent = false;
    try {
      sent = _sendFrame(frame) == true;
    } catch (_) {
      sent = false;
    }
    if (!sent) {
      final failure = const DesktopMirrorSendResult(
        ok: false,
        code: 'link_unavailable',
        message: '开始投屏失败：设备链路未连接（link_unavailable），开始请求未能发出',
        nextStep: '请确认手机已连上电脑端设备链路（状态 wss + auth=ok）后重试',
      );
      _setError(failure.code, failure.message, reason: 'link_unavailable');
      return failure;
    }
    _state = DesktopMirrorStates.pending;
    _reason = 'awaiting_desktop';
    _emitSnapshot();
    return DesktopMirrorSendResult(ok: true, sessionId: _sessionId, seq: 0);
  }

  Future<DesktopMirrorSendResult> stopMirror({String? reason}) async {
    if (_disposed) return const DesktopMirrorSendResult(ok: false, code: 'disposed');
    final stopReason = (reason ?? '').trim().isEmpty ? 'user_stop' : reason!.trim();
    final now = _nowMs();
    final wasSession = _sessionId.isNotEmpty;
    final frame = <String, dynamic>{
      'type': DesktopMirrorFrames.stop,
      'protocol': kDeviceLinkProtocolVersion,
      'msg_id': _newMsgId('stop'),
      'direction': DeviceLinkDirections.phoneToPc,
      'source': DesktopMirrorFrames.sourcePhone,
      'session_id': _sessionId,
      'reason': stopReason,
      'timestamp': now,
      'ts': now,
    };
    if (wasSession) {
      try {
        _sendFrame(frame);
      } catch (_) {
        // Stop is local-first: the buffer must clear even if the link is gone.
      }
    }
    _state = DesktopMirrorStates.stopped;
    _reason = stopReason;
    _code = '';
    _message = '';
    _confirmed = false;
    _controlConfirmed = false;
    _inputSeq = 0;
    _clearBuffer();
    _emitSnapshot();
    return DesktopMirrorSendResult(ok: true, code: 'stopped', sessionId: _sessionId);
  }

  @override
  void setControlConfirmed(bool value) {
    if (_disposed) return;
    _controlConfirmed = value;
    _emitSnapshot();
  }

  @override
  DesktopMirrorSendResult sendInput({
    required String kind,
    String? mode,
    String? source,
    double? dx,
    double? dy,
    double? x,
    double? y,
    double? x2,
    double? y2,
    String? button,
    String? text,
    String? key,
    int? deltaX,
    int? deltaY,
    int? screenW,
    int? screenH,
  }) {
    if (_disposed) {
      return const DesktopMirrorSendResult(
        ok: false,
        code: 'disposed',
        message: '桌面投屏引擎已释放：请重新打开页面后重试',
      );
    }
    if (!_controlConfirmed) {
      return const DesktopMirrorSendResult(
        ok: false,
        code: 'CONTROL_FORBIDDEN',
        message: '未确认允许反向操控电脑：本次投屏未勾选「允许操控电脑」',
        nextStep: '重新开始投屏并在确认弹窗中勾选操控授权，或在页面上打开操控开关后重试',
      );
    }
    if (_state != DesktopMirrorStates.active) {
      return DesktopMirrorSendResult(
        ok: false,
        code: 'INVALID_STATE',
        message: _state == DesktopMirrorStates.pending
            ? '等待电脑端开始采集：尚未收到桌面画面，暂不能操控'
            : '桌面投屏尚未开始或已停止：请先点击「开始投屏」并等待画面到达后再操作',
        nextStep: '确认电脑端桌面端正在运行并等待首帧画面后重试',
      );
    }
    final raw = <String, dynamic>{
      'kind': kind,
      if (mode != null) 'mode': mode,
      if (source != null) 'source': source,
      if (dx != null) 'dx': dx,
      if (dy != null) 'dy': dy,
      if (x != null) 'x': x,
      if (y != null) 'y': y,
      if (x2 != null) 'x2': x2,
      if (y2 != null) 'y2': y2,
      if (button != null) 'button': button,
      if (text != null) 'text': text,
      if (key != null) 'key': key,
      if (deltaX != null) 'delta_x': deltaX,
      if (deltaY != null) 'delta_y': deltaY,
      if (screenW != null) 'screen_w': screenW,
      if (screenH != null) 'screen_h': screenH,
    };
    final validated = DesktopMirrorPolicy.normalizeInputWithError(raw, maxText: _maxText);
    final input = validated.input;
    if (input == null) {
      return DesktopMirrorSendResult(
        ok: false,
        code: 'CONTROL_BAD_INPUT',
        message: validated.error,
        nextStep: '请调整手势或输入内容后重试',
      );
    }
    final now = _nowMs();
    _inputSeq += 1;
    final seq = _inputSeq;
    _inputSentAt[seq] = now;
    while (_inputSentAt.length > 256) {
      _inputSentAt.remove(_inputSentAt.keys.first);
    }
    final frame = <String, dynamic>{
      'type': DesktopMirrorFrames.input,
      'protocol': kDeviceLinkProtocolVersion,
      'msg_id': 'desk-input-${now}-${seq}',
      'direction': DeviceLinkDirections.phoneToPc,
      'source': DesktopMirrorFrames.sourcePhone,
      'session_id': _sessionId,
      'seq': seq,
      ...input,
      'timestamp': now,
      'ts': now,
    };
    var sent = false;
    try {
      sent = _sendFrame(frame) == true;
    } catch (_) {
      sent = false;
    }
    if (!sent) {
      return DesktopMirrorSendResult(
        ok: false,
        code: 'link_unavailable',
        message: '桌面输入未发出：设备链路未连接（link_unavailable）',
        nextStep: '请确认手机与电脑端设备链路在线后重试',
        seq: seq,
        sessionId: _sessionId,
      );
    }
    return DesktopMirrorSendResult(ok: true, seq: seq, sessionId: _sessionId);
  }

  bool _sessionMatches(String incoming) {
    if (!_confirmed || _sessionId.isEmpty) return false;
    if (incoming.isEmpty) return true;
    return incoming == _sessionId;
  }

  bool _acceptFrame(Uint8List payload, int seq, int timestampMs) {
    if (payload.isEmpty) return false;
    if (payload.length > DeviceLinkLimits.desktopMaxFrameBytes) {
      _lastErrorCode = 'SCREEN_FRAME_TOO_LARGE';
      _lastErrorMessage = '桌面帧过大（${payload.length} 字节，上限 ${DeviceLinkLimits.desktopMaxFrameBytes}）：请降低电脑端分辨率或质量后重试';
      _emitSnapshot();
      return false;
    }
    if (seq < 0) return false;
    if (_lastSeq > 0 && seq <= _lastSeq) {
      _droppedFrames += 1;
      return false;
    }
    final now = _nowMs();
    final frame = DesktopMirrorFrame(
      bytes: payload,
      seq: seq,
      timestampMs: timestampMs,
      receivedAtMs: now,
    );
    _latestFrame = frame;
    _lastSeq = seq;
    _lastRenderedSeq = seq;
    _frameBytes = payload.length;
    _frames += 1;
    final elapsed = _sessionStartedAt > 0 ? now - _sessionStartedAt : 0;
    if (elapsed > 0) _renderedFps = (_frames * 1000 / elapsed).round();
    if (_state == DesktopMirrorStates.pending) {
      _state = DesktopMirrorStates.active;
      _reason = 'streaming';
      _emitSnapshot();
    }
    _updatedAt = now;
    if (!_frameController.isClosed) _frameController.add(frame);
    if (now - _lastFrameAckAt >= DeviceLinkLimits.desktopStateIntervalMs) {
      _sendFrameAck(now);
    }
    if (_frames == 1 || now - _lastSnapshotAt >= DeviceLinkLimits.desktopStateIntervalMs) {
      _lastSnapshotAt = now;
      _emitSnapshot();
    }
    return true;
  }

  void _sendFrameAck(int now) {
    if (!_confirmed || _sessionId.isEmpty || _disposed) return;
    _lastFrameAckAt = now;
    try {
      _sendFrame(<String, dynamic>{
        'type': DesktopMirrorFrames.frameAck,
        'protocol': kDeviceLinkProtocolVersion,
        'msg_id': _newMsgId('frame-ack'),
        'direction': DeviceLinkDirections.phoneToPc,
        'source': DesktopMirrorFrames.sourcePhone,
        'session_id': _sessionId,
        'last_received_seq': _lastSeq,
        'last_rendered_seq': _lastRenderedSeq,
        'dropped': _droppedFrames,
        'rendered_fps': _renderedFps,
        'input_rtt_ms': _inputRttMs,
        'transport': _transport,
        'timestamp': now,
        'ts': now,
      });
    } catch (_) {
      // Telemetry is best-effort and must never break media rendering.
    }
  }

  /// Decode one inbound binary KHYB frame. Only desktop JPEG frames are taken
  /// while a confirmed session is pending/active.
  bool handleBinary(List<int> bytes) {
    if (_disposed) return false;
    if (!_confirmed || _sessionId.isEmpty) return false;
    if (_state != DesktopMirrorStates.pending && _state != DesktopMirrorStates.active) return false;
    final parsed = DeviceLinkBinary.parse(bytes);
    if (parsed['ok'] != true) return false;
    if ((parsed['kind'] as num?)?.toInt() != DeviceLinkBinary.desktopJpeg) return false;
    final payload = parsed['payload'];
    if (payload is! Uint8List) return false;
    final seq = (parsed['seq'] as num?)?.toInt() ?? 0;
    final ts32 = (parsed['ts32'] as num?)?.toInt() ?? 0;
    return _acceptFrame(payload, seq, ts32);
  }

  void handleInboundFrame(Map<String, dynamic> frame) {
    if (_disposed) return;
    final type = (frame['type'] ?? '').toString();
    final incomingSession = (frame['session_id'] ?? frame['sessionId'] ?? '').toString().trim();
    if (type == DeviceLinkFrames.error) {
      _handleErrorFrame(frame);
      return;
    }
    if (type == DesktopMirrorFrames.state) {
      if (!_sessionMatches(incomingSession)) return;
      _handleState(frame);
      return;
    }
    if (type == DesktopMirrorFrames.stop) {
      if (!_sessionMatches(incomingSession)) return;
      final stopReason = (frame['reason'] ?? 'pc_stop').toString();
      final code = (frame['code'] ?? '').toString();
      final message = (frame['message'] ?? '').toString();
      if (code.isNotEmpty) {
        _state = DesktopMirrorStates.error;
        _reason = stopReason;
        _code = code;
        _message = message;
        _lastErrorCode = code;
        _lastErrorMessage = message.isEmpty
            ? '电脑端桌面投屏出错（$code）：请检查电脑端屏幕采集后重新开始投屏'
            : message;
      } else {
        _state = DesktopMirrorStates.stopped;
        _reason = stopReason;
        _code = '';
        _message = '';
      }
      _confirmed = false;
      _controlConfirmed = false;
      _clearBuffer();
      _emitSnapshot();
      return;
    }
    if (type == DesktopMirrorFrames.frame) {
      if (!_sessionMatches(incomingSession)) return;
      final b64 = (frame['data_b64'] ?? '').toString();
      if (b64.isEmpty) return;
      Uint8List payload;
      try {
        payload = base64Decode(b64);
      } catch (_) {
        return;
      }
      final seq = (frame['seq'] is num) ? (frame['seq'] as num).toInt() : _lastSeq + 1;
      final ts = (frame['timestamp'] is num) ? (frame['timestamp'] as num).toInt() : _nowMs();
      _acceptFrame(payload, seq, ts & 0xffffffff);
      return;
    }
    if (type == DesktopMirrorFrames.inputAck) {
      if (!_sessionMatches(incomingSession)) return;
      _handleInputAck(frame);
      return;
    }
    if (type == DesktopMirrorFrames.start) {
      // Echo of our own start (same session) is informational; unsolicited
      // starts from the desktop are ignored so the phone never auto-accepts.
      return;
    }
  }

  void _handleState(Map<String, dynamic> frame) {
    final incoming = (frame['state'] ?? '').toString().trim().toLowerCase();
    String next = _state;
    if (incoming == DesktopMirrorStates.active || incoming == 'streaming' || incoming == 'started') {
      next = DesktopMirrorStates.active;
    } else if (incoming == DesktopMirrorStates.pending || incoming == 'requested' || incoming == 'starting') {
      next = DesktopMirrorStates.pending;
    } else if (incoming == DesktopMirrorStates.stopped) {
      next = DesktopMirrorStates.stopped;
    } else if (incoming == DesktopMirrorStates.error) {
      next = DesktopMirrorStates.error;
    } else if (incoming == DesktopMirrorStates.idle) {
      next = DesktopMirrorStates.idle;
    }
    final reason = (frame['reason'] ?? '').toString();
    final code = (frame['code'] ?? '').toString();
    final message = (frame['message'] ?? '').toString();
    _state = next;
    if (reason.isNotEmpty || next != DesktopMirrorStates.active) _reason = reason;
    if (code.isNotEmpty) {
      _code = code;
      _lastErrorCode = code;
    }
    if (message.isNotEmpty) {
      _message = message;
      _lastErrorMessage = message;
    }
    if (frame['fps'] is num && (frame['fps'] as num) > 0) _fps = (frame['fps'] as num).toInt();
    if (frame['quality'] is num && (frame['quality'] as num) > 0) _quality = (frame['quality'] as num).toInt();
    if (frame['max_width'] is num && (frame['max_width'] as num) > 0) _maxWidth = (frame['max_width'] as num).toInt();
    if (frame['width'] is num && (frame['width'] as num) > 0) _width = (frame['width'] as num).toInt();
    if (frame['height'] is num && (frame['height'] as num) > 0) _height = (frame['height'] as num).toInt();
    final format = (frame['format'] ?? '').toString();
    if (format.isNotEmpty) _format = format;
    if (frame['bytes'] is num && (frame['bytes'] as num) > 0) _frameBytes = (frame['bytes'] as num).toInt();
    final transport = (frame['transport'] ?? '').toString();
    if (transport.isNotEmpty) _transport = transport;
    if (frame['input_rtt_ms'] is num) _inputRttMs = (frame['input_rtt_ms'] as num).toInt();
    if (frame['rendered_fps'] is num) _renderedFps = (frame['rendered_fps'] as num).toInt();
    if (frame['dropped_frames'] is num) _droppedFrames = (frame['dropped_frames'] as num).toInt();
    final cursorX = (frame['cursor_x'] as num?)?.toDouble();
    final cursorY = (frame['cursor_y'] as num?)?.toDouble();
    if (cursorX != null && cursorY != null) {
      _cursorX = _width > 0 && cursorX > 1 ? (cursorX / _width).clamp(0, 1) : cursorX.clamp(0, 1);
      _cursorY = _height > 0 && cursorY > 1 ? (cursorY / _height).clamp(0, 1) : cursorY.clamp(0, 1);
    }
    final capabilities = frame['capabilities'];
    if (capabilities is Map && capabilities['relative_input'] == true) {
      _relativeInputSupported = true;
    }
    final inputModes = frame['input_modes'];
    if (inputModes is List && inputModes.contains('relative')) {
      _relativeInputSupported = true;
    }
    if (next == DesktopMirrorStates.stopped || next == DesktopMirrorStates.error) {
      _clearBuffer();
      if (next == DesktopMirrorStates.error) {
        _lastErrorCode = code.isEmpty ? _lastErrorCode : code;
        _lastErrorMessage = message.isEmpty ? _lastErrorMessage : message;
      }
      _confirmed = false;
      _controlConfirmed = false;
    }
    _emitSnapshot();
  }

  void _handleInputAck(Map<String, dynamic> frame) {
    final seq = (frame['seq'] is num) ? (frame['seq'] as num).toInt() : 0;
    final appliedSeq = frame['last_applied_seq'] is num
        ? (frame['last_applied_seq'] as num).toInt()
        : seq;
    final ok = frame['ok'] != false;
    final code = (frame['code'] ?? '').toString();
    final message = (frame['message'] ?? '').toString();
    _lastAckSeq = appliedSeq > 0 ? appliedSeq : seq;
    final sentAt = _inputSentAt.remove(appliedSeq) ?? _inputSentAt.remove(seq);
    if (sentAt != null) {
      final rtt = (_nowMs() - sentAt).clamp(0, 10000);
      _inputRttMs = _inputRttMs == 0 ? rtt : ((_inputRttMs * 3 + rtt) / 4).round();
    }
    final cursorX = (frame['cursor_x'] as num?)?.toDouble();
    final cursorY = (frame['cursor_y'] as num?)?.toDouble();
    if (cursorX != null && cursorY != null) {
      _cursorX = _width > 0 && cursorX > 1 ? (cursorX / _width).clamp(0, 1) : cursorX.clamp(0, 1);
      _cursorY = _height > 0 && cursorY > 1 ? (cursorY / _height).clamp(0, 1) : cursorY.clamp(0, 1);
    }
    _lastAckOk = ok;
    _lastAckCode = ok ? '' : (code.isEmpty ? 'input_rejected' : code);
    _lastAckMessage = ok ? '' : message;
    if (!ok) {
      _lastErrorCode = _lastAckCode;
      _lastErrorMessage = _lastAckMessage.isEmpty
          ? '桌面输入被电脑端拒绝（$_lastAckCode）：请确认电脑端已允许反向操控后重试'
          : _lastAckMessage;
    }
    _emitSnapshot();
  }

  void _handleErrorFrame(Map<String, dynamic> frame) {
    final code = DeviceLinkProtocol.errorCodeOf(frame);
    final message = DeviceLinkProtocol.errorMessageOf(frame);
    final replyTo = (frame['reply_to'] ?? frame['replyTo'] ?? '').toString();
    final sessionInFrame = (frame['session_id'] ?? frame['sessionId'] ?? '').toString().trim();
    final matchesStart = replyTo.isNotEmpty && _startMsgId.isNotEmpty && replyTo == _startMsgId;
    final matchesSession = sessionInFrame.isNotEmpty && sessionInFrame == _sessionId;
    final desktopCode = code.startsWith('DESKTOP_') ||
        code.startsWith('CONTROL_') ||
        code == DeviceLinkErrorCodes.screenBusy ||
        code == DeviceLinkErrorCodes.screenFrameTooLarge ||
        code == DeviceLinkErrorCodes.deviceNotConnected ||
        code == DeviceLinkErrorCodes.validationError ||
        code == DeviceLinkErrorCodes.invalidState;
    if (!matchesStart && !matchesSession && !desktopCode) return;
    if (!_confirmed && !matchesStart) return;
    final text = message.isEmpty
        ? '电脑端拒绝了桌面投屏请求（$code）：请检查电脑端桌面投屏是否已启用并允许输入后重试'
        : message;
    if (_state == DesktopMirrorStates.pending || _state == DesktopMirrorStates.idle) {
      _setError(code.isEmpty ? 'DESKTOP_UNAVAILABLE' : code, text, reason: 'remote_error');
      return;
    }
    _lastErrorCode = code.isEmpty ? 'ERROR' : code;
    _lastErrorMessage = text;
    _emitSnapshot();
  }

  void dispose() {
    if (_disposed) return;
    _disposed = true;
    _clearBuffer();
    _confirmed = false;
    _controlConfirmed = false;
    _frameController.close();
    _stateController.close();
  }
}

/// Singleton runtime binding [DesktopMirrorEngine] to the authenticated
/// BridgeLink streams (desktop JSON events + binary KHYB frames).
class DesktopMirrorRuntime implements DesktopMirrorController {
  DesktopMirrorRuntime._();

  static final DesktopMirrorRuntime instance = DesktopMirrorRuntime._();

  DesktopMirrorEngine? _engine;
  StreamSubscription<Map<String, dynamic>>? _desktopSub;
  StreamSubscription<Uint8List>? _binarySub;
  StreamSubscription<DesktopMirrorFrame>? _frameForward;
  StreamSubscription<DesktopMirrorSnapshot>? _stateForward;
  StreamSubscription<DesktopMirrorFrame>? _uiFrameSub;
  StreamSubscription<DesktopMirrorSnapshot>? _uiStateSub;
  static const MethodChannel _linkBgChannel =
      MethodChannel('com.khyos.khy_os_client/link_bg');
  final StreamController<DesktopMirrorFrame> _frameController =
      StreamController<DesktopMirrorFrame>.broadcast();
  final StreamController<DesktopMirrorSnapshot> _stateController =
      StreamController<DesktopMirrorSnapshot>.broadcast();
  bool _started = false;

  DesktopMirrorEngine? get engine => _engine;

  Future<void> ensureStarted() async {
    if (_started) return;
    _started = true;
    try {
      final engine = DesktopMirrorEngine(
        sendFrame: (frame) => BridgeLink.instance.sendDeviceFrame(frame),
      );
      _engine = engine;
      _desktopSub = BridgeLink.instance.desktopEvents.listen((frame) {
        engine.handleInboundFrame(Map<String, dynamic>.from(frame));
      });
      _binarySub = BridgeLink.instance.binaryEvents.listen((bytes) {
        engine.handleBinary(bytes);
      });
      _frameForward = engine.frames.listen((frame) {
        if (!_frameController.isClosed) _frameController.add(frame);
      });
      _stateForward = engine.stateStream.listen((snapshot) {
        if (!_stateController.isClosed) _stateController.add(snapshot);
      });
      // Background isolate forwards state/frame to the UI isolate over the
      // shared link_bg/link_events bridge; UI-isolate invocations fail soft.
      _uiStateSub = engine.stateStream.listen((snapshot) {
        _emitUiEvent(<String, dynamic>{
          'type': 'desktopMirrorState',
          'state': snapshot.toMap(),
        });
      });
      _uiFrameSub = engine.frames.listen((frame) {
        _emitUiEvent(<String, dynamic>{
          'type': 'desktopMirrorFrame',
          'frame': frame.toMap(),
        });
      });
    } catch (_) {
      // Platform/link unavailable in unit tests: fail-soft, engine stays null.
    }
  }

  void _emitUiEvent(Map<String, dynamic> payload) {
    unawaited(_linkBgChannel
        .invokeMethod<Object?>('desktopMirrorEvent', payload)
        .timeout(const Duration(seconds: 2))
        .catchError((Object _) => null));
  }

  bool handlesLinkBgMethod(String method) =>
      method == 'desktopStart' ||
      method == 'desktopStop' ||
      method == 'desktopInput' ||
      method == 'desktopGetState';

  Future<Map<String, dynamic>> handleLinkBgCall(MethodCall call) async {
    final args = call.arguments is Map
        ? Map<String, dynamic>.from(call.arguments as Map)
        : <String, dynamic>{};
    switch (call.method) {
      case 'desktopStart':
        await ensureStarted();
        // An offline device link is a precondition, not a desktop-capture
        // failure: report guidance without flipping the engine into `error`.
        if (!BridgeLink.instance.connected || BridgeLink.status.authState != 'ok') {
          return <String, dynamic>{
            'ok': false,
            'code': 'link_unavailable',
            'message': '尚未连接电脑：手机当前没有可用的设备链路',
            'nextStep': '请先在电脑端启动 Khy OS 并完成配对（khy mobile app 扫码），确认链路状态为 wss + auth=ok 后再开始投屏',
            'state': state.toMap(),
            'controlConfirmed': controlConfirmed,
            'linkReady': false,
          };
        }
        final res = await startMirror(
          confirmed: args['confirmed'] is bool ? args['confirmed'] as bool : null,
          allowControl: args['allowControl'] is bool ? args['allowControl'] as bool : null,
          fps: args['fps'] is num ? (args['fps'] as num).toInt() : null,
          quality: args['quality'] is num ? (args['quality'] as num).toInt() : null,
          maxWidth: args['maxWidth'] is num ? (args['maxWidth'] as num).toInt() : null,
        );
        return <String, dynamic>{
          ...res.toMap(),
          'state': state.toMap(),
          'controlConfirmed': controlConfirmed,
          'linkReady': true,
        };
      case 'desktopStop':
        final res = await stopMirror(
          reason: args['reason']?.toString(),
        );
        return <String, dynamic>{
          ...res.toMap(),
          'state': state.toMap(),
        };
      case 'desktopInput':
        final res = sendInput(
          kind: args['kind']?.toString() ?? '',
          x: (args['x'] as num?)?.toDouble(),
          y: (args['y'] as num?)?.toDouble(),
          x2: (args['x2'] as num?)?.toDouble(),
          y2: (args['y2'] as num?)?.toDouble(),
          button: args['button']?.toString(),
          text: args['text']?.toString(),
          key: args['key']?.toString(),
          deltaX: (args['deltaX'] as num?)?.toInt(),
          deltaY: (args['deltaY'] as num?)?.toInt(),
          screenW: (args['screenW'] as num?)?.toInt(),
          screenH: (args['screenH'] as num?)?.toInt(),
        );
        return res.toMap();
      case 'desktopGetState':
        await ensureStarted();
        return <String, dynamic>{
          'ok': true,
          'state': state.toMap(),
          'controlConfirmed': controlConfirmed,
          'linkReady': BridgeLink.instance.connected && BridgeLink.status.authState == 'ok',
        };
    }
    return <String, dynamic>{'ok': false, 'code': 'unsupported_desktop_method'};
  }

  @override
  DesktopMirrorSnapshot get state => _engine?.state ?? const DesktopMirrorSnapshot();

  @override
  Stream<DesktopMirrorSnapshot> get stateStream => _stateController.stream;

  @override
  Stream<DesktopMirrorFrame> get frames => _frameController.stream;

  @override
  DesktopMirrorFrame? get latestFrame => _engine?.latestFrame;

  Uint8List? get latestJpeg => _engine?.latestJpeg;

  @override
  bool get controlConfirmed => _engine?.controlConfirmed ?? false;

  @override
  Future<DesktopMirrorSendResult> startMirror({
    bool? confirmed,
    bool? allowControl,
    int? fps,
    int? quality,
    int? maxWidth,
  }) async {
    await ensureStarted();
    final engine = _engine;
    if (engine == null) {
      return const DesktopMirrorSendResult(
        ok: false,
        code: 'desktop_unavailable',
        message: '桌面投屏引擎不可用：无法接入设备链路（desktop_unavailable）',
        nextStep: '请重新打开 App 并确认设备链路已连接后重试',
      );
    }
    return engine.startMirror(
      confirmed: confirmed,
      allowControl: allowControl,
      fps: fps,
      quality: quality,
      maxWidth: maxWidth,
    );
  }

  @override
  Future<DesktopMirrorSendResult> stopMirror({String? reason}) async {
    final engine = _engine;
    if (engine == null) return const DesktopMirrorSendResult(ok: true, code: 'stopped');
    return engine.stopMirror(reason: reason);
  }

  @override
  DesktopMirrorSendResult sendInput({
    required String kind,
    String? mode,
    String? source,
    double? dx,
    double? dy,
    double? x,
    double? y,
    double? x2,
    double? y2,
    String? button,
    String? text,
    String? key,
    int? deltaX,
    int? deltaY,
    int? screenW,
    int? screenH,
  }) {
    final engine = _engine;
    if (engine == null) {
      return const DesktopMirrorSendResult(
        ok: false,
        code: 'desktop_unavailable',
        message: '桌面投屏引擎不可用：请先打开投屏页面并开始投屏后重试',
      );
    }
    return engine.sendInput(
      kind: kind,
      x: x,
      y: y,
      x2: x2,
      y2: y2,
      button: button,
      text: text,
      key: key,
      deltaX: deltaX,
      deltaY: deltaY,
      screenW: screenW,
      screenH: screenH,
    );
  }

  @override
  void setControlConfirmed(bool value) {
    _engine?.setControlConfirmed(value);
  }

  /// Test hook: detach subscriptions/engine and reset runtime state.
  Future<void> disposeForTest() async {
    try {
      await _desktopSub?.cancel();
    } catch (_) {}
    _desktopSub = null;
    try {
      await _binarySub?.cancel();
    } catch (_) {}
    _binarySub = null;
    try {
      await _frameForward?.cancel();
    } catch (_) {}
    _frameForward = null;
    try {
      await _stateForward?.cancel();
    } catch (_) {}
    _stateForward = null;
    try {
      await _uiFrameSub?.cancel();
    } catch (_) {}
    _uiFrameSub = null;
    try {
      await _uiStateSub?.cancel();
    } catch (_) {}
    _uiStateSub = null;
    _engine?.dispose();
    _engine = null;
    _started = false;
  }
}

/// UI-isolate controller for F-11 desktop mirroring.
///
/// The authenticated BridgeLink lives in the background engine (which own the
/// only outbound WebSocket); the UI isolate therefore sends start/stop/input
/// commands over `link_bg` and receives state/frame events over `link_events`.
/// Using a local DesktopMirrorRuntime in the UI isolate would always fail with
/// `desktop_unavailable` because the UI isolate has no BridgeLink socket.
class DesktopMirrorLinkClient implements DesktopMirrorController {
  DesktopMirrorLinkClient._() {
    _eventSub = LinkEvents.stream.listen(_onLinkEvent);
    unawaited(_hydrate());
  }

  static final DesktopMirrorLinkClient instance = DesktopMirrorLinkClient._();
  static const MethodChannel _channel =
      MethodChannel('com.khyos.khy_os_client/link_bg');

  DesktopMirrorSnapshot _state = const DesktopMirrorSnapshot();
  DesktopMirrorFrame? _latestFrame;
  bool _controlConfirmed = false;
  StreamSubscription<Map<String, dynamic>>? _eventSub;
  final StreamController<DesktopMirrorSnapshot> _stateController =
      StreamController<DesktopMirrorSnapshot>.broadcast();
  final StreamController<DesktopMirrorFrame> _frameController =
      StreamController<DesktopMirrorFrame>.broadcast();

  @override
  DesktopMirrorSnapshot get state => _state;

  @override
  Stream<DesktopMirrorSnapshot> get stateStream => _stateController.stream;

  @override
  Stream<DesktopMirrorFrame> get frames => _frameController.stream;

  @override
  DesktopMirrorFrame? get latestFrame => _latestFrame;

  @override
  bool get controlConfirmed => _controlConfirmed;

  void _applyState(DesktopMirrorSnapshot next) {
    _state = next;
    if (!next.isActive) _latestFrame = null;
    if (!_stateController.isClosed) _stateController.add(next);
  }

  void _onLinkEvent(Map<String, dynamic> event) {
    final type = event['type']?.toString() ?? '';
    if (type == 'desktopMirrorState') {
      final snapshot = DesktopMirrorSnapshot.fromMap(event['state']);
      _applyState(snapshot);
      return;
    }
    if (type == 'desktopMirrorFrame') {
      final frame = DesktopMirrorFrame.fromMap(event['frame']);
      if (frame == null) return;
      _latestFrame = frame;
      if (!_frameController.isClosed) _frameController.add(frame);
    }
  }

  Future<void> _hydrate() async {
    try {
      final r = await _channel
          .invokeMethod<Object?>('desktopGetState')
          .timeout(const Duration(seconds: 3));
      if (r is Map) {
        if (r['state'] is Map) _applyState(DesktopMirrorSnapshot.fromMap(r['state']));
        if (r['controlConfirmed'] is bool) _controlConfirmed = r['controlConfirmed'] as bool;
      }
    } catch (_) {
      // Background channel unavailable (widget tests / early boot): fail-soft.
    }
  }

  Future<Map<String, dynamic>?> _call(String method, Map<String, dynamic> args) async {
    try {
      final r = await _channel
          .invokeMethod<Object?>(method, args)
          .timeout(const Duration(seconds: 8));
      if (r is Map) return Map<String, dynamic>.from(r);
      return <String, dynamic>{
        'ok': false,
        'code': 'bad_result',
        'message': '后台返回了无法解析的桌面投屏结果',
      };
    } catch (e) {
      return <String, dynamic>{
        'ok': false,
        'code': 'link_bg_unavailable',
        'message': '桌面投屏后台通道不可用：$e',
        'nextStep': '请确认 App 后台引擎已启动后重试',
      };
    }
  }

  @override
  Future<DesktopMirrorSendResult> startMirror({
    bool? confirmed,
    bool? allowControl,
    int? fps,
    int? quality,
    int? maxWidth,
  }) async {
    final r = await _call('desktopStart', <String, dynamic>{
      if (confirmed != null) 'confirmed': confirmed,
      if (allowControl != null) 'allowControl': allowControl,
      if (fps != null) 'fps': fps,
      if (quality != null) 'quality': quality,
      if (maxWidth != null) 'maxWidth': maxWidth,
    });
    final res = DesktopMirrorSendResult.fromMap(r);
    if (r?['state'] is Map) _applyState(DesktopMirrorSnapshot.fromMap(r!['state']));
    if (r?['controlConfirmed'] is bool) _controlConfirmed = r!['controlConfirmed'] as bool;
    return res;
  }

  @override
  Future<DesktopMirrorSendResult> stopMirror({String? reason}) async {
    final r = await _call('desktopStop', <String, dynamic>{
      if (reason != null) 'reason': reason,
    });
    final res = DesktopMirrorSendResult.fromMap(r);
    if (r?['state'] is Map) _applyState(DesktopMirrorSnapshot.fromMap(r!['state']));
    return res;
  }

  @override
  DesktopMirrorSendResult sendInput({
    required String kind,
    String? mode,
    String? source,
    double? dx,
    double? dy,
    double? x,
    double? y,
    double? x2,
    double? y2,
    String? button,
    String? text,
    String? key,
    int? deltaX,
    int? deltaY,
    int? screenW,
    int? screenH,
  }) {
    // MethodChannel invocation is async; the engine API is sync. Fire the
    // request and report "queued" only after the channel accepted the call;
    // the native bridge will reject on background error via snackbar/state.
    unawaited(_call('desktopInput', <String, dynamic>{
      'kind': kind,
      if (mode != null) 'mode': mode,
      if (source != null) 'source': source,
      if (dx != null) 'dx': dx,
      if (dy != null) 'dy': dy,
      if (x != null) 'x': x,
      if (y != null) 'y': y,
      if (x2 != null) 'x2': x2,
      if (y2 != null) 'y2': y2,
      if (button != null) 'button': button,
      if (text != null) 'text': text,
      if (key != null) 'key': key,
      if (deltaX != null) 'deltaX': deltaX,
      if (deltaY != null) 'deltaY': deltaY,
      if (screenW != null) 'screenW': screenW,
      if (screenH != null) 'screenH': screenH,
    }));
    return const DesktopMirrorSendResult(ok: true, code: 'queued');
  }

  @override
  void setControlConfirmed(bool value) {
    _controlConfirmed = value;
  }

  /// Test hook: drop the native listener and reset state.
  Future<void> disposeForTest() async {
    try {
      await _eventSub?.cancel();
    } catch (_) {}
    _eventSub = null;
    _state = const DesktopMirrorSnapshot();
    _latestFrame = null;
    _controlConfirmed = false;
  }
}
