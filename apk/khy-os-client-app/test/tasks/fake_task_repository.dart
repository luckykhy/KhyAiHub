// Deterministic in-memory TaskRepository used only by task-runtime unit tests.
// It models committed acknowledgements and atomic lease admission without a
// Flutter binding or a device database.
library;

import 'package:khy_os_client/core/tasks/task_models.dart';
import 'package:khy_os_client/core/tasks/task_store.dart';

final class FakeTaskRepository implements TaskRepository {
  final Map<String, TaskRecord> _tasks = <String, TaskRecord>{};
  final Map<String, RunRecord> _runs = <String, RunRecord>{};
  final Map<String, CallRecord> _calls = <String, CallRecord>{};
  final Map<String, EffectRecord> _effects = <String, EffectRecord>{};
  final Map<String, CheckpointRecord> _checkpoints =
      <String, CheckpointRecord>{};
  final Map<String, LeaseRecord> _leases = <String, LeaseRecord>{};
  final Map<String, ActionApprovalRecord> _approvals =
      <String, ActionApprovalRecord>{};
  final Map<String, StoredTaskEvent> _inbox = <String, StoredTaskEvent>{};
  final Map<String, String> _canonical = <String, String>{};
  final List<TaskEvent> _events = <TaskEvent>[];

  @override
  Future<TaskRecord?> findTask(TaskId id) async => _tasks[id.value];

  @override
  Future<List<TaskRecord>> listTasks({
    String? ownerId,
    int? ownerEpoch,
    TaskExecutionState? state,
    int limit = 100,
  }) async {
    final rows = _tasks.values.where(
      (task) =>
          (ownerId == null || task.ownerId == ownerId) &&
          (ownerEpoch == null || task.ownerEpoch == ownerEpoch) &&
          (state == null || task.execution == state),
    );
    final ordered = rows.toList()
      ..sort((a, b) => b.updatedAt.compareTo(a.updatedAt));
    return ordered.take(limit).toList(growable: false);
  }

  @override
  Future<RunRecord?> findRun(RunId id) async => _runs[id.value];

  @override
  Future<List<RunRecord>> listRuns(TaskId taskId) async => _runs.values
      .where((run) => run.taskId.value == taskId.value)
      .toList(growable: false);

  @override
  Future<CallRecord?> findCall(CallId id) async => _calls[id.value];

  @override
  Future<List<CallRecord>> listCalls(RunId runId) async => _calls.values
      .where((call) => call.runId.value == runId.value)
      .toList(growable: false);

  @override
  Future<EffectRecord?> findEffect(EffectId id) async => _effects[id.value];

  @override
  Future<List<EffectRecord>> listEffects(TaskId taskId) async => _effects.values
      .where((effect) => effect.taskId.value == taskId.value)
      .toList(growable: false);

  @override
  Future<CheckpointRecord?> findCheckpoint(CheckpointId id) async =>
      _checkpoints[id.value];

  @override
  Future<List<CheckpointRecord>> listCheckpoints(TaskId taskId) async =>
      _checkpoints.values
          .where((checkpoint) => checkpoint.taskId.value == taskId.value)
          .toList(growable: false);

  @override
  Future<LeaseRecord?> findLease(LeaseId id) async => _leases[id.value];

  @override
  Future<List<LeaseRecord>> listLeases(String resourceKey) async => _leases
      .values
      .where((lease) => lease.resourceKey == resourceKey)
      .toList(growable: false);

  @override
  Future<ActionApprovalRecord?> findApproval(String id) async => _approvals[id];

  @override
  Future<List<ActionApprovalRecord>> listApprovals(CallId callId) async =>
      _approvals.values
          .where((grant) => grant.callId.value == callId.value)
          .toList(growable: false);

  @override
  Future<List<TaskEvent>> listEvents(TaskId taskId) async => _events
      .where((event) => event.targetTaskId?.value == taskId.value)
      .toList(growable: false);

  @override
  Future<StoredTaskEvent?> findInboxEvent(EventId id) async => _inbox[id.value];

