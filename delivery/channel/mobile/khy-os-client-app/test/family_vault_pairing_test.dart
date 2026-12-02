import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/gateway/pairing.dart';

void main() {
  test('pairing payload carries optional trusted device id', () {
    final payload = PairingPayloadParser.parse('{"apiBaseUrl":"http://192.168.1.2:3000","deviceId":"node-a"}');
    expect(payload.apiBaseUrl, 'http://192.168.1.2:3000');
    expect(payload.deviceId, 'node-a');
  });

  test('legacy pairing payload remains valid without device id', () {
    final payload = PairingPayloadParser.parse('{"apiBaseUrl":"http://192.168.1.2:3000"}');
    expect(payload.deviceId, isNull);
  });
}
