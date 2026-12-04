/// Resolve the stable UI identity for one persisted conversation message.
///
/// New records persist [storedId] verbatim. Legacy records predate message IDs,
/// so their identity is derived from conversation position and timestamp. The
/// index is essential: a user message and its assistant placeholder are often
/// created in the same millisecond, and timestamp-only IDs collide.
String conversationMessageId({
  required String conversationId,
  required int index,
  required String role,
  required DateTime timestamp,
  String? storedId,
}) {
  final normalized = storedId?.trim();
  if (normalized != null && normalized.isNotEmpty) return normalized;
  return '${conversationId}_legacy_${index}_${role}_'
      '${timestamp.microsecondsSinceEpoch}';
}
