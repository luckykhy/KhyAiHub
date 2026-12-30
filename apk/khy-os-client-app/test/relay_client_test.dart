// F-09 relay client tests with a fake socket and fake signer (no network).
import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/relay_client.dart';

const String kTestDeviceId = '0123456789abcdef';
const String kTestTargetId = 'fedcba9876543210';
const String kTestRoom = 'room-home';
const String kTestPin = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

class FakeRelaySocket implements RelaySocket {
  final StreamController<dynamic> _incoming = StreamController<dynamic>();
  final List<String> sent = <String>[];
  final Completer<void> _ready = Completer<void>();
  bool closed = false;

  @override
  Future<void> get ready => _ready.future;

  @override
  Stream<dynamic> get stream => _incoming.stream;

  @override
  void send(String data) {
    if (closed) throw StateError('fake socket closed');
    sent.add(data);
  }

  @override
  Future<void> close() async {
    closed = true;
    if (!_ready.isCompleted) _ready.complete();
    if (!_incoming.isClosed) await _incoming.close();
  }

  void open() {
    if (!_ready.isCompleted) _ready.complete();
  }

  void emit(Map<String, dynamic> frame) {
    if (!_incoming.isClosed) _incoming.add(jsonEncode(frame));
  }

  void drop() {
    closed = true;
    if (!_ready.isCompleted) _ready.complete();
    if (!_incoming.isClosed) _incoming.close();
  }

  List<Map<String, dynamic>> frames() =>
      sent.map((raw) => jsonDecode(raw) as Map<String, dynamic>).toList();

  List<Map<String, dynamic>> framesOfType(String type) =>
      frames().where((frame) => frame['type'] == type).toList();
}

class FakeConnector {
  FakeConnector({this.fingerprint = ''});

  String fingerprint;
  final List<FakeRelaySocket> sockets = <FakeRelaySocket>[];
  final List<Uri> uris = <Uri>[];

  Future<RelaySocket> call(
    Uri uri, {
    required String pinnedFingerprint,
    required bool allowInsecure,
    required void Function(String fingerprint) onServerFingerprint,
  }) async {
    uris.add(uri);
    if (fingerprint.isNotEmpty) onServerFingerprint(fingerprint);
    final socket = FakeRelaySocket();
    sockets.add(socket);
    return socket;
  }
}

Future<void> pumpUntil(
  bool Function() condition, {
  Duration timeout = const Duration(seconds: 2),
  String reason = 'condition',
}) async {
  final started = DateTime.now();
  while (!condition()) {
    if (DateTime.now().difference(started) > timeout) {
      fail('pumpUntil timeout waiting for $reason');
    }
    await Future<void>.delayed(const Duration(milliseconds: 2));
  }
}

String fakeSigner(String payload) => base64Encode(utf8.encode('sig:$payload'));

