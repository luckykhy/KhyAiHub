// P2 task-runtime records. ConversationDB remains the message authority: this
// module stores identity, execution state, arguments digests and evidence only.
library;

import 'dart:convert';

/// Strongly typed identities prevent accidentally attaching a call receipt to
/// an effect or an event to a different task at the repository boundary.
final class TaskId {
  const TaskId(this.value);
  final String value;

  Map<String, dynamic> toJson() => <String, dynamic>{'value': value};
  factory TaskId.fromJson(Object? raw) {
    if (raw is Map) raw = raw['value'];
    if (raw is! String || raw.trim().isEmpty) {
      throw const FormatException('taskId must be a non-empty string');
    }
    return TaskId(raw);
  }

  @override
  String toString() => value;
}

final class RunId {
  const RunId(this.value);
  final String value;

  Map<String, dynamic> toJson() => <String, dynamic>{'value': value};
  factory RunId.fromJson(Object? raw) {
    if (raw is Map) raw = raw['value'];
    if (raw is! String || raw.trim().isEmpty) {
      throw const FormatException('runId must be a non-empty string');
    }
    return RunId(raw);
  }

  @override
  String toString() => value;
}

final class CallId {
  const CallId(this.value);
  final String value;

  Map<String, dynamic> toJson() => <String, dynamic>{'value': value};
  factory CallId.fromJson(Object? raw) {
    if (raw is Map) raw = raw['value'];
    if (raw is! String || raw.trim().isEmpty) {
      throw const FormatException('callId must be a non-empty string');
    }
    return CallId(raw);
  }

  @override
  String toString() => value;
}

final class EffectId {
  const EffectId(this.value);
  final String value;

  Map<String, dynamic> toJson() => <String, dynamic>{'value': value};
  factory EffectId.fromJson(Object? raw) {
    if (raw is Map) raw = raw['value'];
    if (raw is! String || raw.trim().isEmpty) {
      throw const FormatException('effectId must be a non-empty string');
    }
    return EffectId(raw);
  }

  @override
  String toString() => value;
}

final class CheckpointId {
  const CheckpointId(this.value);
  final String value;

  Map<String, dynamic> toJson() => <String, dynamic>{'value': value};
  factory CheckpointId.fromJson(Object? raw) {
    if (raw is Map) raw = raw['value'];
    if (raw is! String || raw.trim().isEmpty) {
      throw const FormatException('checkpointId must be a non-empty string');
    }
    return CheckpointId(raw);
  }

  @override
  String toString() => value;
}

final class LeaseId {
  const LeaseId(this.value);
  final String value;

  Map<String, dynamic> toJson() => <String, dynamic>{'value': value};
  factory LeaseId.fromJson(Object? raw) {
    if (raw is Map) raw = raw['value'];
    if (raw is! String || raw.trim().isEmpty) {
      throw const FormatException('leaseId must be a non-empty string');
    }
    return LeaseId(raw);
  }

  @override
  String toString() => value;
}

final class EventId {
  const EventId(this.value);
  final String value;

  Map<String, dynamic> toJson() => <String, dynamic>{'value': value};
  factory EventId.fromJson(Object? raw) {
    if (raw is Map) raw = raw['value'];
    if (raw is! String || raw.trim().isEmpty) {
      throw const FormatException('eventId must be a non-empty string');
    }
    return EventId(raw);
  }

  @override
  String toString() => value;
}

enum TaskOrigin {
  chat,
  overlay,
  wechat,
  notification,
  remote,
  script,
  plugin,
  voice,
  batch,
}

extension TaskOriginWire on TaskOrigin {
  String get wire => name;
  static TaskOrigin parse(Object? raw) => TaskOrigin.values.firstWhere(
    (value) => value.name == raw,
    orElse: () => TaskOrigin.script,
  );
}

/// A route describes delivery, never trust or authorization. Executors in this
/// slice accept only [TaskRoute.localAgent]; other routes need their adapters.
enum TaskRoute {
  localAgent,
  amoo,
  wechat,
  remote,
  script,
  plugin;

  String get wire => switch (this) {
    TaskRoute.localAgent => 'local_agent',
    TaskRoute.amoo => 'amoo',
    TaskRoute.wechat => 'wechat',
    TaskRoute.remote => 'remote',
    TaskRoute.script => 'script',
    TaskRoute.plugin => 'plugin',
  };

  static TaskRoute parse(Object? raw) {
    for (final route in TaskRoute.values) {
      if (route.wire == raw) return route;
    }
    throw FormatException('unknown task route: $raw');
  }
}

/// Execution progress is deliberately not a success verdict. `unknown` is a
/// fail-closed recovery bucket for unreadable state, not a terminal success.
enum TaskExecutionState {
  queued,
  preparing,
  running,
  waitingApproval,
  waitingExternal,
  paused,
  cancelling,
  reconciling,
  settled,
  unknown;

  String get wire => switch (this) {
    TaskExecutionState.queued => 'queued',
    TaskExecutionState.preparing => 'preparing',
    TaskExecutionState.running => 'running',
    TaskExecutionState.waitingApproval => 'waiting_approval',
    TaskExecutionState.waitingExternal => 'waiting_external',
    TaskExecutionState.paused => 'paused',
    TaskExecutionState.cancelling => 'cancelling',
    TaskExecutionState.reconciling => 'reconciling',
    TaskExecutionState.settled => 'settled',
    TaskExecutionState.unknown => 'unknown',
  };

