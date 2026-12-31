// F-09 跨网中转房间（Relay）手机客户端。
//
// 与 Node 端 `core/runtime/node/backend/src/services/crossPlatform/relay/relayProtocol.js`
// 同形：deviceId|ts 设备签名 → auth/auth:ok → register/register:ok →
// send/deliver/ack。无共享房间 token、无 URL token；wss 走内置指纹 pin
// （pinMatchesFingerprint，fail-closed），ws 只允许显式 allowInsecure 的
// 反代/测试场景。socket 与 signer 均可注入，便于纯 Dart 测试。
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:web_socket_channel/io.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

import 'package:khy_os_client/core/services/bridge_link_tls.dart';

abstract final class RelayFrames {
  static const String auth = 'auth';
  static const String authOk = 'auth:ok';
  static const String authError = 'auth:error';
  static const String register = 'register';
  static const String registerOk = 'register:ok';
  static const String send = 'send';
  static const String deliver = 'deliver';
  static const String ack = 'ack';
  static const String ping = 'ping';
  static const String pong = 'pong';
  static const String error = 'error';
}

abstract final class RelayErrorCodes {
  static const String invalidJson = 'INVALID_JSON';
  static const String invalidFrame = 'INVALID_FRAME';
  static const String unauthenticated = 'UNAUTHENTICATED';
  static const String roomMismatch = 'ROOM_MISMATCH';
  static const String targetNotFound = 'TARGET_NOT_FOUND';
  static const String queueFull = 'QUEUE_FULL';
  static const String payloadTooLarge = 'PAYLOAD_TOO_LARGE';
  static const String rateLimited = 'RATE_LIMITED';
  static const String authRejected = 'AUTH_REJECTED';
  static const String tokenAuthDisabled = 'token_auth_disabled';
  static const String notReady = 'NOT_READY';
  static const String ackTimeout = 'ACK_TIMEOUT';
  static const String readyTimeout = 'READY_TIMEOUT';
  static const String disconnected = 'DISCONNECTED';
  static const String clientClosed = 'CLIENT_CLOSED';
}

abstract final class RelayProtocol {
  static const int protocolVersion = 1;

  /// Mirrors `RELAY_PORT` in `constants/serviceDefaults.js` (env `KHY_RELAY_PORT`).
  static const int defaultPort = 8795;

  static final RegExp _roomPattern = RegExp(r'^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$');
  static final RegExp _msgIdPattern = RegExp(r'^[^\x00-\x1f\x7f]{1,128}$');

  static String authSigningPayload(String deviceId, Object ts) => '$deviceId|$ts';

  static bool isValidRoom(String room) => _roomPattern.hasMatch(room);

  static bool isValidMsgId(String msgId) => _msgIdPattern.hasMatch(msgId);

  /// Re-exported pin check so relay UI/tests use the same fail-closed rule as
  /// device-link (`bridge_link_tls.dart`).
  static bool matchesPinnedFingerprint(String? observed, {String pinned = kPcLinkCertSha256}) =>
      pinMatchesFingerprint(observed, pinned: pinned);

  static bool isValidDeliver(Map<String, dynamic> frame) {
    final seq = frame['seq'];
    final msgId = frame['msg_id'];
    final from = frame['fromDeviceId'];
    final to = frame['toDeviceId'];
    return frame['type'] == RelayFrames.deliver &&
        seq is int &&
        seq >= 1 &&
        msgId is String &&
        isValidMsgId(msgId) &&
        from is String &&
        from.isNotEmpty &&
        to is String &&
        to.isNotEmpty &&
        frame['room'] is String &&
        isValidRoom(frame['room'] as String);
  }
}

class RelayError implements Exception {
  const RelayError(this.code, this.message, {this.atMs = 0});

  final String code;
  final String message;
  final int atMs;

  @override
  String toString() => 'RelayError($code): $message';
}

class RelayState {
  const RelayState({
    required this.phase,
    required this.connected,
    required this.authed,
    required this.registered,
    required this.reconnectCount,
    required this.lastPongMs,
    required this.serverSeq,
    required this.pending,
    this.authCode = '',
    this.lastErrorCode = '',
    this.lastErrorMessage = '',
    this.deviceId = '',
    this.room = '',
    this.certFp = '',
    this.pinMatch,
    this.lastAckMsgId = '',
  });