  @override
  Future<TaskAdmission> admit({
    required TaskRecord task,
    required RunRecord run,
    TaskEvent? promptEvent,
    bool acknowledgePrompt = true,
  }) async {
    final prior = _tasks[task.id.value];
    if (prior != null) {
      return TaskAdmission.conflict(prior, 'task already admitted');
    }
    _tasks[task.id.value] = task;
    _runs[run.id.value] = run;
    if (promptEvent != null) {
      final accepted = await _accept(promptEvent);
      if (accepted.status == InboxAcceptanceStatus.conflict ||
          accepted.status == InboxAcceptanceStatus.rejected) {
        _tasks.remove(task.id.value);
        _runs.remove(run.id.value);
        throw StateError(accepted.reason);
      }
      final binding = await _bind(promptEvent.id, task.id);
      if (binding.status == InboxAcceptanceStatus.conflict) {
        _tasks.remove(task.id.value);
        _runs.remove(run.id.value);
        throw StateError(binding.reason);
      }
      if (acknowledgePrompt) await _ack(promptEvent.id);
    }
    return TaskAdmission.accepted(task, run);
  }

  @override
  Future<InboxAcceptance> acceptEvent(TaskEvent event) async => _accept(event);

  Future<InboxAcceptance> _accept(TaskEvent event) async {
    final canonical = event.canonicalContent;
    final existing = _inbox[event.id.value];
    if (existing != null) {
      if (_canonical[event.id.value] != canonical) {
        return InboxAcceptance(
          status: InboxAcceptanceStatus.conflict,
          eventId: event.id,
          reason: 'canonical content conflict',
        );
      }
      if (event.targetTaskId != null &&
          existing.boundTaskId != null &&
          existing.boundTaskId!.value != event.targetTaskId!.value) {
        return InboxAcceptance(
          status: InboxAcceptanceStatus.conflict,
          eventId: event.id,
          reason: 'target binding conflict',
        );
      }
      return InboxAcceptance(
        status: InboxAcceptanceStatus.duplicate,
        eventId: event.id,
        acknowledged: existing.acknowledged,
      );
    }
    if (event.targetTaskId != null &&
        !_tasks.containsKey(event.targetTaskId!.value)) {
      return InboxAcceptance(
        status: InboxAcceptanceStatus.rejected,
        eventId: event.id,
        reason: 'target task absent',
      );
    }
    _canonical[event.id.value] = canonical;
    _inbox[event.id.value] = StoredTaskEvent(
      event: event,
      boundTaskId: event.targetTaskId,
      acknowledged: true,
    );
    if (event.targetTaskId != null) _events.add(event);
    return InboxAcceptance(
      status: InboxAcceptanceStatus.accepted,
      eventId: event.id,
      acknowledged: true,
    );
  }

  @override
  Future<InboxAcceptance> acknowledgeEvent(EventId id) async => _ack(id);

  Future<InboxAcceptance> _ack(EventId id) async {
    final stored = _inbox[id.value];
    if (stored == null) {
      return InboxAcceptance(
        status: InboxAcceptanceStatus.rejected,
        eventId: id,
        reason: 'uncommitted event',
      );
    }
    _inbox[id.value] = StoredTaskEvent(
      event: stored.event,
      boundTaskId: stored.boundTaskId,
      acknowledged: true,
    );
    return InboxAcceptance(
      status: InboxAcceptanceStatus.accepted,
      eventId: id,
      acknowledged: true,
    );
  }

  @override
  Future<InboxAcceptance> bindPromptEvent(EventId id, TaskId taskId) async =>
      _bind(id, taskId);

  Future<InboxAcceptance> _bind(EventId id, TaskId taskId) async {
    final stored = _inbox[id.value];
    if (stored == null) {
      return InboxAcceptance(
        status: InboxAcceptanceStatus.rejected,
        eventId: id,
        reason: 'uncommitted prompt',
      );
    }
    if (stored.boundTaskId != null &&
        stored.boundTaskId!.value != taskId.value) {
      return InboxAcceptance(
        status: InboxAcceptanceStatus.conflict,
        eventId: id,
        reason: 'already bound',
      );
    }
    _inbox[id.value] = StoredTaskEvent(
      event: stored.event,
      boundTaskId: taskId,
      acknowledged: stored.acknowledged,
    );
    if (stored.event.kind == TaskEventKind.prompt) {
      _events.add(stored.event);
    }
    return InboxAcceptance(
      status: InboxAcceptanceStatus.accepted,
      eventId: id,
      acknowledged: stored.acknowledged,
    );
  }