  static TaskExecutionState parse(Object? raw) {
    for (final state in TaskExecutionState.values) {
      if (state.wire == raw) return state;
    }
    return TaskExecutionState.unknown;
  }

  bool get isTerminal => this == TaskExecutionState.settled;
}

/// Business outcome. `none` means not yet settled; `unknown` must never be
/// rendered as done even when the executor has stopped producing output.
enum TaskVerdict { none, done, partial, failed, unknown }

extension TaskVerdictWire on TaskVerdict {
  String get wire => name;
  static TaskVerdict parse(Object? raw) => TaskVerdict.values.firstWhere(
    (value) => value.name == raw,
    orElse: () => TaskVerdict.unknown,
  );
}

enum TaskEndReason {
  accepted,
  userCancelled,
  permissionRevoked,
  budgetExhausted,
  disconnected,
  processDeath,
  maxSteps,
  streamExhausted,
  explicitFailure,
  outcomeUncertain,
  recovered,
  manual;

  String get wire => name;
  static TaskEndReason parse(Object? raw) => TaskEndReason.values.firstWhere(
    (value) => value.name == raw,
    orElse: () => TaskEndReason.outcomeUncertain,
  );
}

enum CallExecutionState {
  planned,
  authorized,
  dispatched,
  executing,
  resultKnown,
  rejected,
  outcomeUncertain,
  reconciling,
  verified,
  unknown;

  String get wire => switch (this) {
    CallExecutionState.planned => 'planned',
    CallExecutionState.authorized => 'authorized',
    CallExecutionState.dispatched => 'dispatched',
    CallExecutionState.executing => 'executing',
    CallExecutionState.resultKnown => 'result_known',
    CallExecutionState.rejected => 'rejected',
    CallExecutionState.outcomeUncertain => 'outcome_uncertain',
    CallExecutionState.reconciling => 'reconciling',
    CallExecutionState.verified => 'verified',
    CallExecutionState.unknown => 'unknown',
  };

  static CallExecutionState parse(Object? raw) {
    for (final state in CallExecutionState.values) {
      if (state.wire == raw) return state;
    }
    return CallExecutionState.unknown;
  }

  bool get isTerminal => switch (this) {
    CallExecutionState.resultKnown ||
    CallExecutionState.rejected ||
    CallExecutionState.verified ||
    CallExecutionState.unknown => true,
    _ => false,
  };
}

enum EffectExecutionState {
  declared,
  approved,
  mayHaveOccurred,
  observed,
  compensated,
  unknown;

  String get wire => switch (this) {
    EffectExecutionState.declared => 'declared',
    EffectExecutionState.approved => 'approved',
    EffectExecutionState.mayHaveOccurred => 'may_have_occurred',
    EffectExecutionState.observed => 'observed',
    EffectExecutionState.compensated => 'compensated',
    EffectExecutionState.unknown => 'unknown',
  };

  static EffectExecutionState parse(Object? raw) {
    for (final state in EffectExecutionState.values) {
      if (state.wire == raw) return state;
    }
    return EffectExecutionState.unknown;
  }

  bool get isTerminal =>
      this == EffectExecutionState.observed ||
      this == EffectExecutionState.compensated ||
      this == EffectExecutionState.unknown;
}

enum CancellationState { none, requested, confirmed, unknown }

extension CancellationStateWire on CancellationState {
  String get wire => name;
  static CancellationState parse(Object? raw) =>
      CancellationState.values.firstWhere(
        (value) => value.name == raw,
        orElse: () => CancellationState.unknown,
      );
}

enum TaskEventKind {
  prompt,
  steer,
  cancel,
  resume,
  approvalResult,
  remoteTaskUpdate,
  checkpoint,
  callUpdate,
  effectUpdate,
  leaseUpdate;

  String get wire => switch (this) {
    TaskEventKind.prompt => 'prompt',
    TaskEventKind.steer => 'steer',
    TaskEventKind.cancel => 'cancel',
    TaskEventKind.resume => 'resume',
    TaskEventKind.approvalResult => 'approval_result',
    TaskEventKind.remoteTaskUpdate => 'remote_task_update',
    TaskEventKind.checkpoint => 'checkpoint',
    TaskEventKind.callUpdate => 'call_update',
    TaskEventKind.effectUpdate => 'effect_update',
    TaskEventKind.leaseUpdate => 'lease_update',
  };

  static TaskEventKind parse(Object? raw) {
    for (final kind in TaskEventKind.values) {
      if (kind.wire == raw) return kind;
    }
    throw FormatException('unknown task event kind: $raw');
  }

  bool get requiresTarget => this != TaskEventKind.prompt;
}

Object? _freezeValue(Object? value) {
  if (value is Map) {
    return Map<String, Object?>.unmodifiable(
      value.map((key, item) => MapEntry('$key', _freezeValue(item))),
    );
  }
  if (value is List) {
    return List<Object?>.unmodifiable(value.map(_freezeValue));
  }
  return value;
}

Map<String, Object?> _freezeMap(Map<String, Object?> source) =>
    Map<String, Object?>.unmodifiable(
      source.map((key, value) => MapEntry(key, _freezeValue(value))),
    );

Map<String, dynamic> _readMap(String key, Map<String, dynamic> json) {
  final raw = json[key];
  if (raw is! Map) throw FormatException('$key must be an object');
  return Map<String, dynamic>.from(raw);
}

List<Object?> _readList(String key, Map<String, dynamic> json) {
  final raw = json[key];
  if (raw is! List) throw FormatException('$key must be an array');
  return raw;
}