  /// idle / connecting / authenticating / registering / ready / reconnecting /
  /// rejected / disconnected / closed.
  final String phase;

  /// Back-compat alias for callers that read `state.state`.
  String get state => phase;

  final bool connected;
  final bool authed;
  final bool registered;
  final int reconnectCount;
  final int lastPongMs;
  final int serverSeq;
  final int pending;
  final String authCode;
  final String lastErrorCode;
  final String lastErrorMessage;
  final String deviceId;
  final String room;
  final String certFp;
  final bool? pinMatch;
  final String lastAckMsgId;

  bool get ready => phase == 'ready';

  @override
  String toString() =>
      'RelayState(phase=$phase, authed=$authed, registered=$registered, '
      'reconnect=$reconnectCount, pending=$pending, authCode=$authCode)';
}

/// Minimal socket surface so tests can inject a fake without a real network.
abstract class RelaySocket {
  Future<void> get ready;
  Stream<dynamic> get stream;
  void send(String data);
  Future<void> close();
}

typedef RelaySocketConnector = Future<RelaySocket> Function(
  Uri uri, {
  required String pinnedFingerprint,
  required bool allowInsecure,
  required void Function(String fingerprint) onServerFingerprint,
});

typedef RelaySigner = FutureOr<String> Function(String payload);

class _WebSocketRelaySocket implements RelaySocket {
  _WebSocketRelaySocket(this._channel) : _ready = _channel.ready;

  final WebSocketChannel _channel;
  final Future<void> _ready;

  @override
  Future<void> get ready => _ready;

  @override
  Stream<dynamic> get stream => _channel.stream;

  @override
  void send(String data) {
    _channel.sink.add(data);
  }

  @override
  Future<void> close() async {
    try {
      await _channel.sink.close().timeout(const Duration(seconds: 2));
    } catch (_) {
      // 对端已死时 close 可能永不返回，由上层超时兜底。
    }
  }
}

Future<RelaySocket> _defaultRelaySocketConnector(
  Uri uri, {
  required String pinnedFingerprint,
  required bool allowInsecure,
  required void Function(String fingerprint) onServerFingerprint,
}) async {
  if (uri.scheme == 'wss') {
    // 与 bridge_link_tls.dart 同一套自签证书 pin 规则：只认指纹，系统 CA 链
    // 结论不参与；指纹不符返回 false 即拒绝握手（fail-closed）。
    final client = HttpClient()
      ..badCertificateCallback = (cert, host, port) {
        final observed = certFingerprintOf(cert);
        onServerFingerprint(observed);
        return pinMatchesFingerprint(observed, pinned: pinnedFingerprint);
      };
    return _WebSocketRelaySocket(IOWebSocketChannel.connect(
      uri,
      customClient: client,
      connectTimeout: const Duration(seconds: 10),
    ));
  }
  if (!allowInsecure) {
    throw StateError('中转禁止默认明文 ws：请使用 wss://，或显式 allowInsecure:true（仅反代/本地测试）');
  }
  return _WebSocketRelaySocket(WebSocketChannel.connect(uri));
}

class _PendingSend {
  _PendingSend({required this.completer, required this.timer});

  final Completer<Map<String, dynamic>> completer;
  final Timer timer;
}

class RelayClient {
  RelayClient({
    required Uri endpoint,
    required this.deviceId,
    required String publicKey,
    required this.room,
    required this.signer,
    this.pinnedFingerprint = kPcLinkCertSha256,
    this.allowInsecure = false,
    RelaySocketConnector? socketConnector,
    this.autoReconnect = true,
    this.reconnectBase = const Duration(seconds: 1),
    this.reconnectMax = const Duration(seconds: 30),
    this.connectTimeout = const Duration(seconds: 10),
    this.authTimeout = const Duration(seconds: 10),
    this.registerTimeout = const Duration(seconds: 10),
    this.heartbeatInterval = const Duration(seconds: 15),
    this.pongWindow = const Duration(seconds: 45),
    this.sendAckTimeout = const Duration(seconds: 10),
    int Function()? nowMs,
    this.onDeliver,
    this.onState,
    this.onError,
    bool autoStart = false,
  })  : endpoint = _validateEndpoint(endpoint, allowInsecure),
        _publicKey = publicKey.trim(),
        _connector = socketConnector ?? _defaultRelaySocketConnector,
        _nowMs = nowMs ?? (() => DateTime.now().millisecondsSinceEpoch) {
    if (deviceId.trim().isEmpty) {
      throw ArgumentError('relay 需要 deviceId');
    }
    if (_publicKey.isEmpty) {
      throw ArgumentError('relay 需要 publicKey（SPKI base64）');
    }
    if (!RelayProtocol.isValidRoom(room)) {
      throw ArgumentError('relay 需要合法房间 room（字母数字 . _ : -，1-64 字符）');
    }
    if (autoStart) {
      start();
    }
  }

