import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/gateway/pairing.dart';

void main() {
  test('pairing payload carries relay fallback fields without any secret', () {
    final fingerprint = List<String>.filled(32, 'ab').join(':');
    final payload = PairingPayloadParser.parse(
      '{"apiBaseUrl":"http://192.168.1.9:3000","wssPort":8792,'
      '"relayUrl":"wss://relay.example:8795","relayRoom":"room-a",'
      '"relayPeerDeviceId":"0123456789abcdef",'
      '"relayCertFingerprint":"$fingerprint"}',
    );
    expect(payload.apiBaseUrl, 'http://192.168.1.9:3000');
    expect(payload.relayUrl, 'wss://relay.example:8795');
    expect(payload.relayRoom, 'room-a');
    expect(payload.relayPeerDeviceId, '0123456789abcdef');
    expect(payload.hasRelay, isTrue);
    expect(payload.relayCertFingerprint, 'ab' * 32);
  });

  test('relay-only pairing payload is accepted as a link target', () {
    final payload = PairingPayloadParser.parse(
      '{"apiBaseUrl":"http://192.168.1.9:3000",'
      '"relayUrl":"wss://relay.example:8795","relayRoom":"room-a",'
      '"relayPeerDeviceId":"0123456789ABCDEF"}',
    );
    expect(payload.hasDeviceLink, isFalse);
    expect(payload.hasRelay, isTrue);
    expect(payload.relayPeerDeviceId, '0123456789abcdef');
  });
}