int _readInt(Map<String, dynamic> json, String key, [int fallback = 0]) {
  final value = json[key];
  return value is num ? value.toInt() : fallback;
}

String _readString(
  Map<String, dynamic> json,
  String key, [
  String fallback = '',
]) {
  final value = json[key];
  return value is String ? value : fallback;
}

String? _readNullableString(Map<String, dynamic> json, String key) {
  final value = json[key];
  return value is String ? value : null;
}

/// Canonical JSON is the dedupe/approval comparison representation. Object key
/// order is normalized recursively; arrays retain their meaningful order.
String canonicalTaskJson(Object? value) {
  String encode(Object? node) {
    if (node is Map) {
      final keys = node.keys.map((key) => '$key').toList()..sort();
      return '{${keys.map((key) => '${jsonEncode(key)}:${encode(node[key])}').join(',')}}';
    }
    if (node is List) return '[${node.map(encode).join(',')}]';
    if (node is double) {
      if (node.isNaN || node.isInfinite) {
        throw const FormatException(
          'canonical JSON cannot contain NaN/Infinity',
        );
      }
      if (node == node.roundToDouble()) return node.toInt().toString();
    }
    return jsonEncode(node);
  }

  return encode(value);
}

/// `argsDigest` is a SHA-256 hex digest of canonical arguments, not a display
/// summary. The digest binds one exact call; raw args stay out of task tables.
final class TaskRecord {
  TaskRecord({
    required this.id,
    required this.sessionId,
    required this.origin,
    required this.route,
    required this.ownerId,
    required this.ownerEpoch,
    required this.createdAt,
    required this.updatedAt,
    this.execution = TaskExecutionState.queued,
    this.verdict = TaskVerdict.none,
    this.endReason = TaskEndReason.accepted,
    this.reason = '',
    this.nextAction = '',
    this.targetDeviceId = '',
    this.privacyTier = 'default',
    this.policyVersion = '',
    List<String> acceptanceCriteria = const <String>[],
    this.summary = '',
    this.currentRunId,
    this.cancellation = CancellationState.none,
    this.schemaVersion = 1,
  }) : acceptanceCriteria = List<String>.unmodifiable(acceptanceCriteria),
       assert(ownerEpoch >= 0),
       assert(schemaVersion == 1);

  final TaskId id;
  final String sessionId;
  final TaskOrigin origin;
  final TaskRoute route;
  final String ownerId;
  final int ownerEpoch;
  final int createdAt;
  final int updatedAt;
  final TaskExecutionState execution;
  final TaskVerdict verdict;
  final TaskEndReason endReason;
  final String reason;
  final String nextAction;
  final String targetDeviceId;
  final String privacyTier;
  final String policyVersion;
  final List<String> acceptanceCriteria;
  final String summary;
  final RunId? currentRunId;
  final CancellationState cancellation;
  final int schemaVersion;

  bool get isSettled => execution.isTerminal;

  TaskRecord copyWith({
    TaskExecutionState? execution,
    TaskVerdict? verdict,
    TaskEndReason? endReason,
    String? reason,
    String? nextAction,
    int? updatedAt,
    RunId? currentRunId,
    CancellationState? cancellation,
    String? summary,
    String? policyVersion,
  }) => TaskRecord(
    id: id,
    sessionId: sessionId,
    origin: origin,
    route: route,
    ownerId: ownerId,
    ownerEpoch: ownerEpoch,
    createdAt: createdAt,
    updatedAt: updatedAt ?? this.updatedAt,
    execution: execution ?? this.execution,
    verdict: verdict ?? this.verdict,
    endReason: endReason ?? this.endReason,
    reason: reason ?? this.reason,
    nextAction: nextAction ?? this.nextAction,
    targetDeviceId: targetDeviceId,
    privacyTier: privacyTier,
    policyVersion: policyVersion ?? this.policyVersion,
    acceptanceCriteria: acceptanceCriteria,
    summary: summary ?? this.summary,
    currentRunId: currentRunId ?? this.currentRunId,
    cancellation: cancellation ?? this.cancellation,
    schemaVersion: schemaVersion,
  );

  Map<String, dynamic> toJson() => <String, dynamic>{
    'schema_version': schemaVersion,
    'task_id': id.toJson(),
    'session_id': sessionId,
    'origin': origin.wire,
    'route': route.wire,
    'owner_id': ownerId,
    'owner_epoch': ownerEpoch,
    'created_at': createdAt,
    'updated_at': updatedAt,
    'execution': execution.wire,
    'verdict': verdict.wire,
    'end_reason': endReason.wire,
    'reason': reason,
    'next_action': nextAction,
    'target_device_id': targetDeviceId,
    'privacy_tier': privacyTier,
    'policy_version': policyVersion,
    'acceptance_criteria': acceptanceCriteria,
    'summary': summary,
    'current_run_id': currentRunId?.toJson(),
    'cancellation': cancellation.wire,
  };