  static Uri _validateEndpoint(Uri uri, bool allowInsecure) {
    if (uri.scheme != 'wss' && uri.scheme != 'ws') {
      throw ArgumentError('relay endpoint 只支持 wss:// 或 ws://');
    }
    if (uri.scheme == 'ws' && !allowInsecure) {
      throw ArgumentError('禁止默认明文 ws 中转：请使用 wss://，或显式 allowInsecure:true');
    }
    return uri;
  }

  final Uri endpoint;
  final String deviceId;
  final String room;
  final String _publicKey;
  final RelaySigner signer;
  final RelaySocketConnector _connector;
  final int Function() _nowMs;
  final FutureOr<void> Function(Map<String, dynamic> frame)? onDeliver;
  final FutureOr<void> Function(RelayState state)? onState;
  final FutureOr<void> Function(RelayError error)? onError;

  final String pinnedFingerprint;
  final bool allowInsecure;
  final bool autoReconnect;
  final Duration reconnectBase;
  final Duration reconnectMax;
  final Duration connectTimeout;
  final Duration authTimeout;
  final Duration registerTimeout;
  final Duration heartbeatInterval;
  final Duration pongWindow;
  final Duration sendAckTimeout;

  final StreamController<RelayState> _stateController = StreamController<RelayState>.broadcast();
  final StreamController<Map<String, dynamic>> _deliverController =
      StreamController<Map<String, dynamic>>.broadcast();
  final StreamController<Map<String, dynamic>> _ackController =
      StreamController<Map<String, dynamic>>.broadcast();
  final StreamController<RelayError> _errorController = StreamController<RelayError>.broadcast();

  Stream<RelayState> get relayState => _stateController.stream;
  Stream<Map<String, dynamic>> get delivers => _deliverController.stream;
  Stream<Map<String, dynamic>> get acks => _ackController.stream;
  Stream<RelayError> get errors => _errorController.stream;

  bool _running = false;
  bool _connected = false;
  bool _authed = false;
  bool _registered = false;
  String _phase = 'idle';
  String _authCode = '';
  String _lastErrorCode = '';
  String _lastErrorMessage = '';
  int _reconnectCount = 0;
  int _lastPongMs = 0;
  int _lastInboundMs = 0;
  int _lastTs = 0;
  int _serverSeq = 0;
  int _pendingCount = 0;
  String _lastAckMsgId = '';
  String _certFp = '';
  bool? _pinMatch;

  RelaySocket? _socket;
  StreamSubscription<dynamic>? _subscription;
  Completer<void>? _connDone;
  int _attempt = 0;
  Timer? _authTimer;
  Timer? _registerTimer;
  Timer? _heartbeatTimer;
  Timer? _reconnectTimer;
  Completer<void>? _wake;
  Future<void>? _loopFuture;

  Duration _backoff = Duration.zero;
  bool _started = false;

  int _msgSeq = 0;
  Future<void> _deliverChain = Future<void>.value();
  final Map<String, _PendingSend> _pendingSends = <String, _PendingSend>{};
  final Map<String, int> _seenMsgIds = <String, int>{};
  static const int _seenMsgLimit = 4096;
  static const int _seenMsgTtlMs = 10 * 60 * 1000;

  RelayState get currentState => _stateSnapshot();

  RelayState _stateSnapshot() => RelayState(
        phase: _phase,
        connected: _connected,
        authed: _authed,
        registered: _registered,
        reconnectCount: _reconnectCount,
        lastPongMs: _lastPongMs,
        serverSeq: _serverSeq,
        pending: _pendingCount,
        authCode: _authCode,
        lastErrorCode: _lastErrorCode,
        lastErrorMessage: _lastErrorMessage,
        deviceId: deviceId,
        room: room,
        certFp: _certFp,
        pinMatch: _pinMatch,
        lastAckMsgId: _lastAckMsgId,
      );

