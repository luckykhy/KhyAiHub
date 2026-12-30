class MessageCenterSession {
  final String id;
  final String title;
  final String sourceKind;
  final int lastMessageSeq;
  final int unreadCount;
  final String lastMessage;

  const MessageCenterSession({
    required this.id,
    required this.title,
    required this.sourceKind,
    this.lastMessageSeq = 0,
    this.unreadCount = 0,
    this.lastMessage = '',
  });

  factory MessageCenterSession.fromJson(Map<String, dynamic> json) => MessageCenterSession(
        id: '${json['session_id']}',
        title: '${json['title'] ?? json['session_id']}',
        sourceKind: '${json['source_kind'] ?? 'khy'}',
        lastMessageSeq: int.tryParse('${json['last_message_seq'] ?? 0}') ?? 0,
        unreadCount: int.tryParse('${json['unreadCount'] ?? json['unread_count'] ?? 0}') ?? 0,
        lastMessage: '${json['lastMessage'] ?? json['last_message'] ?? ''}',
      );
}

class MessageCenterMessage {
  final String id;
  final String sessionId;
  final int seq;
  final String kind;
  final String senderName;
  final String body;
  final int createdAt;

  const MessageCenterMessage({
    required this.id,
    required this.sessionId,
    required this.seq,
    required this.kind,
    required this.senderName,
    required this.body,
    required this.createdAt,
  });

  factory MessageCenterMessage.fromJson(Map<String, dynamic> json) => MessageCenterMessage(
        id: '${json['message_id']}',
        sessionId: '${json['session_id']}',
        seq: int.tryParse('${json['seq'] ?? 0}') ?? 0,
        kind: '${json['kind'] ?? 'agent'}',
        senderName: '${json['sender_name'] ?? json['sender_id'] ?? 'Khy'}',
        body: '${json['body_text'] ?? ''}',
        createdAt: int.tryParse('${json['created_at'] ?? 0}') ?? 0,
      );

  Map<String, dynamic> toJson() => {
        'message_id': id,
        'session_id': sessionId,
        'seq': seq,
        'kind': kind,
        'sender_name': senderName,
        'body_text': body,
        'created_at': createdAt,
      };
}

class MessageCenterNotification {
  final String id;
  final String title;
  final String body;
  final String status;

  const MessageCenterNotification({
    required this.id,
    required this.title,
    required this.body,
    required this.status,
  });

  factory MessageCenterNotification.fromJson(Map<String, dynamic> json) => MessageCenterNotification(
        id: '${json['notification_id']}',
        title: '${json['title'] ?? ''}',
        body: '${json['body'] ?? ''}',
        status: '${json['status'] ?? 'unread'}',
      );
}