  factory TaskRecord.fromJson(Map<String, dynamic> json) {
    if (_readInt(json, 'schema_version', 1) != 1) {
      throw const FormatException('unsupported task schema version');
    }
    final criteria = _readList('acceptance_criteria', json);
    if (criteria.any((item) => item is! String)) {
      throw const FormatException('acceptance_criteria must contain strings');
    }
    return TaskRecord(
      id: TaskId.fromJson(json['task_id']),
      sessionId: _readString(json, 'session_id'),
      origin: TaskOriginWire.parse(json['origin']),
      route: TaskRoute.parse(json['route']),
      ownerId: _readString(json, 'owner_id'),
      ownerEpoch: _readInt(json, 'owner_epoch'),
      createdAt: _readInt(json, 'created_at'),
      updatedAt: _readInt(json, 'updated_at'),
      execution: TaskExecutionState.parse(json['execution']),
      verdict: TaskVerdictWire.parse(json['verdict']),
      endReason: TaskEndReason.parse(json['end_reason']),
      reason: _readString(json, 'reason'),
      nextAction: _readString(json, 'next_action'),
      targetDeviceId: _readString(json, 'target_device_id'),
      privacyTier: _readString(json, 'privacy_tier', 'default'),
      policyVersion: _readString(json, 'policy_version'),
      acceptanceCriteria: List<String>.from(criteria),
      summary: _readString(json, 'summary'),
      currentRunId: json['current_run_id'] == null
          ? null
          : RunId.fromJson(json['current_run_id']),
      cancellation: CancellationStateWire.parse(json['cancellation']),
    );
  }
}

final class RunRecord {
  RunRecord({
    required this.id,
    required this.taskId,
    required this.runNo,
    required this.entryRoute,
    required Map<String, Object?> driverSnapshot,
    required Map<String, Object?> modelSnapshot,
    required this.startedAt,
    required this.updatedAt,
    this.state = TaskExecutionState.preparing,
    this.endReason = TaskEndReason.accepted,
    this.checkpointId,
    this.ownerId = '',
    this.ownerEpoch = 0,
    this.schemaVersion = 1,
  }) : driverSnapshot = _freezeMap(driverSnapshot),
       modelSnapshot = _freezeMap(modelSnapshot),
       assert(ownerEpoch >= 0),
       assert(runNo >= 1);

  final RunId id;
  final TaskId taskId;
  final int runNo;
  final TaskRoute entryRoute;
  final Map<String, Object?> driverSnapshot;
  final Map<String, Object?> modelSnapshot;
  final int startedAt;
  final int updatedAt;
  final TaskExecutionState state;
  final TaskEndReason endReason;
  final CheckpointId? checkpointId;
  final String ownerId;
  final int ownerEpoch;
  final int schemaVersion;

  RunRecord copyWith({
    TaskExecutionState? state,
    TaskEndReason? endReason,
    CheckpointId? checkpointId,
    Map<String, Object?>? modelSnapshot,
    int? updatedAt,
  }) => RunRecord(
    id: id,
    taskId: taskId,
    runNo: runNo,
    entryRoute: entryRoute,
    driverSnapshot: driverSnapshot,
    modelSnapshot: modelSnapshot ?? this.modelSnapshot,
    startedAt: startedAt,
    updatedAt: updatedAt ?? this.updatedAt,
    state: state ?? this.state,
    endReason: endReason ?? this.endReason,
    checkpointId: checkpointId ?? this.checkpointId,
    ownerId: ownerId,
    ownerEpoch: ownerEpoch,
  );

  Map<String, dynamic> toJson() => <String, dynamic>{
    'schema_version': schemaVersion,
    'run_id': id.toJson(),
    'task_id': taskId.toJson(),
    'run_no': runNo,
    'entry_route': entryRoute.wire,
    'driver_snapshot': driverSnapshot,
    'model_snapshot': modelSnapshot,
    'started_at': startedAt,
    'updated_at': updatedAt,
    'state': state.wire,
    'end_reason': endReason.wire,
    'checkpoint_id': checkpointId?.toJson(),
    'owner_id': ownerId,
    'owner_epoch': ownerEpoch,
  };

  factory RunRecord.fromJson(Map<String, dynamic> json) {
    if (_readInt(json, 'schema_version', 1) != 1) {
      throw const FormatException('unsupported run schema version');
    }
    return RunRecord(
      id: RunId.fromJson(json['run_id']),
      taskId: TaskId.fromJson(json['task_id']),
      runNo: _readInt(json, 'run_no'),
      entryRoute: TaskRoute.parse(json['entry_route']),
      driverSnapshot: _readMap('driver_snapshot', json),
      modelSnapshot: _readMap('model_snapshot', json),
      startedAt: _readInt(json, 'started_at'),
      updatedAt: _readInt(json, 'updated_at'),
      state: TaskExecutionState.parse(json['state']),
      endReason: TaskEndReason.parse(json['end_reason']),
      checkpointId: json['checkpoint_id'] == null
          ? null
          : CheckpointId.fromJson(json['checkpoint_id']),
      ownerId: _readString(json, 'owner_id'),
      ownerEpoch: _readInt(json, 'owner_epoch'),
    );
  }
}

final class CallRecord {
  CallRecord({
    required this.id,
    required this.taskId,
    required this.runId,
    required this.tool,
    required this.argsDigest,
    required this.caller,
    required this.target,
    required this.createdAt,
    required this.updatedAt,
    this.state = CallExecutionState.planned,
    this.attempt = 1,
    this.authorizationId,
    this.reason = '',
    this.receiptJson,
    this.ownerId = '',
    this.ownerEpoch = 0,
    this.schemaVersion = 1,
  }) : assert(ownerEpoch >= 0),
       assert(attempt >= 1);

