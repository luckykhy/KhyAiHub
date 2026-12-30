import 'task_state.dart';

/// Immutable one-shot return intent for a live done/error transition.
///
/// The hub keeps a single in-memory slot. It is deliberately not persisted:
/// after process death the status snapshot remains visible, but no automatic
/// navigation is invented from historical state.
final class TerminalHandoff {
  const TerminalHandoff({required this.snapshot, required this.outcome});

  final TaskSnapshot snapshot;
  final TaskPhase outcome;

  String get terminalEventId => snapshot.terminalEventId;
  String get taskId => snapshot.taskId;
  String get runId => snapshot.runId;
  TaskEntrypoint get origin => snapshot.origin;
  String? get conversationId => snapshot.conversationId;
  String? get messageId => snapshot.messageId;
  int get completedAtMs => snapshot.terminalAtMs;
  String get resultExcerpt => snapshot.lastResultExcerpt;
  String get errorMessage => snapshot.errorMessage;
}

final class TerminalHandoffBox {
  TerminalHandoff? _slot;

  TerminalHandoff? get current => _slot;

  bool offer(TerminalHandoff handoff) {
    if (handoff.terminalEventId.isEmpty) return false;
    if (_slot?.terminalEventId == handoff.terminalEventId) return false;
    _slot = handoff;
    return true;
  }

  TerminalHandoff? consume({String? taskId, String? runId, String? eventId}) {
    final handoff = _slot;
    if (handoff == null) return null;
    if (taskId != null && handoff.taskId != taskId) return null;
    if (runId != null && handoff.runId != runId) return null;
    if (eventId != null && handoff.terminalEventId != eventId) return null;
    _slot = null;
    return handoff;
  }

  void clear() => _slot = null;
}

/// A typed, consume-once request produced by a capsule/notification tap or by
/// the foreground auto-return coordinator.
final class OpenStatusRequest {
  const OpenStatusRequest({
    required this.source,
    this.taskId,
    this.runId,
    this.terminalEventId,
    this.eventId,
    this.handoff,
  });

  final String source;
  final String? taskId;
  final String? runId;
  final String? terminalEventId;
  final String? eventId;
  final TerminalHandoff? handoff;
}