void main() {
  test('auth/register handshake, send/deliver/ack and msg_id dedupe', () async {
    final connector = FakeConnector(fingerprint: kTestPin);
    final signerPayloads = <String>[];
    final states = <RelayState>[];
    final errors = <RelayError>[];
    final delivered = <Map<String, dynamic>>[];
    final streamDelivered = <Map<String, dynamic>>[];
    final acks = <Map<String, dynamic>>[];
    final client = RelayClient(
      endpoint: Uri.parse('wss://relay.test:8795'),
      deviceId: kTestDeviceId,
      publicKey: 'cHVibGljS2V5',
      room: kTestRoom,
      pinnedFingerprint: kTestPin,
      signer: (payload) {
        signerPayloads.add(payload);
        return fakeSigner(payload);
      },
      socketConnector: connector.call,
      onDeliver: (frame) async {
        delivered.add(Map<String, dynamic>.from(frame));
      },
      onError: errors.add,
    );
    final stateSub = client.relayState.listen(states.add);
    final deliverSub = client.delivers.listen(streamDelivered.add);
    final ackSub = client.acks.listen(acks.add);
    addTearDown(() async {
      await client.dispose();
      await stateSub.cancel();
      await deliverSub.cancel();
      await ackSub.cancel();
    });

    client.start();
    await pumpUntil(() => connector.sockets.isNotEmpty, reason: 'first socket');
    final socket = connector.sockets.first;
    expect(client.currentState.phase, 'connecting');
    expect(client.currentState.connected, isFalse);

    socket.open();
    await pumpUntil(() => socket.framesOfType('auth').isNotEmpty, reason: 'auth frame');
    final auth = socket.framesOfType('auth').single;
    expect(auth['protocol'], 1);
    expect(auth['deviceId'], kTestDeviceId);
    expect(auth['publicKey'], 'cHVibGljS2V5');
    expect(auth['room'], kTestRoom);
    expect(auth['ts'], isA<int>());
    expect(signerPayloads, hasLength(1));
    expect(signerPayloads.single, '$kTestDeviceId|${auth['ts']}');
    expect(auth['sig'], fakeSigner(signerPayloads.single));
    expect(socket.framesOfType('register'), isEmpty);

    socket.emit({
      'type': 'auth:ok',
      'protocol': 1,
      'deviceId': kTestDeviceId,
      'room': kTestRoom,
      'timestamp': 1766500000000,
    });
    await pumpUntil(() => socket.framesOfType('register').isNotEmpty, reason: 'register frame');
    final register = socket.framesOfType('register').single;
    expect(register['protocol'], 1);
    expect(register['deviceId'], kTestDeviceId);
    expect(register['room'], kTestRoom);

    socket.emit({
      'type': 'register:ok',
      'protocol': 1,
      'deviceId': kTestDeviceId,
      'room': kTestRoom,
      'seq': 0,
      'pending': 0,
      'timestamp': 1766500000001,
    });
    await pumpUntil(() => client.currentState.ready, reason: 'ready state');
    final ready = client.currentState;
    expect(ready.phase, 'ready');
    expect(ready.authed, isTrue);
    expect(ready.registered, isTrue);
    expect(ready.connected, isTrue);
    expect(ready.certFp, kTestPin);
    expect(ready.pinMatch, isTrue);
    expect(RelayProtocol.matchesPinnedFingerprint(ready.certFp, pinned: kTestPin), isTrue);
    expect(
      states.map((s) => s.phase),
      containsAllInOrder(<String>['connecting', 'authenticating', 'registering', 'ready']),
    );

    final sendFuture = client.send(kTestTargetId, {'kind': 'text', 'body': 'hello'}, msgId: 'm-1');
    await pumpUntil(() => socket.framesOfType('send').isNotEmpty, reason: 'send frame');
    final sendFrame = socket.framesOfType('send').single;
    expect(sendFrame['room'], kTestRoom);
    expect(sendFrame['toDeviceId'], kTestTargetId);
    expect(sendFrame['msg_id'], 'm-1');
    expect(sendFrame['payload'], {'kind': 'text', 'body': 'hello'});

    socket.emit({
      'type': 'ack',
      'msg_id': 'm-1',
      'seq': 1,
      'room': kTestRoom,
      'fromDeviceId': kTestDeviceId,
      'toDeviceId': kTestTargetId,
      'status': 'delivered',
      'timestamp': 1766500000002,
    });
    final ack = await sendFuture;
    expect(ack['status'], 'delivered');
    expect(ack['seq'], 1);
    await pumpUntil(() => acks.length == 1, reason: 'ack stream');
    expect(acks.single['msg_id'], 'm-1');
    expect(client.currentState.lastAckMsgId, 'm-1');

    final deliverFrame = {
      'type': 'deliver',
      'seq': 1,
      'room': kTestRoom,
      'deviceId': kTestDeviceId,
      'fromDeviceId': kTestTargetId,
      'toDeviceId': kTestDeviceId,
      'msg_id': 'in-1',
      'payload': {'kind': 'text', 'body': 'incoming'},
      'timestamp': 1766500000003,
    };
    socket.emit(deliverFrame);
    await pumpUntil(() => socket.framesOfType('ack').isNotEmpty, reason: 'outbound ack');
    final clientAck = socket.framesOfType('ack').single;
    expect(clientAck['msg_id'], 'in-1');
    expect(clientAck['seq'], 1);
    expect(clientAck['room'], kTestRoom);
    expect(clientAck['deviceId'], kTestDeviceId);
    await pumpUntil(() => delivered.length == 1 && streamDelivered.length == 1, reason: 'deliver dispatch');
    expect(delivered.single['msg_id'], 'in-1');
    expect(delivered.single['payload'], {'kind': 'text', 'body': 'incoming'});

    // Replay of the same msg_id must ack again but never re-run the handler.
    socket.emit(deliverFrame);
    await pumpUntil(() => socket.framesOfType('ack').length >= 2, reason: 'duplicate ack');
    await Future<void>.delayed(const Duration(milliseconds: 10));
    expect(delivered, hasLength(1));
    expect(streamDelivered, hasLength(1));

    await client.close();
    expect(client.currentState.phase, 'closed');
    expect(socket.closed, isTrue);
  });

  test('reconnects with backoff, fresh auth ts and reconnectNow hook', () async {
    final connector = FakeConnector(fingerprint: kTestPin);
    final signerPayloads = <String>[];
    final states = <RelayState>[];
    final client = RelayClient(
      endpoint: Uri.parse('wss://relay.test:8795'),
      deviceId: kTestDeviceId,
      publicKey: 'cHVibGljS2V5',
      room: kTestRoom,
      pinnedFingerprint: kTestPin,
      reconnectBase: const Duration(milliseconds: 20),
      reconnectMax: const Duration(milliseconds: 40),
      signer: (payload) {
        signerPayloads.add(payload);
        return fakeSigner(payload);
      },
      socketConnector: connector.call,
    );
    final stateSub = client.relayState.listen(states.add);
    addTearDown(() async {
      await client.dispose();
      await stateSub.cancel();
    });

    Future<void> handshake(FakeRelaySocket socket) async {
      socket.open();
      await pumpUntil(() => socket.framesOfType('auth').isNotEmpty, reason: 'auth frame');
      socket.emit({
        'type': 'auth:ok',
        'protocol': 1,
        'deviceId': kTestDeviceId,
        'room': kTestRoom,
      });
      await pumpUntil(() => socket.framesOfType('register').isNotEmpty, reason: 'register frame');
      socket.emit({
        'type': 'register:ok',
        'protocol': 1,
        'deviceId': kTestDeviceId,
        'room': kTestRoom,
        'seq': 0,
        'pending': 0,
      });
      await pumpUntil(() => client.currentState.ready, reason: 'ready state');
    }

    client.start();
    await pumpUntil(() => connector.sockets.length == 1, reason: 'socket 1');
    await handshake(connector.sockets[0]);
    final firstAuth = connector.sockets[0].framesOfType('auth').single;
    final firstTs = firstAuth['ts'] as int;

    // Simulate a network drop; the loop must go through reconnecting and dial again.
    connector.sockets[0].drop();
    await pumpUntil(() => connector.sockets.length >= 2, reason: 'socket 2 after backoff');
    expect(states.any((s) => s.phase == 'reconnecting'), isTrue);
    final socket2 = connector.sockets[1];
    socket2.open();
    await pumpUntil(() => socket2.framesOfType('auth').isNotEmpty, reason: 'auth frame 2');
    final secondAuth = socket2.framesOfType('auth').single;
    expect(secondAuth['ts'] as int, greaterThan(firstTs));
    expect(signerPayloads[0], '$kTestDeviceId|$firstTs');
    expect(signerPayloads[1], '$kTestDeviceId|${secondAuth['ts']}');
    expect(signerPayloads.toSet().length, signerPayloads.length);
    socket2.emit({
      'type': 'auth:ok',
      'protocol': 1,
      'deviceId': kTestDeviceId,
      'room': kTestRoom,
    });
    await pumpUntil(() => socket2.framesOfType('register').isNotEmpty, reason: 'register frame 2');
    socket2.emit({
      'type': 'register:ok',
      'protocol': 1,
      'deviceId': kTestDeviceId,
      'room': kTestRoom,
      'seq': 3,
      'pending': 2,
    });
    await pumpUntil(() => client.currentState.ready, reason: 'ready after reconnect');
    expect(client.currentState.reconnectCount, 1);
    expect(client.currentState.serverSeq, 3);
    expect(client.currentState.pending, 2);

    // Event-driven wake: reconnectNow() shortens the backoff wait when the
    // app gets a network/foreground signal.
    final socketsBefore = connector.sockets.length;
    socket2.drop();
    await pumpUntil(() => client.currentState.phase == 'reconnecting', reason: 'reconnecting state');
    final wakeWatch = Stopwatch()..start();
    client.reconnectNow();
    await pumpUntil(() => connector.sockets.length > socketsBefore, reason: 'socket 3 after reconnectNow');
    expect(wakeWatch.elapsed, lessThan(const Duration(seconds: 1)));
  });

  test('auth rejection stops reconnect and surfaces auth:error code', () async {
    final connector = FakeConnector(fingerprint: kTestPin);
    final states = <RelayState>[];
    final errors = <RelayError>[];
    final client = RelayClient(
      endpoint: Uri.parse('wss://relay.test:8795'),
      deviceId: kTestDeviceId,
      publicKey: 'cHVibGljS2V5',
      room: kTestRoom,
      pinnedFingerprint: kTestPin,
      reconnectBase: const Duration(milliseconds: 20),
      socketConnector: connector.call,
      signer: fakeSigner,
      onError: errors.add,
    );
    final stateSub = client.relayState.listen(states.add);
    addTearDown(() async {
      await client.dispose();
      await stateSub.cancel();
    });

    client.start();
    await pumpUntil(() => connector.sockets.length == 1, reason: 'socket');
    final socket = connector.sockets[0];
    socket.open();
    await pumpUntil(() => socket.framesOfType('auth').isNotEmpty, reason: 'auth frame');
    socket.emit({
      'type': 'auth:error',
      'error': '设备签名校验失败',
      'code': 'payload_mismatch',
      'deviceId': kTestDeviceId,
    });
    await pumpUntil(() => client.currentState.phase == 'rejected', reason: 'rejected state');
    expect(client.currentState.authCode, 'payload_mismatch');
    expect(states.any((s) => s.phase == 'rejected'), isTrue);
    await pumpUntil(() => errors.isNotEmpty, reason: 'error stream');
    expect(errors.any((e) => e.code == 'AUTH_REJECTED'), isTrue);
    await pumpUntil(() => socket.closed, reason: 'socket closed after rejection');
    await Future<void>.delayed(const Duration(milliseconds: 80));
    expect(connector.sockets, hasLength(1), reason: 'auth rejection must not spin reconnects');

    await expectLater(
      client.waitReady(timeout: const Duration(milliseconds: 100)),
      throwsA(isA<RelayError>().having((e) => e.code, 'code', RelayErrorCodes.authRejected)),
    );
  });

  test('constructor guards plaintext ws/scheme/identity and wire helpers', () async {
    expect(
      () => RelayClient(
        endpoint: Uri.parse('ws://relay.test:8795'),
        deviceId: kTestDeviceId,
        publicKey: 'pk',
        room: kTestRoom,
        signer: fakeSigner,
      ),
      throwsArgumentError,
    );
    expect(
      () => RelayClient(
        endpoint: Uri.parse('http://relay.test:8795'),
        deviceId: kTestDeviceId,
        publicKey: 'pk',
        room: kTestRoom,
        signer: fakeSigner,
        allowInsecure: true,
      ),
      throwsArgumentError,
    );
    expect(
      () => RelayClient(
        endpoint: Uri.parse('wss://relay.test:8795'),
        deviceId: '',
        publicKey: 'pk',
        room: kTestRoom,
        signer: fakeSigner,
      ),
      throwsArgumentError,
    );
    expect(
      () => RelayClient(
        endpoint: Uri.parse('wss://relay.test:8795'),
        deviceId: kTestDeviceId,
        publicKey: 'pk',
        room: 'bad room',
        signer: fakeSigner,
      ),
      throwsArgumentError,
    );

    expect(RelayProtocol.protocolVersion, 1);
    expect(RelayProtocol.defaultPort, 8795);
    expect(RelayProtocol.authSigningPayload(kTestDeviceId, 123), '$kTestDeviceId|123');
    expect(RelayProtocol.isValidRoom(kTestRoom), isTrue);
    expect(RelayProtocol.isValidRoom('bad room'), isFalse);
    expect(RelayProtocol.isValidMsgId('m-1'), isTrue);
    expect(RelayProtocol.isValidMsgId('bad\nid'), isFalse);
    expect(RelayProtocol.matchesPinnedFingerprint(kTestPin.toUpperCase(), pinned: kTestPin), isTrue);
    expect(RelayProtocol.matchesPinnedFingerprint('f' * 64, pinned: kTestPin), isFalse);
    expect(RelayProtocol.matchesPinnedFingerprint(null, pinned: kTestPin), isFalse);

    final idle = RelayClient(
      endpoint: Uri.parse('ws://relay.test:8795'),
      deviceId: kTestDeviceId,
      publicKey: 'pk',
      room: kTestRoom,
      signer: fakeSigner,
      allowInsecure: true,
      autoStart: false,
    );
    await expectLater(
      idle.send(kTestTargetId, {'body': 'x'}),
      throwsA(isA<RelayError>().having((e) => e.code, 'code', RelayErrorCodes.notReady)),
    );
    expect(idle.currentState.phase, 'idle');
    await idle.dispose();
  });

  test('pin mismatch is surfaced fail-closed (pinMatch false + error)', () async {
    const wrongFp = 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff';
    final connector = FakeConnector(fingerprint: wrongFp);
    final errors = <RelayError>[];
    final client = RelayClient(
      endpoint: Uri.parse('wss://relay.test:8795'),
      deviceId: kTestDeviceId,
      publicKey: 'pk',
      room: kTestRoom,
      pinnedFingerprint: kTestPin,
      socketConnector: connector.call,
      signer: fakeSigner,
      onError: errors.add,
    );
    addTearDown(() async {
      await client.dispose();
    });
    client.start();
    await pumpUntil(() => errors.any((e) => e.code == 'CERT_PIN_MISMATCH'), reason: 'pin error');
    expect(client.currentState.pinMatch, isFalse);
    expect(client.currentState.certFp, wrongFp);
    expect(RelayProtocol.matchesPinnedFingerprint(wrongFp, pinned: kTestPin), isFalse);
  });
}