  final CallId id;
  final TaskId taskId;
  final RunId runId;
  final String tool;
  final String argsDigest;
  final String caller;
  final String target;
  final int createdAt;
  final int updatedAt;
  final CallExecutionState state;
  final int attempt;
  final String? authorizationId;
  final String reason;
  final Map<String, Object?>? receiptJson;
  final String ownerId;
  final int ownerEpoch;
  final int schemaVersion;

  CallRecord copyWith({
    CallExecutionState? state,
    String? reason,
    Map<String, Object?>? receiptJson,
    int? updatedAt,
    String? authorizationId,
  }) => CallRecord(
    id: id,
    taskId: taskId,
    runId: runId,
    tool: tool,
    argsDigest: argsDigest,
    caller: caller,
    target: target,
    createdAt: createdAt,
    updatedAt: updatedAt ?? this.updatedAt,
    state: state ?? this.state,
    attempt: attempt,
    authorizationId: authorizationId ?? this.authorizationId,
    reason: reason ?? this.reason,
    receiptJson: receiptJson == null
        ? this.receiptJson
        : _freezeMap(receiptJson),
    ownerId: ownerId,
    ownerEpoch: ownerEpoch,
  );

  Map<String, dynamic> toJson() => <String, dynamic>{
    'schema_version': schemaVersion,
    'call_id': id.toJson(),
    'task_id': taskId.toJson(),
    'run_id': runId.toJson(),
    'tool': tool,
    'args_digest': argsDigest,
    'caller': caller,
    'target': target,
    'created_at': createdAt,
    'updated_at': updatedAt,
    'state': state.wire,
    'attempt': attempt,
    'authorization_id': authorizationId,
    'reason': reason,
    'receipt_json': receiptJson,
    'owner_id': ownerId,
    'owner_epoch': ownerEpoch,
  };

  factory CallRecord.fromJson(Map<String, dynamic> json) {
    if (_readInt(json, 'schema_version', 1) != 1) {
      throw const FormatException('unsupported call schema version');
    }
    final receipt = json['receipt_json'];
    return CallRecord(
      id: CallId.fromJson(json['call_id']),
      taskId: TaskId.fromJson(json['task_id']),
      runId: RunId.fromJson(json['run_id']),
      tool: _readString(json, 'tool'),
      argsDigest: _readString(json, 'args_digest'),
      caller: _readString(json, 'caller'),
      target: _readString(json, 'target'),
      createdAt: _readInt(json, 'created_at'),
      updatedAt: _readInt(json, 'updated_at'),
      state: CallExecutionState.parse(json['state']),
      attempt: _readInt(json, 'attempt', 1),
      authorizationId: _readNullableString(json, 'authorization_id'),
      reason: _readString(json, 'reason'),
      receiptJson: receipt == null ? null : _readMap('receipt_json', json),
      ownerId: _readString(json, 'owner_id'),
      ownerEpoch: _readInt(json, 'owner_epoch'),
    );
  }
}

final class EffectRecord {
  EffectRecord({
    required this.id,
    required this.callId,
    required this.taskId,
    required this.runId,
    required this.target,
    required this.createdAt,
    required this.updatedAt,
    this.state = EffectExecutionState.declared,
    this.irreversible = false,
    this.externallyVisible = false,
    this.startedBoundaryAt,
    this.receiptJson,
    this.verification = 'unverified',
    this.compensationOf,
    this.reason = '',
    this.ownerId = '',
    this.ownerEpoch = 0,
    this.schemaVersion = 1,
  }) : assert(ownerEpoch >= 0);

  final EffectId id;
  final CallId callId;
  final TaskId taskId;
  final RunId runId;
  final String target;
  final int createdAt;
  final int updatedAt;
  final EffectExecutionState state;
  final bool irreversible;
  final bool externallyVisible;
  final int? startedBoundaryAt;
  final Map<String, Object?>? receiptJson;
  final String verification;
  final EffectId? compensationOf;
  final String reason;
  final String ownerId;
  final int ownerEpoch;
  final int schemaVersion;

  EffectRecord copyWith({
    EffectExecutionState? state,
    int? updatedAt,
    int? startedBoundaryAt,
    Map<String, Object?>? receiptJson,
    String? verification,
    String? reason,
  }) => EffectRecord(
    id: id,
    callId: callId,
    taskId: taskId,
    runId: runId,
    target: target,
    createdAt: createdAt,
    updatedAt: updatedAt ?? this.updatedAt,
    state: state ?? this.state,
    irreversible: irreversible,
    externallyVisible: externallyVisible,
    startedBoundaryAt: startedBoundaryAt ?? this.startedBoundaryAt,
    receiptJson: receiptJson == null
        ? this.receiptJson
        : _freezeMap(receiptJson),
    verification: verification ?? this.verification,
    compensationOf: compensationOf,
    reason: reason ?? this.reason,
    ownerId: ownerId,
    ownerEpoch: ownerEpoch,
  );

  Map<String, dynamic> toJson() => <String, dynamic>{
    'schema_version': schemaVersion,
    'effect_id': id.toJson(),
    'call_id': callId.toJson(),
    'task_id': taskId.toJson(),
    'run_id': runId.toJson(),
    'target': target,
    'created_at': createdAt,
    'updated_at': updatedAt,
    'state': state.wire,
    'irreversible': irreversible,
    'externally_visible': externallyVisible,
    'started_boundary_at': startedBoundaryAt,
    'receipt_json': receiptJson,
    'verification': verification,
    'compensation_of': compensationOf?.toJson(),
    'reason': reason,
    'owner_id': ownerId,
    'owner_epoch': ownerEpoch,
  };

