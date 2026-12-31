// F-09 transport adapters for BridgeLink: direct WSS and self-hosted relay.
//
// Both expose the same minimal surface BridgeLink needs (ready / stream / sink /
// supportsBinary) so the reconnect loop, handshake and frame dispatch stay
// identical regardless of which path carried the frames.
import 'dart:async';
import 'dart:convert';

import 'package:web_socket_channel/web_socket_channel.dart';

import 'package:khy_os_client/core/services/bridge_link_tls.dart';
import 'package:khy_os_client/core/services/device_link_protocol.dart';
import 'package:khy_os_client/core/services/relay_client.dart';

abstract class LinkSink {
  void add(dynamic data);
  Future<void> close();
}

abstract class LinkTransport {
  Future<void> get ready;
  Stream<dynamic> get stream;
  LinkSink get sink;
  bool get supportsBinary;
}

class _DirectLinkSink implements LinkSink {
  _DirectLinkSink(this._sink);

  final WebSocketSink _sink;

  @override
  void add(dynamic data) => _sink.add(data);

  @override
  Future<void> close() => _sink.close();
}

class DirectLinkTransport implements LinkTransport {
  DirectLinkTransport(this._channel);

  final WebSocketChannel _channel;

  @override
  Future<void> get ready => _channel.ready;

  @override
  Stream<dynamic> get stream => _channel.stream;

  @override
  LinkSink get sink => _DirectLinkSink(_channel.sink);

  @override
  bool get supportsBinary => true;
}

class _RelayLinkSink implements LinkSink {
  _RelayLinkSink(this._transport);

  final RelayLinkTransport _transport;

  @override
  void add(dynamic data) => _transport._send(data);

  @override
  Future<void> close() => _transport.close();
}

class RelayLinkTransport implements LinkTransport {
  RelayLinkTransport({
    required Uri endpoint,
    required String deviceId,
    required String publicKey,
    required String room,
    required this.peerDeviceId,
    required FutureOr<String> Function(String payload) signer,
    String pinnedFingerprint = kPcLinkCertSha256,
    bool allowInsecure = false,
    RelaySocketConnector? socketConnector,
    this.onServerFingerprint,
  }) : _pinnedFingerprint = pinnedFingerprint {
    _client = RelayClient(
      endpoint: endpoint,
      deviceId: deviceId,
      publicKey: publicKey,
      room: room,
      signer: signer,
      pinnedFingerprint: pinnedFingerprint,
      allowInsecure: allowInsecure,
      socketConnector: socketConnector,
      onDeliver: _onDeliver,
      onState: _onState,
    );
    _readyFuture = _waitReady();
  }

  final String peerDeviceId;
  final String _pinnedFingerprint;
  final void Function(String fingerprint)? onServerFingerprint;

  late final RelayClient _client;
  late final Future<void> _readyFuture;
  final _controller = StreamController<dynamic>.broadcast();
  final List<Object?> _pending = [];
  bool _ready = false;
  bool _closed = false;
  String _certFp = '';

  RelayClient get client => _client;

  @override
  Future<void> get ready => _readyFuture;

  @override
  Stream<dynamic> get stream => _controller.stream;

  @override
  LinkSink get sink => _RelayLinkSink(this);

  @override
  bool get supportsBinary => false;

  Future<void> _waitReady() async {
    final state = await _client.waitReady(timeout: const Duration(seconds: 12));
    if (state.certFp.isNotEmpty) {
      _certFp = state.certFp;
      onServerFingerprint?.call(state.certFp);
    }
    if (_closed) return;
    _ready = true;
    final queued = List<Object?>.from(_pending);
    _pending.clear();
    for (final payload in queued) {
      _dispatchSend(payload);
    }
  }

  void _onState(RelayState state) {
    if (state.certFp.isNotEmpty && state.certFp != _certFp) {
      _certFp = state.certFp;
      onServerFingerprint?.call(state.certFp);
    }
  }

  void _onDeliver(Map<String, dynamic> frame) {
    final from = (frame['fromDeviceId'] ?? '').toString().trim().toLowerCase();
    if (from != peerDeviceId.trim().toLowerCase()) return;
    final payload = frame['payload'];
    String? text;
    if (payload is String) {
      text = payload;
    } else if (payload != null) {
      try {
        text = jsonEncode(payload);
      } catch (_) {
        return;
      }
    }
    if (text == null || text.isEmpty || _closed) return;
    _controller.add(text);
  }

  void _send(dynamic data) {
    if (_closed || data is! String) return;
    Object? payload;
    try {
      payload = jsonDecode(data);
    } catch (_) {
      payload = data;
    }
    if (!_ready) {
      _pending.add(payload);
      return;
    }
    _dispatchSend(payload);
  }

  void _dispatchSend(Object? payload) {
    if (_closed) return;
    final map = payload is Map ? payload : const <String, Object?>{};
    final type = map['type']?.toString() ?? '';
    final sessionId = (map['session_id'] ?? map['sessionId'] ?? '').toString();
    final live = type == DeviceLinkFrames.desktopFrame
        || type == DeviceLinkFrames.desktopFrameAck
        || type == DeviceLinkFrames.desktopState
        || type == DeviceLinkFrames.desktopInputAck
        || (type == DeviceLinkFrames.desktopInput && map['kind'] == 'move' && map['mode'] == 'relative');
    unawaited(_client.send(
      peerDeviceId,
      payload,
      delivery: live ? 'live' : 'reliable',
      ttlMs: live ? 1500 : 5000,
      priority: live ? 0 : 9,
      coalesceKey: live && sessionId.isNotEmpty ? '$type:$sessionId' : null,
    ).then<void>((_) {}, onError: (Object _) {}));
  }

  Future<void> close() async {
    if (_closed) return;
    _closed = true;
    _pending.clear();
    try {
      await _client.close().timeout(const Duration(seconds: 2));
    } catch (_) {
      // Peer already gone: bounded close keeps the reconnect loop responsive.
    }
    if (!_controller.isClosed) {
      await _controller.close();
    }
  }

  String get pinnedFingerprint => _pinnedFingerprint;
}
