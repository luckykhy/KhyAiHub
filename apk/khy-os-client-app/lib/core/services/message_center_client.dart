import 'dart:convert';

import '../gateway/khyos_api.dart';
import 'message_center_models.dart';
import 'message_center_repository.dart';

class MessageCenterClient {
  final KhyOsApi api;
  final MessageCenterRepository repository;

  MessageCenterClient({required this.api, required this.repository});

  Future<List<MessageCenterSession>> listSessions({bool refresh = true}) async {
    if (!refresh) return repository.cachedSessions();
    final response = await api.apiFetch('/api/message-center/sessions?limit=200');
    final payload = response.data is Map<String, dynamic> ? response.data['data'] : null;
    final items = payload is List ? payload : const [];
    final sessions = items.whereType<Map>().map((item) => MessageCenterSession.fromJson(Map<String, dynamic>.from(item))).toList();
    await repository.cacheSessions(sessions);
    return sessions;
  }

  Future<List<MessageCenterMessage>> listMessages(String sessionId, {bool refresh = true}) async {
    if (!refresh) return repository.cachedMessages(sessionId);
    final response = await api.apiFetch('/api/message-center/sessions/${Uri.encodeComponent(sessionId)}/messages?limit=200');
    final payload = response.data is Map<String, dynamic> ? response.data['data'] : null;
    final items = payload is List ? payload : const [];
    final messages = items.whereType<Map>().map((item) => MessageCenterMessage.fromJson(Map<String, dynamic>.from(item))).toList();
    await repository.cacheMessages(sessionId, messages);
    return messages;
  }

  Future<void> send(String sessionId, String body, String clientMessageId) async {
    await repository.enqueue(sessionId, body, clientMessageId);
    await flushOutbox();
  }

  Future<void> flushOutbox() async {
    for (final item in await repository.pendingOutbox()) {
      final sessionId = '${item['session_id']}';
      final clientMessageId = '${item['client_message_id']}';
      await api.apiFetch('/api/message-center/sessions/${Uri.encodeComponent(sessionId)}/messages', method: 'POST', data: {
        'kind': 'user',
        'senderKind': 'user',
        'senderName': '我',
        'body': item['body'],
        'clientMessageId': clientMessageId,
        'originDeviceId': api.connection?.deviceId,
      });
      await repository.markSent(clientMessageId);
    }
  }

  Future<void> markRead(String sessionId, int throughSeq) async {
    await api.apiFetch('/api/message-center/sessions/${Uri.encodeComponent(sessionId)}/read', method: 'POST', data: {
      'throughSeq': throughSeq,
    });
  }

  Future<List<MessageCenterNotification>> listNotifications() async {
    final response = await api.apiFetch('/api/message-center/notifications?limit=200');
    final payload = response.data is Map<String, dynamic> ? response.data['data'] : null;
    final items = payload is List ? payload : const [];
    return items.whereType<Map>().map((item) => MessageCenterNotification.fromJson(Map<String, dynamic>.from(item))).toList();
  }

  Future<void> updateNotification(String id, String status) async {
    await api.apiFetch('/api/message-center/notifications/${Uri.encodeComponent(id)}', method: 'PATCH', data: {
      'status': status,
    });
  }

  Future<List<Map<String, dynamic>>> listPreferences() async {
    final response = await api.apiFetch('/api/message-center/notification-preferences');
    final payload = response.data is Map<String, dynamic> ? response.data['data'] : null;
    return payload is List ? payload.whereType<Map>().map((item) => Map<String, dynamic>.from(item)).toList() : [];
  }

  Future<void> updatePreferences(Map<String, dynamic> payload) async {
    await api.apiFetch('/api/message-center/notification-preferences', method: 'PATCH', data: payload);
  }

  Future<void> acknowledge(String deviceId, int seq) async {
    await repository.saveCursor(deviceId, seq);
  }

  static Map<String, dynamic>? decodeFrame(String raw) {
    try {
      final value = jsonDecode(raw);
      return value is Map<String, dynamic> ? value : null;
    } catch (_) {
      return null;
    }
  }
}