  factory EffectRecord.fromJson(Map<String, dynamic> json) {
    if (_readInt(json, 'schema_version', 1) != 1) {
      throw const FormatException('unsupported effect schema version');
    }
    return EffectRecord(
      id: EffectId.fromJson(json['effect_id']),
      callId: CallId.fromJson(json['call_id']),
      taskId: TaskId.fromJson(json['task_id']),
      runId: RunId.fromJson(json['run_id']),
      target: _readString(json, 'target'),
      createdAt: _readInt(json, 'created_at'),
      updatedAt: _readInt(json, 'updated_at'),
      state: EffectExecutionState.parse(json['state']),
      irreversible: json['irreversible'] == true,
      externallyVisible: json['externally_visible'] == true,
      startedBoundaryAt: json['started_boundary_at'] is num
          ? (json['started_boundary_at'] as num).toInt()
          : null,
      receiptJson: json['receipt_json'] == null
          ? null
          : _readMap('receipt_json', json),
      verification: _readString(json, 'verification', 'unverified'),
      compensationOf: json['compensation_of'] == null
          ? null
          : EffectId.fromJson(json['compensation_of']),
      reason: _readString(json, 'reason'),
      ownerId: _readString(json, 'owner_id'),
      ownerEpoch: _readInt(json, 'owner_epoch'),
    );
  }
}

final class CheckpointRecord {
  CheckpointRecord({
    required this.id,
    required this.taskId,
    required this.runId,
    required this.eventSequence,
    required this.createdAt,
    required this.contentDigest,
    List<CallId> pendingCallIds = const <CallId>[],
    List<EffectId> pendingEffectIds = const <EffectId>[],
    List<LeaseId> pendingLeaseIds = const <LeaseId>[],
    List<String> approvalIds = const <String>[],
    this.ownerId = '',
    this.ownerEpoch = 0,
    this.schemaVersion = 1,
  }) : pendingCallIds = List<CallId>.unmodifiable(pendingCallIds),
       pendingEffectIds = List<EffectId>.unmodifiable(pendingEffectIds),
       pendingLeaseIds = List<LeaseId>.unmodifiable(pendingLeaseIds),
       approvalIds = List<String>.unmodifiable(approvalIds),
       assert(eventSequence >= 0),
       assert(ownerEpoch >= 0);

  final CheckpointId id;
  final TaskId taskId;
  final RunId runId;
  final int eventSequence;
  final int createdAt;
  final String contentDigest;
  final List<CallId> pendingCallIds;
  final List<EffectId> pendingEffectIds;
  final List<LeaseId> pendingLeaseIds;
  final List<String> approvalIds;
  final String ownerId;
  final int ownerEpoch;
  final int schemaVersion;

  Map<String, dynamic> toJson() => <String, dynamic>{
    'schema_version': schemaVersion,
    'checkpoint_id': id.toJson(),
    'task_id': taskId.toJson(),
    'run_id': runId.toJson(),
    'event_sequence': eventSequence,
    'created_at': createdAt,
    'content_digest': contentDigest,
    'pending_call_ids': pendingCallIds.map((id) => id.toJson()).toList(),
    'pending_effect_ids': pendingEffectIds.map((id) => id.toJson()).toList(),
    'pending_lease_ids': pendingLeaseIds.map((id) => id.toJson()).toList(),
    'approval_ids': approvalIds,
    'owner_id': ownerId,
    'owner_epoch': ownerEpoch,
  };

  factory CheckpointRecord.fromJson(Map<String, dynamic> json) {
    if (_readInt(json, 'schema_version', 1) != 1) {
      throw const FormatException('unsupported checkpoint schema version');
    }
    List<T> ids<T>(String key, T Function(Object?) parse) =>
        _readList(key, json).map(parse).toList(growable: false);
    final approvals = _readList('approval_ids', json);
    if (approvals.any((id) => id is! String)) {
      throw const FormatException('approval_ids must contain strings');
    }
    return CheckpointRecord(
      id: CheckpointId.fromJson(json['checkpoint_id']),
      taskId: TaskId.fromJson(json['task_id']),
      runId: RunId.fromJson(json['run_id']),
      eventSequence: _readInt(json, 'event_sequence'),
      createdAt: _readInt(json, 'created_at'),
      contentDigest: _readString(json, 'content_digest'),
      pendingCallIds: ids('pending_call_ids', CallId.fromJson),
      pendingEffectIds: ids('pending_effect_ids', EffectId.fromJson),
      pendingLeaseIds: ids('pending_lease_ids', LeaseId.fromJson),
      approvalIds: List<String>.from(approvals),
      ownerId: _readString(json, 'owner_id'),
      ownerEpoch: _readInt(json, 'owner_epoch'),
    );
  }
}

enum LeaseState { active, reconciling, released, revoked, expired, unknown }

extension LeaseStateWire on LeaseState {
  String get wire => name;
  static LeaseState parse(Object? raw) => LeaseState.values.firstWhere(
    (value) => value.name == raw,
    orElse: () => LeaseState.unknown,
  );
}

final class LeaseRecord {
  LeaseRecord({
    required this.id,
    required this.resourceKey,
    required this.holderId,
    required this.taskId,
    required this.runId,
    required this.ownerEpoch,
    required this.grantedAt,
    required this.expiresAt,
    this.state = LeaseState.active,
    this.renewedAt,
    this.releasedAt,
    this.revocationReason = '',
    this.reconciliation = '',
    this.schemaVersion = 1,
  }) : assert(expiresAt > grantedAt),
       assert(ownerEpoch >= 0);

