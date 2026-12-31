import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/bridge_link_transport.dart';
import 'package:khy_os_client/core/services/relay_client.dart';

class _FakeRelaySocket implements RelaySocket {
  final StreamController<dynamic> _controller = StreamController<dynamic>();
  final List<Map<String, dynamic>> sent = [];
  bool closed = false;

  @override
  Future<void> get ready => Future<void>.value();

  @override
  Stream<dynamic> get stream => _controller.stream;

  void _emit(Map<String, dynamic> frame) {
    if (!_controller.isClosed) _controller.add(jsonEncode(frame));
  }

  @override
  void send(String data) {
    final frame = Map<String, dynamic>.from(jsonDecode(data) as Map);
    sent.add(frame);
    switch (frame['type']) {
      case 'auth':
        _emit(<String, dynamic>{
          'type': 'auth:ok',
          'deviceId': frame['deviceId'],
          'room': frame['room'],
          'protocol': 1,
          'ts': DateTime.now().millisecondsSinceEpoch,
        });
        return;
      case 'register':
        _emit(<String, dynamic>{
          'type': 'register:ok',
          'deviceId': frame['deviceId'],
          'room': frame['room'],
          'seq': 0,
          'pending': 0,
        });
        return;
      case 'send':
        _emit(<String, dynamic>{
          'type': 'ack',
          'msg_id': frame['msg_id'],
          'seq': 1,
          'room': frame['room'],
          'toDeviceId': frame['toDeviceId'],
          'fromDeviceId': 'peer1234567890ab',
        });
        return;
      default:
        return;
    }
  }

  @override
  Future<void> close() async {
    closed = true;
    if (!_controller.isClosed) await _controller.close();
  }
}

void main() {
  test('RelayLinkTransport converts device frames to relay sends and back', () async {
    late _FakeRelaySocket socket;
    final signed = <String>[];
    final received = <dynamic>[];
    const deviceId = 'dev1234567890abc';
    const peerId = 'peer1234567890ab';
    final transport = RelayLinkTransport(
      endpoint: Uri.parse('ws://127.0.0.1:8795'),
      deviceId: deviceId,
      publicKey: 'cHVibGljS2V5',
      room: 'room-a',
      peerDeviceId: peerId,
      signer: (payload) async {
        signed.add(payload);
        return 'c2lnbmF0dXJl';
      },
      allowInsecure: true,
      socketConnector: (
        uri, {
        required String pinnedFingerprint,
        required bool allowInsecure,
        required void Function(String fingerprint) onServerFingerprint,
      }) async {
        socket = _FakeRelaySocket();
        return socket;
      },
    );
    final sub = transport.stream.listen(received.add);
    addTearDown(() async {
      await sub.cancel();
      await transport.close();
    });

    await transport.ready.timeout(const Duration(seconds: 3));
    expect(transport.supportsBinary, isFalse);
    expect(signed, hasLength(1));
    expect(signed.single.startsWith('$deviceId|'), isTrue);
    expect(socket.sent.map((f) => f['type']).toList(), containsAll(<String>['auth', 'register']));

    transport.sink.add(jsonEncode(<String, dynamic>{
      'type': 'auth',
      'deviceId': deviceId,
      'ts': 1,
      'sig': 'sig',
      'publicKey': 'cHVibGljS2V5',
    }));
    await Future<void>.delayed(const Duration(milliseconds: 50));
    final sends = socket.sent.where((f) => f['type'] == 'send').toList();
    expect(sends, hasLength(1));
    expect(sends.single['toDeviceId'], peerId);
    expect((sends.single['payload'] as Map)['type'], 'auth');
    expect(sends.single['delivery'], 'reliable');
    expect(sends.single['priority'], 9);

    transport.sink.add(jsonEncode(<String, dynamic>{
      'type': 'desktop:frame', 'session_id': 'desk-1', 'seq': 1, 'data_b64': 'AAAA',
    }));
    transport.sink.add(jsonEncode(<String, dynamic>{
      'type': 'desktop:input', 'session_id': 'desk-1', 'kind': 'move',
      'mode': 'relative', 'dx': 3, 'dy': 4, 'seq': 1,
    }));
    transport.sink.add(jsonEncode(<String, dynamic>{
      'type': 'desktop:input', 'session_id': 'desk-1', 'kind': 'tap', 'x': 0.5, 'y': 0.5, 'seq': 2,
    }));
    await Future<void>.delayed(const Duration(milliseconds: 50));
    final desktopSends = socket.sent.where((f) => f['type'] == 'send').skip(1).toList();
    expect(desktopSends, hasLength(3));
    expect(desktopSends[0]['delivery'], 'live');
    expect(desktopSends[0]['coalesce_key'], 'desktop:frame:desk-1');
    expect(desktopSends[1]['delivery'], 'live');
    expect(desktopSends[1]['coalesce_key'], 'desktop:input:desk-1');
    expect(desktopSends[2]['delivery'], 'reliable');
    expect(desktopSends[2]['priority'], 9);

    socket._emit(<String, dynamic>{
      'type': 'deliver',
      'seq': 2,
      'msg_id': 'm-other',
      'fromDeviceId': 'other00000000000',
      'toDeviceId': deviceId,
      'room': 'room-a',
      'payload': jsonEncode(<String, dynamic>{'type': 'auth:ok', 'from': 'other'}),
    });
    socket._emit(<String, dynamic>{
      'type': 'deliver',
      'seq': 3,
      'msg_id': 'm-peer',
      'fromDeviceId': peerId,
      'toDeviceId': deviceId,
      'room': 'room-a',
      'payload': jsonEncode(<String, dynamic>{'type': 'auth:ok', 'from': 'pc'}),
    });
    await Future<void>.delayed(const Duration(milliseconds: 50));
    expect(received, hasLength(1));
    final decoded = jsonDecode(received.single as String) as Map<String, dynamic>;
    expect(decoded['type'], 'auth:ok');
    expect(decoded['from'], 'pc');

    final before = socket.sent.length;
    transport.sink.add(<int>[1, 2, 3]);
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(socket.sent.length, before);
  });
}