  void _emitState() {
    final snap = _stateSnapshot();
    if (!_stateController.isClosed) _stateController.add(snap);
    final cb = onState;
    if (cb != null) {
      try {
        final result = cb(snap);
        if (result is Future) {
          unawaited(result.catchError((Object _) {}));
        }
      } catch (_) {
        // 监听方异常不得打断重连循环。
      }
    }
  }

  void _setError(String code, String message) {
    final err = RelayError(code, message, atMs: _nowMs());
    _lastErrorCode = code;
    _lastErrorMessage = message;
    if (!_errorController.isClosed) _errorController.add(err);
    final cb = onError;
    if (cb != null) {
      try {
        final result = cb(err);
        if (result is Future) {
          unawaited(result.catchError((Object _) {}));
        }
      } catch (_) {}
    }
    _emitState();
  }

  /// 幂等启动。显式调用（或构造时 autoStart:true）。
  void start() {
    if (_running) return;
    if (_phase == 'rejected' || _phase == 'closed') return;
    _running = true;
    _started = true;
    _backoff = reconnectBase;
    _phase = 'connecting';
    _emitState();
    _loopFuture = _loop();
  }

  /// 事件驱动的立即重连：正在退避等待时提前结束等待。
  void reconnectNow() {
    if (_phase == 'rejected' || _phase == 'closed') return;
    final wake = _wake;
    if (wake != null && !wake.isCompleted) {
      wake.complete();
      return;
    }
    if (!_running) start();
  }

  Future<void> _loop() async {
    while (_running) {
      await _runOneConnection();
      if (!_running) break;
      if (_phase == 'rejected' || !autoReconnect) break;
      _phase = 'reconnecting';
      _emitState();
      final delay = _backoff;
      final doubled = _backoff.inMilliseconds * 2;
      _backoff = Duration(
        milliseconds: doubled > reconnectMax.inMilliseconds ? reconnectMax.inMilliseconds : doubled,
      );
      await _sleep(delay);
      if (!_running) break;
      _reconnectCount += 1;
    }
    if (_running && _phase != 'rejected') {
      _running = false;
      _phase = 'disconnected';
      _emitState();
    }
  }

  Future<void> _sleep(Duration delay) async {
    if (delay <= Duration.zero) return;
    final wake = Completer<void>();
    _wake = wake;
    _reconnectTimer = Timer(delay, () {
      if (!wake.isCompleted) wake.complete();
    });
    try {
      await wake.future;
    } finally {
      _reconnectTimer?.cancel();
      _reconnectTimer = null;
      if (identical(_wake, wake)) _wake = null;
    }
  }

  Future<void> _runOneConnection() async {
    final attempt = ++_attempt;
    final done = Completer<void>();
    _connDone = done;
    _phase = 'connecting';
    _connected = false;
    _authed = false;
    _registered = false;
    _emitState();

    RelaySocket? socket;
    try {
      socket = await _connector(
        endpoint,
        pinnedFingerprint: pinnedFingerprint,
        allowInsecure: allowInsecure,
        onServerFingerprint: (fp) {
          _certFp = fp;
          _pinMatch = pinMatchesFingerprint(fp, pinned: pinnedFingerprint);
          if (_pinMatch != true) {
            _setError('CERT_PIN_MISMATCH', '中转证书指纹与内置 pin 不一致：已拒绝握手，请同步两端 pin 后重试');
          }
        },
      ).timeout(connectTimeout);
      if (!_running || attempt != _attempt) {
        unawaited(socket.close());
        if (!done.isCompleted) done.complete();
        return;
      }
      _socket = socket;
      _subscription = socket.stream.listen(
        (dynamic frame) => _onIncoming(attempt, frame),
        onDone: () => _closeAttempt(attempt, closeSocket: false),
        onError: (Object err) {
          if (attempt == _attempt) {
            _setError('SOCKET_ERROR', '中转连接 $endpoint 出错：$err');
            _closeAttempt(attempt, closeSocket: false);
          }
        },
        cancelOnError: true,
      );
      await socket.ready.timeout(connectTimeout);
      if (!_running || attempt != _attempt) {
        _closeAttempt(attempt, closeSocket: true);
        return;
      }
      _connected = true;
      _phase = 'authenticating';
      _emitState();
      _authTimer?.cancel();
      _authTimer = Timer(authTimeout, () {
        if (attempt != _attempt || _authed || _phase != 'authenticating') return;
        _setError(
          'AUTH_TIMEOUT',
          '中转 $endpoint 鉴权超时：${authTimeout.inSeconds}s 内未收到 auth:ok，正在重连',
        );
        unawaited(_abortAttempt(attempt));
      });
      unawaited(_sendAuth(attempt));
    } catch (err) {
      if (attempt == _attempt) {
        _setError('CONNECT_FAILED', '连接中转 $endpoint 失败：$err');
        _closeAttempt(attempt, closeSocket: true);
      }
    }
    await done.future;
  }