  @override
  Future<void> saveTask(TaskRecord task) async {
    final prior = _tasks[task.id.value];
    if (prior == null) throw StateError('task absent');
    if (prior.ownerId != task.ownerId || prior.ownerEpoch != task.ownerEpoch) {
      throw StateError('stale task epoch');
    }
    _tasks[task.id.value] = task;
  }

  @override
  Future<void> saveRun(RunRecord run) async {
    final task = _tasks[run.taskId.value];
    if (task == null) throw StateError('task absent');
    final prior = _runs[run.id.value];
    if (prior != null && prior.ownerEpoch != run.ownerEpoch) {
      throw StateError('stale run epoch');
    }
    _runs[run.id.value] = run;
  }

  @override
  Future<void> saveCall(CallRecord call) async {
    if (!_runs.containsKey(call.runId.value)) throw StateError('run absent');
    _calls[call.id.value] = call;
  }

  @override
  Future<void> saveCallWithEffect({
    required CallRecord call,
    required EffectRecord effect,
  }) async {
    if (effect.callId.value != call.id.value ||
        effect.taskId.value != call.taskId.value ||
        effect.runId.value != call.runId.value) {
      throw StateError('effect/call binding mismatch');
    }
    _calls[call.id.value] = call;
    _effects[effect.id.value] = effect;
  }

  @override
  Future<void> saveEffect(EffectRecord effect) async {
    if (!_calls.containsKey(effect.callId.value)) {
      throw StateError('call absent');
    }
    _effects[effect.id.value] = effect;
  }

  @override
  Future<void> saveCheckpoint(CheckpointRecord checkpoint) async {
    if (!_runs.containsKey(checkpoint.runId.value)) {
      throw StateError('run absent');
    }
    _checkpoints[checkpoint.id.value] = checkpoint;
  }

  @override
  Future<void> saveLease(LeaseRecord lease) async {
    if (!_tasks.containsKey(lease.taskId.value)) {
      throw StateError('task absent');
    }
    _leases[lease.id.value] = lease;
  }

  @override
  Future<LeaseAcquisition> acquireLease(LeaseRecord lease) async {
    final existing = _leases[lease.id.value];
    if (existing != null) {
      return LeaseAcquisition(
        status: existing.state == LeaseState.active
            ? LeaseAcquisitionStatus.acquired
            : LeaseAcquisitionStatus.conflict,
        lease: existing,
      );
    }
    final blocker = _leases.values.where(
      (other) =>
          other.resourceKey == lease.resourceKey &&
          (other.state == LeaseState.active ||
              other.state == LeaseState.reconciling ||
              other.state == LeaseState.expired ||
              other.state == LeaseState.unknown),
    );
    if (blocker.isNotEmpty) {
      return LeaseAcquisition(
        status: blocker.first.state == LeaseState.active
            ? LeaseAcquisitionStatus.busy
            : LeaseAcquisitionStatus.reconciliationRequired,
        blockingLeaseId: blocker.first.id,
      );
    }
    _leases[lease.id.value] = lease;
    return LeaseAcquisition(
      status: LeaseAcquisitionStatus.acquired,
      lease: lease,
    );
  }

  @override
  Future<void> saveApproval(ActionApprovalRecord approval) async {
    if (!_calls.containsKey(approval.callId.value)) {
      throw StateError('call absent');
    }
    _approvals[approval.id] = approval;
  }

  @override
  Future<ActionApprovalRecord?> consumeApproval({
    required String id,
    required String taskId,
    required String runId,
    required String callId,
    required String tool,
    required String argsDigest,
    required String target,
    required String policyVersion,
    required int nowMs,
  }) async {
    final grant = _approvals[id];
    if (grant == null ||
        grant.state != ActionApprovalState.approved ||
        nowMs >= grant.expiresAt ||
        grant.taskId.value != taskId ||
        grant.runId.value != runId ||
        grant.callId.value != callId ||
        grant.tool != tool ||
        grant.argsDigest != argsDigest ||
        grant.target != target ||
        grant.policyVersion != policyVersion) {
      return null;
    }
    final consumed = grant.copyWith(
      state: ActionApprovalState.consumed,
      consumedAt: nowMs,
    );
    _approvals[id] = consumed;
    return consumed;
  }
}
