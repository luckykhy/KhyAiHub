import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/message_center_codec.dart';
import 'package:khy_os_client/core/services/message_center_models.dart';

void main() {
  test('message center codec builds protocol v2 frames', () {
    final frame = MessageCenterCodec.frame(MessageCenterCodec.send, {'sessionId': 's1'});
    expect(frame['type'], MessageCenterCodec.send);
    expect(frame['protocol'], 2);
    expect(frame['sessionId'], 's1');
  });

  test('message center codec rejects malformed frames', () {
    expect(MessageCenterCodec.decode('not-json'), isNull);
    expect(MessageCenterCodec.decode(jsonEncode({'type': 'message:center:event'}))?['type'],
        MessageCenterCodec.serverEvent);
  });

  test('message center models preserve wire identity and sequence', () {
    final message = MessageCenterMessage.fromJson({
      'message_id': 'm1',
      'session_id': 's1',
      'seq': 7,
      'kind': 'agent',
      'sender_name': 'Worker',
      'body_text': 'hello',
      'created_at': 1,
    });
    expect(message.id, 'm1');
    expect(message.seq, 7);
    expect(message.toJson()['body_text'], 'hello');
  });
}