  Future<void> _sendAuth(int attempt) async {
    try {
      final ts = _nowMs() > _lastTs ? _nowMs() : _lastTs + 1;
      _lastTs = ts;
      final payload = RelayProtocol.authSigningPayload(deviceId, ts);
      final sig = (await signer(payload)).trim();
      if (sig.isEmpty) throw StateError('signer 返回空签名');
      if (attempt != _attempt || _socket == null || _phase != 'authenticating') return;
      _sendFrame({
        'type': RelayFrames.auth,
        'protocol': RelayProtocol.protocolVersion,
        'deviceId': deviceId,
        'publicKey': _publicKey,
        'room': room,
        'ts': ts,
        'sig': sig,
        'platform': 'android',
        'deviceName': '',
      });
    } catch (err) {
      if (attempt != _attempt) return;
      _phase = 'rejected';
      _authCode = 'sign_failed';
      _setError('SIGNER_FAILED', '生成设备签名失败：$err');
      unawaited(_abortAttempt(attempt));
    }
  }

  void _onIncoming(int attempt, dynamic data) {
    if (attempt != _attempt) return;
    if (data is! String) return;
    Map<String, dynamic> msg;
    try {
      final decoded = jsonDecode(data);
      if (decoded is! Map) {
        _setError('INVALID_FRAME', '中转发来非对象帧，继续等待合法帧');
        return;
      }
      msg = Map<String, dynamic>.from(decoded);
    } catch (_) {
      _setError('INVALID_JSON', '中转发来无法解析的 JSON 帧');
      return;
    }
    _lastInboundMs = _nowMs();
    final type = msg['type']?.toString() ?? '';
    switch (type) {
      case RelayFrames.pong:
        _lastPongMs = _nowMs();
        return;
      case RelayFrames.authOk:
        _handleAuthOk(attempt, msg);
        return;
      case RelayFrames.authError:
        _handleAuthError(attempt, msg);
        return;
      case RelayFrames.registerOk:
        _handleRegisterOk(msg);
        return;
      case RelayFrames.deliver:
        _deliverChain = _deliverChain.then((_) => _handleDeliver(msg)).catchError((Object err) {
          _setError('DELIVER_CHAIN_FAILED', '处理入站投递链异常：$err');
        });
        return;
      case RelayFrames.ack:
        _handleServerAck(msg);
        return;
      case RelayFrames.error:
        _handleServerError(msg);
        return;
      default:
        return;
    }
  }

  void _handleAuthOk(int attempt, Map<String, dynamic> msg) {
    _authTimer?.cancel();
    _authTimer = null;
    _authed = true;
    _authCode = '';
    _phase = 'registering';
    _emitState();
    _sendFrame({
      'type': RelayFrames.register,
      'protocol': RelayProtocol.protocolVersion,
      'deviceId': deviceId,
      'room': room,
    });
    _registerTimer?.cancel();
    _registerTimer = Timer(registerTimeout, () {
      if (attempt != _attempt || _registered) return;
      _setError(
        'REGISTER_TIMEOUT',
        '中转注册超时：${registerTimeout.inSeconds}s 内未收到 register:ok，正在重连',
      );
      unawaited(_abortAttempt(attempt));
    });
  }

  void _handleAuthError(int attempt, Map<String, dynamic> msg) {
    _authTimer?.cancel();
    _authTimer = null;
    _authed = false;
    _authCode = msg['code']?.toString() ?? 'auth_rejected';
    _phase = 'rejected';
    _setError('AUTH_REJECTED', '中转鉴权被拒（$_authCode）：请检查设备登记与时钟后重试');
    unawaited(_abortAttempt(attempt));
  }