  final LeaseId id;
  final String resourceKey;
  final String holderId;
  final TaskId taskId;
  final RunId runId;
  final int ownerEpoch;
  final int grantedAt;
  final int expiresAt;
  final LeaseState state;
  final int? renewedAt;
  final int? releasedAt;
  final String revocationReason;
  final String reconciliation;
  final int schemaVersion;

  bool get isExpiredAt {
    final now = DateTime.now().millisecondsSinceEpoch;
    return now >= expiresAt;
  }

  bool isExpired(int nowMs) => nowMs >= expiresAt;

  LeaseRecord copyWith({
    LeaseState? state,
    int? expiresAt,
    int? renewedAt,
    int? releasedAt,
    String? revocationReason,
    String? reconciliation,
  }) => LeaseRecord(
    id: id,
    resourceKey: resourceKey,
    holderId: holderId,
    taskId: taskId,
    runId: runId,
    ownerEpoch: ownerEpoch,
    grantedAt: grantedAt,
    expiresAt: expiresAt ?? this.expiresAt,
    state: state ?? this.state,
    renewedAt: renewedAt ?? this.renewedAt,
    releasedAt: releasedAt ?? this.releasedAt,
    revocationReason: revocationReason ?? this.revocationReason,
    reconciliation: reconciliation ?? this.reconciliation,
  );

  /// Expiry removes admission authority; it is not evidence that the old action
  /// stopped. Reconciliation is an explicit transition, never a clock side effect.
  bool get canAdmit => state == LeaseState.active;

  Map<String, dynamic> toJson() => <String, dynamic>{
    'schema_version': schemaVersion,
    'lease_id': id.toJson(),
    'resource_key': resourceKey,
    'holder_id': holderId,
    'task_id': taskId.toJson(),
    'run_id': runId.toJson(),
    'owner_epoch': ownerEpoch,
    'granted_at': grantedAt,
    'expires_at': expiresAt,
    'state': state.wire,
    'renewed_at': renewedAt,
    'released_at': releasedAt,
    'revocation_reason': revocationReason,
    'reconciliation': reconciliation,
  };

  factory LeaseRecord.fromJson(Map<String, dynamic> json) {
    if (_readInt(json, 'schema_version', 1) != 1) {
      throw const FormatException('unsupported lease schema version');
    }
    return LeaseRecord(
      id: LeaseId.fromJson(json['lease_id']),
      resourceKey: _readString(json, 'resource_key'),
      holderId: _readString(json, 'holder_id'),
      taskId: TaskId.fromJson(json['task_id']),
      runId: RunId.fromJson(json['run_id']),
      ownerEpoch: _readInt(json, 'owner_epoch'),
      grantedAt: _readInt(json, 'granted_at'),
      expiresAt: _readInt(json, 'expires_at'),
      state: LeaseStateWire.parse(json['state']),
      renewedAt: json['renewed_at'] is num
          ? (json['renewed_at'] as num).toInt()
          : null,
      releasedAt: json['released_at'] is num
          ? (json['released_at'] as num).toInt()
          : null,
      revocationReason: _readString(json, 'revocation_reason'),
      reconciliation: _readString(json, 'reconciliation'),
    );
  }
}

final class TaskEvent {
  TaskEvent({
    required this.id,
    required this.kind,
    required this.route,
    required this.atMs,
    required Map<String, Object?> payload,
    this.targetTaskId,
    this.ownerId = '',
    this.ownerEpoch = 0,
    this.sequence = 0,
    this.schemaVersion = 1,
  }) : payload = _freezeMap(payload),
       assert(ownerEpoch >= 0),
       assert(sequence >= 0),
       assert(
         kind != TaskEventKind.prompt || targetTaskId == null,
         'prompt creates a task and cannot be retargeted',
       ),
       assert(
         kind == TaskEventKind.prompt || targetTaskId != null,
         'non-prompt events require targetTaskId',
       );

  final EventId id;
  final TaskEventKind kind;
  final TaskRoute route;
  final int atMs;
  final Map<String, Object?> payload;
  final TaskId? targetTaskId;
  final String ownerId;
  final int ownerEpoch;
  final int sequence;
  final int schemaVersion;

  /// Canonical content includes the target binding, owner epoch and sequence.
  /// atMs is part of the event identity: reuse with a different timestamp is a
  /// conflict, not a harmless replay.
  String get canonicalContent => canonicalTaskJson(toJson());

  Map<String, dynamic> toJson() => <String, dynamic>{
    'schema_version': schemaVersion,
    'event_id': id.toJson(),
    'kind': kind.wire,
    'route': route.wire,
    'at_ms': atMs,
    'payload': payload,
    'target_task_id': targetTaskId?.toJson(),
    'owner_id': ownerId,
    'owner_epoch': ownerEpoch,
    'sequence': sequence,
  };

  factory TaskEvent.fromJson(Map<String, dynamic> json) {
    if (_readInt(json, 'schema_version', 1) != 1) {
      throw const FormatException('unsupported event schema version');
    }
    final kind = TaskEventKind.parse(json['kind']);
    return TaskEvent(
      id: EventId.fromJson(json['event_id']),
      kind: kind,
      route: TaskRoute.parse(json['route']),
      atMs: _readInt(json, 'at_ms'),
      payload: _readMap('payload', json),
      targetTaskId: json['target_task_id'] == null
          ? null
          : TaskId.fromJson(json['target_task_id']),
      ownerId: _readString(json, 'owner_id'),
      ownerEpoch: _readInt(json, 'owner_epoch'),
      sequence: _readInt(json, 'sequence'),
    );
  }
}

