import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/conversation_message_id.dart';

void main() {
  final timestamp = DateTime.utc(2026, 12, 3, 10, 23);

  test('持久化 ID 原样保留', () {
    expect(
      conversationMessageId(
        conversationId: 'conv-1',
        index: 0,
        role: 'user',
        timestamp: timestamp,
        storedId: '1796264942601',
      ),
      '1796264942601',
    );
  });

  test('旧记录同毫秒 user/assistant 回退 ID 唯一', () {
    final userId = conversationMessageId(
      conversationId: 'conv-1',
      index: 0,
      role: 'user',
      timestamp: timestamp,
    );
    final assistantId = conversationMessageId(
      conversationId: 'conv-1',
      index: 1,
      role: 'assistant',
      timestamp: timestamp,
    );

    expect(userId, isNot(assistantId));
    expect(userId, contains('_legacy_0_user_'));
    expect(assistantId, contains('_legacy_1_assistant_'));
  });

  test('旧记录同毫秒同角色消息也按位置保持唯一且确定', () {
    String resolve(int index) => conversationMessageId(
      conversationId: 'conv-1',
      index: index,
      role: 'user',
      timestamp: timestamp,
    );

    expect(resolve(0), isNot(resolve(1)));
    expect(resolve(0), resolve(0));
  });
}