  void _handleRegisterOk(Map<String, dynamic> msg) {
    _registerTimer?.cancel();
    _registerTimer = null;
    _registered = true;
    final seq = msg['seq'];
    if (seq is int) _serverSeq = seq;
    final pending = msg['pending'];
    if (pending is int) _pendingCount = pending;
    _phase = 'ready';
    _backoff = reconnectBase;
    _lastInboundMs = _nowMs();
    _startHeartbeat();
    _emitState();
  }

  void _startHeartbeat() {
    _heartbeatTimer?.cancel();
    final attempt = _attempt;
    _heartbeatTimer = Timer.periodic(heartbeatInterval, (_) {
      if (attempt != _attempt || _socket == null || _phase != 'ready') return;
      final at = _nowMs();
      if (at - _lastInboundMs > pongWindow.inMilliseconds) {
        _setError(
          'PONG_TIMEOUT',
          '中转 $endpoint 心跳超时：${pongWindow.inSeconds}s 内未收到任何入站帧，正在重连',
        );
        unawaited(_abortAttempt(attempt));
        return;
      }
      _sendFrame({'type': RelayFrames.ping, 'ts': at});
    });
  }

  void _handleServerAck(Map<String, dynamic> msg) {
    final msgId = msg['msg_id']?.toString() ?? '';
    if (msgId.isEmpty) return;
    _lastAckMsgId = msgId;
    final pending = _pendingSends.remove(msgId);
    if (pending != null) {
      pending.timer.cancel();
      if (!pending.completer.isCompleted) pending.completer.complete(msg);
      _pendingCount = _pendingSends.length;
    }
    if (!_ackController.isClosed) _ackController.add(msg);
    _emitState();
  }

  void _handleServerError(Map<String, dynamic> msg) {
    final code = msg['code']?.toString() ?? 'INTERNAL';
    final message = msg['message']?.toString() ?? '中转返回错误';
    final replyTo = (msg['reply_to'] ?? msg['msg_id'])?.toString() ?? '';
    _setError(code, message);
    if (replyTo.isNotEmpty) {
      final pending = _pendingSends.remove(replyTo);
      if (pending != null) {
        pending.timer.cancel();
        _pendingCount = _pendingSends.length;
        if (!pending.completer.isCompleted) {
          pending.completer.completeError(RelayError(code, '$message（msg_id=$replyTo）', atMs: _nowMs()));
        }
      }
    }
    if (code == RelayErrorCodes.unauthenticated || code == RelayErrorCodes.roomMismatch) {
      unawaited(_abortAttempt(_attempt));
    }
  }

  void _pruneSeenMsgIds() {
    final cutoff = _nowMs() - _seenMsgTtlMs;
    final stale = <String>[];
    for (final entry in _seenMsgIds.entries) {
      if (entry.value >= cutoff && _seenMsgIds.length <= _seenMsgLimit) break;
      stale.add(entry.key);
    }
    for (final id in stale) {
      _seenMsgIds.remove(id);
    }
  }

  Future<void> _handleDeliver(Map<String, dynamic> frame) async {
    if (!RelayProtocol.isValidDeliver(frame)) {
      _setError('INVALID_DELIVER', '入站 deliver 帧校验失败：缺少 seq/msg_id/fromDeviceId/toDeviceId');
      return;
    }
    final msgId = frame['msg_id'] as String;
    final seq = frame['seq'] as int;
    _pruneSeenMsgIds();
    if (_seenMsgIds.containsKey(msgId)) {
      // 重复投递：再回一次 ack 让中转删队列，但不再交给上层。
      _sendAck(msgId, seq);
      return;
    }
    _seenMsgIds[msgId] = _nowMs();
    try {
      final cb = onDeliver;
      if (cb != null) await cb(frame);
      if (!_deliverController.isClosed) _deliverController.add(Map<String, dynamic>.from(frame));
    } catch (err) {
      _seenMsgIds.remove(msgId);
      _setError('DELIVER_HANDLER_FAILED', '处理入站消息 $msgId 失败，未回 ack（重连后会重投）：$err');
      return;
    }
    _sendAck(msgId, seq);
  }

  void _sendAck(String msgId, int seq) {
    _sendFrame({
      'type': RelayFrames.ack,
      'msg_id': msgId,
      'seq': seq,
      'room': room,
      'deviceId': deviceId,
    });
  }

  bool _sendFrame(Map<String, dynamic> frame) {
    final socket = _socket;
    if (socket == null) return false;
    try {
      socket.send(jsonEncode(frame));
      return true;
    } catch (_) {
      return false;
    }
  }