enum ActionApprovalState { pending, approved, denied, expired, consumed }

extension ActionApprovalStateWire on ActionApprovalState {
  String get wire => name;
  static ActionApprovalState parse(Object? raw) =>
      ActionApprovalState.values.firstWhere(
        (value) => value.name == raw,
        orElse: () => ActionApprovalState.expired,
      );
}

/// One grant, one exact action. No raw tool arguments or message bodies.
final class ActionApprovalRecord {
  ActionApprovalRecord({
    required this.id,
    required this.taskId,
    required this.runId,
    required this.callId,
    required this.tool,
    required this.argsDigest,
    required this.target,
    required this.policyVersion,
    required this.createdAt,
    required this.expiresAt,
    this.state = ActionApprovalState.pending,
    this.decidedAt,
    this.decidedBy,
    this.consumedAt,
    this.schemaVersion = 1,
  }) : assert(expiresAt > createdAt),
       assert(schemaVersion == 1);

  final String id;
  final TaskId taskId;
  final RunId runId;
  final CallId callId;
  final String tool;
  final String argsDigest;
  final String target;
  final String policyVersion;
  final int createdAt;
  final int expiresAt;
  final ActionApprovalState state;
  final int? decidedAt;
  final String? decidedBy;
  final int? consumedAt;
  final int schemaVersion;

  ActionApprovalRecord copyWith({
    ActionApprovalState? state,
    int? decidedAt,
    String? decidedBy,
    int? consumedAt,
  }) => ActionApprovalRecord(
    id: id,
    taskId: taskId,
    runId: runId,
    callId: callId,
    tool: tool,
    argsDigest: argsDigest,
    target: target,
    policyVersion: policyVersion,
    createdAt: createdAt,
    expiresAt: expiresAt,
    state: state ?? this.state,
    decidedAt: decidedAt ?? this.decidedAt,
    decidedBy: decidedBy ?? this.decidedBy,
    consumedAt: consumedAt ?? this.consumedAt,
  );

  Map<String, dynamic> toJson() => <String, dynamic>{
    'schema_version': schemaVersion,
    'approval_id': id,
    'task_id': taskId.toJson(),
    'run_id': runId.toJson(),
    'call_id': callId.toJson(),
    'tool': tool,
    'args_digest': argsDigest,
    'target': target,
    'policy_version': policyVersion,
    'created_at': createdAt,
    'expires_at': expiresAt,
    'state': state.wire,
    'decided_at': decidedAt,
    'decided_by': decidedBy,
    'consumed_at': consumedAt,
  };

  factory ActionApprovalRecord.fromJson(Map<String, dynamic> json) {
    if (_readInt(json, 'schema_version', 1) != 1) {
      throw const FormatException('unsupported approval schema version');
    }
    return ActionApprovalRecord(
      id: _readString(json, 'approval_id'),
      taskId: TaskId.fromJson(json['task_id']),
      runId: RunId.fromJson(json['run_id']),
      callId: CallId.fromJson(json['call_id']),
      tool: _readString(json, 'tool'),
      argsDigest: _readString(json, 'args_digest'),
      target: _readString(json, 'target'),
      policyVersion: _readString(json, 'policy_version'),
      createdAt: _readInt(json, 'created_at'),
      expiresAt: _readInt(json, 'expires_at'),
      state: ActionApprovalStateWire.parse(json['state']),
      decidedAt: json['decided_at'] is num
          ? (json['decided_at'] as num).toInt()
          : null,
      decidedBy: _readNullableString(json, 'decided_by'),
      consumedAt: json['consumed_at'] is num
          ? (json['consumed_at'] as num).toInt()
          : null,
    );
  }
}

/// The stored envelope plus the server-assigned task binding. A prompt's
/// original canonical content may have no target; admission binds it separately
/// without rewriting the event identity or pretending the sender supplied it.
final class StoredTaskEvent {
  const StoredTaskEvent({
    required this.event,
    required this.boundTaskId,
    required this.acknowledged,
  });

  final TaskEvent event;
  final TaskId? boundTaskId;
  final bool acknowledged;
}

/// A durable inbox acceptance. An ack is a fact about committed storage, never
/// a claim that an executor has started or completed the event.
enum InboxAcceptanceStatus { accepted, duplicate, conflict, rejected }

final class InboxAcceptance {
  const InboxAcceptance({
    required this.status,
    required this.eventId,
    this.acknowledged = false,
    this.reason = '',
  });

  final InboxAcceptanceStatus status;
  final EventId eventId;
  final bool acknowledged;
  final String reason;
}

enum LeaseAcquisitionStatus { acquired, busy, reconciliationRequired, conflict }

final class LeaseAcquisition {
  const LeaseAcquisition({
    required this.status,
    this.lease,
    this.blockingLeaseId,
    this.reason = '',
  });
  final LeaseAcquisitionStatus status;
  final LeaseRecord? lease;
  final LeaseId? blockingLeaseId;
  final String reason;
}

final class TaskAdmission {
  const TaskAdmission.accepted(this.task, this.run)
    : conflict = false,
      reason = '';

  const TaskAdmission.conflict(this.task, this.reason)
    : run = null,
      conflict = true;

  final TaskRecord task;
  final RunRecord? run;
  final bool conflict;
  final String reason;
}
