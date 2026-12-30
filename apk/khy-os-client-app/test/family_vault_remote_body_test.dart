import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/gateway/khyos_api.dart';

void main() {
  test('remote chat body carries profileId but never cloud plaintext Key fields', () {
    final body = KhyOsApi.chatRequestBody(
      question: 'hello',
      history: const [],
      sessionId: 'conv-1',
      profileId: 'profile-a',
    );
    expect(body['profileId'], 'profile-a');
    expect(body.containsKey('apiKey'), false);
    expect(body.containsKey('key'), false);
    expect(body.containsKey('secret'), false);
    expect(body.containsKey('familyId'), false);
  });

  test('paired connection preserves trusted device id', () {
    const connection = KhyOsConnection(apiBaseUrl: 'http://node', deviceId: 'node-a');
    expect(KhyOsConnection.fromJson(connection.toJson()).deviceId, 'node-a');
    expect(connection.copyWith(accessToken: 'token').deviceId, 'node-a');
  });

  test('legacy remote chat body omits profileId', () {
    final body = KhyOsApi.chatRequestBody(question: 'hello', history: const []);
    expect(body.containsKey('profileId'), false);
  });
}