  /// 公共入口：发送一条原始帧（集成/透传用途；普通发送用 [send]）。
  bool sendFrame(Map<String, dynamic> frame) => _sendFrame(frame);

  /// 发送到目标 deviceId，返回服务端 `ack` 帧（status: delivered/queued/acked）。
  Future<Map<String, dynamic>> send(
    String toDeviceId,
    Object? payload, {
    String? msgId,
    Duration? timeout,
    String? delivery,
    int? ttlMs,
    int? priority,
    String? coalesceKey,
  }) {
    final target = toDeviceId.trim();
    if (_phase != 'ready' || _socket == null) {
      return Future<Map<String, dynamic>>.error(
        RelayError(
          RelayErrorCodes.notReady,
          '中转 $endpoint 尚未就绪（当前状态 $_phase）：请等待 auth:ok 与 register:ok 后重试',
          atMs: _nowMs(),
        ),
      );
    }
    if (target.isEmpty) {
      return Future<Map<String, dynamic>>.error(
        RelayError(RelayErrorCodes.invalidFrame, 'send 需要目标 toDeviceId', atMs: _nowMs()),
      );
    }
    final id = msgId ?? 'r-${DateTime.now().microsecondsSinceEpoch}-${_msgSeq++}';
    if (!RelayProtocol.isValidMsgId(id)) {
      return Future<Map<String, dynamic>>.error(
        RelayError(RelayErrorCodes.invalidFrame, 'msg_id 需为 1-128 字符且不含控制字符', atMs: _nowMs()),
      );
    }
    if (_pendingSends.containsKey(id)) {
      return Future<Map<String, dynamic>>.error(
        RelayError(
          RelayErrorCodes.invalidFrame,
          'msg_id $id 已有等待 ack 的请求：请等待原 ack 或更换 msg_id',
          atMs: _nowMs(),
        ),
      );
    }
    final completer = Completer<Map<String, dynamic>>();
    final ackTimeout = timeout ?? (delivery == 'live' ? const Duration(milliseconds: 1500) : sendAckTimeout);
    final timer = Timer(ackTimeout, () {
      final pending = _pendingSends.remove(id);
      if (pending == null) return;
      _pendingCount = _pendingSends.length;
      if (!pending.completer.isCompleted) {
        pending.completer.completeError(
          RelayError(
            RelayErrorCodes.ackTimeout,
            '发送到 $target 的 msg_id=$id 在 ${ackTimeout.inMilliseconds}ms 内未收到 ack：消息可能已入队，可用同一 msg_id 重试',
            atMs: _nowMs(),
          ),
        );
      }
    });
    _pendingSends[id] = _PendingSend(completer: completer, timer: timer);
    _pendingCount = _pendingSends.length;
    final ok = _sendFrame({
      'type': RelayFrames.send,
      'protocol': RelayProtocol.protocolVersion,
      'room': room,
      'toDeviceId': target,
      'payload': payload,
      'msg_id': id,
      'delivery': delivery == 'live' ? 'live' : 'reliable',
      if (ttlMs != null) 'ttl_ms': ttlMs,
      if (priority != null) 'priority': priority,
      if (coalesceKey != null && coalesceKey.isNotEmpty) 'coalesce_key': coalesceKey,
    });
    if (!ok) {
      _pendingSends.remove(id);
      timer.cancel();
      _pendingCount = _pendingSends.length;
      if (!completer.isCompleted) {
        completer.completeError(
          RelayError(RelayErrorCodes.disconnected, '发送 send 帧失败：中转连接当前不可用', atMs: _nowMs()),
        );
      }
    }
    return completer.future;
  }

