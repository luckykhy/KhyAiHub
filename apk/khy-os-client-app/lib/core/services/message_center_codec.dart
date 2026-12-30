import 'dart:convert';

class MessageCenterCodec {
  static const protocolVersion = 2;
  static const send = 'message:center:send';
  static const read = 'message:center:read';
  static const replay = 'message:center:replay';
  static const ack = 'message:center:ack';
  static const notificationUpdate = 'message:center:notification:update';
  static const preferencesUpdate = 'message:center:preferences:update';
  static const serverAck = 'message:center:ack';
  static const serverEvent = 'message:center:event';
  static const serverReplay = 'message:center:replay';
  static const serverSnapshot = 'message:center:snapshot';
  static const serverReset = 'message:center:reset';
  static const serverError = 'message:center:error';

  static Map<String, dynamic> frame(String type, [Map<String, dynamic> payload = const {}]) => {
        'type': type,
        'protocol': protocolVersion,
        'timestamp': DateTime.now().millisecondsSinceEpoch,
        ...payload,
      };

  static Map<String, dynamic>? decode(String raw) {
    try {
      final value = jsonDecode(raw);
      return value is Map<String, dynamic> ? value : null;
    } catch (_) {
      return null;
    }
  }
}