  Future<RelayState> waitReady({Duration timeout = const Duration(seconds: 10)}) {
    if (_phase == 'ready') return Future<RelayState>.value(_stateSnapshot());
    if (_phase == 'rejected') {
      return Future<RelayState>.error(
        RelayError(
          RelayErrorCodes.authRejected,
          _lastErrorMessage.isNotEmpty ? _lastErrorMessage : '中转鉴权被拒绝',
          atMs: _nowMs(),
        ),
      );
    }
    if (_phase == 'closed' || _phase == 'disconnected') {
      return Future<RelayState>.error(
        RelayError(RelayErrorCodes.clientClosed, '中转客户端已关闭或断开：$endpoint', atMs: _nowMs()),
      );
    }
    final completer = Completer<RelayState>();
    late StreamSubscription<RelayState> sub;
    Timer? timer;
    void done() {
      timer?.cancel();
      sub.cancel();
    }
    sub = relayState.listen((state) {
      if (state.phase == 'ready') {
        done();
        if (!completer.isCompleted) completer.complete(state);
      } else if (state.phase == 'rejected') {
        done();
        if (!completer.isCompleted) {
          completer.completeError(RelayError(
            RelayErrorCodes.authRejected,
            state.lastErrorMessage.isNotEmpty ? state.lastErrorMessage : '中转鉴权被拒绝',
            atMs: _nowMs(),
          ));
        }
      } else if (state.phase == 'closed' || state.phase == 'disconnected') {
        done();
        if (!completer.isCompleted) {
          completer.completeError(RelayError(
            RelayErrorCodes.clientClosed,
            '中转客户端已关闭或断开：$endpoint',
            atMs: _nowMs(),
          ));
        }
      }
    });
    timer = Timer(timeout, () {
      done();
      if (!completer.isCompleted) {
        completer.completeError(RelayError(
          RelayErrorCodes.readyTimeout,
          '等待中转 $endpoint 就绪超时：请检查网络与设备登记状态后重试',
          atMs: _nowMs(),
        ));
      }
    });
    if (!_running && !_started) start();
    return completer.future;
  }

  void _failPendingSends(String code, String message) {
    final entries = _pendingSends.values.toList();
    _pendingSends.clear();
    _pendingCount = 0;
    for (final pending in entries) {
      pending.timer.cancel();
      if (!pending.completer.isCompleted) {
        pending.completer.completeError(RelayError(code, message, atMs: _nowMs()));
      }
    }
  }

  void _cancelConnTimers() {
    _authTimer?.cancel();
    _authTimer = null;
    _registerTimer?.cancel();
    _registerTimer = null;
    _heartbeatTimer?.cancel();
    _heartbeatTimer = null;
  }

  void _closeAttempt(int attempt, {required bool closeSocket}) {
    if (attempt != _attempt) return;
    if (_connDone == null) return;
    final done = _connDone!;
    _connDone = null;
    final socket = _socket;
    _socket = null;
    final sub = _subscription;
    _subscription = null;
    unawaited(sub?.cancel());
    if (closeSocket && socket != null) {
      unawaited(socket.close().catchError((Object _) {}));
    }
    _cancelConnTimers();
    _connected = false;
    _authed = false;
    _registered = false;
    _failPendingSends(
      RelayErrorCodes.disconnected,
      '中转连接已断开：消息可能已入队，请用同一 msg_id 重试以幂等补发',
    );
    if (!done.isCompleted) done.complete();
  }

  Future<void> _abortAttempt(int attempt) async {
    if (attempt != _attempt) return;
    final socket = _socket;
    _closeAttempt(attempt, closeSocket: false);
    if (socket != null) {
      try {
        await socket.close().timeout(const Duration(seconds: 2));
      } catch (_) {}
    }
  }

  /// 关闭客户端并停止重连；可等待连接收尾。
  Future<void> close() async {
    if (_phase == 'closed') return;
    _running = false;
    _phase = 'closed';
    _cancelConnTimers();
    _reconnectTimer?.cancel();
    _reconnectTimer = null;
    final wake = _wake;
    if (wake != null && !wake.isCompleted) wake.complete();
    final socket = _socket;
    final sub = _subscription;
    _socket = null;
    _subscription = null;
    _connected = false;
    _authed = false;
    _registered = false;
    _failPendingSends(RelayErrorCodes.clientClosed, '中转客户端已关闭，未完成的消息请稍后用同一 msg_id 重试');
    _emitState();
    unawaited(sub?.cancel());
    if (socket != null) {
      try {
        await socket.close().timeout(const Duration(seconds: 2));
      } catch (_) {}
    }
    final loop = _loopFuture;
    if (loop != null) {
      try {
        await loop.timeout(const Duration(seconds: 2));
      } catch (_) {}
    }
    final done = _connDone;
    if (done != null && !done.isCompleted) done.complete();
  }

  /// 关闭并释放内部 stream controller（之后实例不可复用）。
  Future<void> dispose() async {
    await close();
    await _stateController.close();
    await _deliverController.close();
    await _ackController.close();
    await _errorController.close();
  }
}
