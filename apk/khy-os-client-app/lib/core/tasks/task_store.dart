// Durable task authority. The SQLite implementation fails closed: a failed
// mandatory write throws, unlike best-effort conversation/UI mirrors.
library;

import 'dart:convert';

import 'package:sqflite/sqflite.dart';

import 'task_models.dart';

/// Storage boundary shared by SQLite and deterministic in-memory tests.
///
/// Every method is durable before it returns. Callers must not dispatch a call
/// until saveCall and any required saveEffect boundary have completed.
abstract class TaskRepository {
  Future<TaskRecord?> findTask(TaskId id);
  Future<List<TaskRecord>> listTasks({
    String? ownerId,
    int? ownerEpoch,
    TaskExecutionState? state,
    int limit = 100,
  });
  Future<RunRecord?> findRun(RunId id);
  Future<List<RunRecord>> listRuns(TaskId taskId);
  Future<CallRecord?> findCall(CallId id);
  Future<List<CallRecord>> listCalls(RunId runId);
  Future<EffectRecord?> findEffect(EffectId id);
  Future<List<EffectRecord>> listEffects(TaskId taskId);
  Future<CheckpointRecord?> findCheckpoint(CheckpointId id);
  Future<List<CheckpointRecord>> listCheckpoints(TaskId taskId);
  Future<LeaseRecord?> findLease(LeaseId id);
  Future<List<LeaseRecord>> listLeases(String resourceKey);
  Future<ActionApprovalRecord?> findApproval(String id);
  Future<List<ActionApprovalRecord>> listApprovals(CallId callId);
  Future<List<TaskEvent>> listEvents(TaskId taskId);
  Future<StoredTaskEvent?> findInboxEvent(EventId id);

  /// Atomic task + first run + optional prompt binding/event. A different
  /// record with the same taskId is a conflict; a duplicate admission never
  /// creates a second run.
  Future<TaskAdmission> admit({
    required TaskRecord task,
    required RunRecord run,
    TaskEvent? promptEvent,
    bool acknowledgePrompt = true,
  });

  /// Commit envelope, canonical dedupe row, event projection and ack together.
  /// The returned acknowledgement is true only after the transaction commits.
  Future<InboxAcceptance> acceptEvent(TaskEvent event);

  Future<InboxAcceptance> acknowledgeEvent(EventId id);

  /// Assign a task to a previously accepted prompt atomically. Existing
  /// non-prompt bindings cannot be changed; conflicts fail closed.
  Future<InboxAcceptance> bindPromptEvent(EventId id, TaskId taskId);

  Future<void> saveTask(TaskRecord task);
  Future<void> saveRun(RunRecord run);
  Future<void> saveCall(CallRecord call);

  /// The call row and its may_have_occurred boundary commit together, before
  /// dispatch. A failed effect write rolls back the call instead of leaving an
  /// untracked external action window.
  Future<void> saveCallWithEffect({
    required CallRecord call,
    required EffectRecord effect,
  });

  Future<void> saveEffect(EffectRecord effect);
  Future<void> saveCheckpoint(CheckpointRecord checkpoint);
  Future<void> saveLease(LeaseRecord lease);

  /// Atomic compare-and-acquire on a resource key. Existing active,
  /// reconciling or expired-unreconciled holders all block a new holder.
  Future<LeaseAcquisition> acquireLease(LeaseRecord lease);

  Future<void> saveApproval(ActionApprovalRecord approval);

  /// Atomic one-time redemption. All binding fields and expiry are checked in
  /// the same transaction that marks the grant consumed.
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
  });
}

final class SqliteTaskRepository implements TaskRepository {
  SqliteTaskRepository(this._db);

  final Database _db;

  static const int schemaVersion = 1;
  static const Set<TaskRoute> defaultRoutes = <TaskRoute>{
    TaskRoute.localAgent,
    TaskRoute.wechat,
    TaskRoute.remote,
    TaskRoute.script,
    TaskRoute.plugin,
  };

  /// Open a dedicated task database. The caller owns its path/data-home
  /// resolution; no path is inferred from the working directory.
  static Future<SqliteTaskRepository> open(String path) async {
    final db = await openDatabase(
      path,
      version: schemaVersion,
      onCreate: (db, version) async {
        await _createSchema(db);
      },
      onUpgrade: (db, oldVersion, newVersion) async {
        if (oldVersion < 1) await _createSchema(db);
      },
    );
    return SqliteTaskRepository(db);
  }

  static Future<void> _createSchema(DatabaseExecutor db) async {
    // payload_json is the versioned record codec; scalar columns are indexed
    // query keys, not a second source of truth. No conversation message body
    // or raw tool arguments are stored in these tables.
    const recordTables = <String, String>{
      'tasks': 'task_id TEXT PRIMARY KEY NOT NULL',
      'runs': 'run_id TEXT PRIMARY KEY NOT NULL, task_id TEXT NOT NULL',
      'calls': 'call_id TEXT PRIMARY KEY NOT NULL, task_id TEXT NOT NULL, run_id TEXT NOT NULL',
      'effects': 'effect_id TEXT PRIMARY KEY NOT NULL, task_id TEXT NOT NULL, call_id TEXT NOT NULL',
      'checkpoints': 'checkpoint_id TEXT PRIMARY KEY NOT NULL, task_id TEXT NOT NULL, run_id TEXT NOT NULL',
      'leases': 'lease_id TEXT PRIMARY KEY NOT NULL, resource_key TEXT NOT NULL, holder_id TEXT NOT NULL',
      'approvals':
          'approval_id TEXT PRIMARY KEY NOT NULL, call_id TEXT NOT NULL',
    };
    for (final entry in recordTables.entries) {
      await db.execute('''
        CREATE TABLE IF NOT EXISTS task_${entry.key} (
          ${entry.value},
          owner_id TEXT NOT NULL DEFAULT '',
          owner_epoch INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL DEFAULT 0,
          payload_json TEXT NOT NULL
        )
      ''');
    }
    await db.execute('''
      CREATE TABLE IF NOT EXISTS task_events (
        event_id TEXT PRIMARY KEY NOT NULL,
        task_id TEXT NOT NULL,
        owner_id TEXT NOT NULL DEFAULT '',
        owner_epoch INTEGER NOT NULL DEFAULT 0,
        sequence INTEGER NOT NULL DEFAULT 0,
        at_ms INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT NOT NULL
      )
    ''');
    await db.execute('''
      CREATE TABLE IF NOT EXISTS task_inbox (
        event_id TEXT PRIMARY KEY NOT NULL,
        canonical_json TEXT NOT NULL,
        route TEXT NOT NULL,
        kind TEXT NOT NULL,
        target_task_id TEXT,
        bound_task_id TEXT,
        owner_id TEXT NOT NULL DEFAULT '',
        owner_epoch INTEGER NOT NULL DEFAULT 0,
        acked_at_ms INTEGER,
        payload_json TEXT NOT NULL
      )
    ''');
    await db.execute(
      'CREATE INDEX IF NOT EXISTS idx_task_tasks_owner ON task_tasks(owner_id, owner_epoch, updated_at)',
    );
    await db.execute(
      'CREATE INDEX IF NOT EXISTS idx_task_runs_task ON task_runs(task_id)',
    );
    await db.execute(
      'CREATE INDEX IF NOT EXISTS idx_task_calls_run ON task_calls(run_id)',
    );
    await db.execute(
      'CREATE INDEX IF NOT EXISTS idx_task_effects_task ON task_effects(task_id)',
    );
    await db.execute(
      'CREATE INDEX IF NOT EXISTS idx_task_leases_resource ON task_leases(resource_key, holder_id)',
    );
    await db.execute(
      'CREATE INDEX IF NOT EXISTS idx_task_inbox_pending ON task_inbox(acked_at_ms, target_task_id)',
    );
  }

  static String _json(Map<String, dynamic> value) => jsonEncode(value);

  static Map<String, dynamic> _payload(Map<String, Object?> row) =>
      Map<String, dynamic>.from(
        jsonDecode(row['payload_json'] as String) as Map,
      );

  Future<void> _requireTask(DatabaseExecutor txn, TaskId id) async {
    final rows = await txn.query(
      'task_tasks',
      columns: <String>['task_id'],
      where: 'task_id = ?',
      whereArgs: <Object?>[id.value],
      limit: 1,
    );
    if (rows.isEmpty) throw StateError('task ${id.value} does not exist');
  }

  Future<void> _requireRun(DatabaseExecutor txn, RunRecord run) async {
    await _requireTask(txn, run.taskId);
    final rows = await txn.query(
      'task_runs',
      columns: <String>['run_id'],
      where: 'run_id = ? AND task_id = ?',
      whereArgs: <Object?>[run.id.value, run.taskId.value],
      limit: 1,
    );
    if (rows.isEmpty) throw StateError('run ${run.id.value} does not exist');
  }

  Future<void> _requireCall(DatabaseExecutor txn, CallRecord call) async {
    await _requireRun(
      txn,
      RunRecord(
        id: call.runId,
        taskId: call.taskId,
        runNo: 1,
        entryRoute: TaskRoute.localAgent,
        driverSnapshot: const <String, Object?>{},
        modelSnapshot: const <String, Object?>{},
        startedAt: 0,
        updatedAt: 0,
      ),
    );
    final rows = await txn.query(
      'task_calls',
      columns: <String>['call_id'],
      where: 'call_id = ? AND task_id = ? AND run_id = ?',
      whereArgs: <Object?>[call.id.value, call.taskId.value, call.runId.value],
      limit: 1,
    );
    if (rows.isEmpty) throw StateError('call ${call.id.value} does not exist');
  }

  Future<void> _checkEpoch(
    DatabaseExecutor txn, {
    required String table,
    required String idColumn,
    required String id,
    required TaskId taskId,
    required String ownerId,
    required int ownerEpoch,
  }) async {
    final rows = await txn.query(
      table,
      columns: <String>[idColumn, 'owner_id', 'owner_epoch'],
      where: '$idColumn = ?',
      whereArgs: <Object?>[id],
      limit: 1,
    );
    if (rows.isEmpty) return;
    final row = rows.single;
    final currentOwner = row['owner_id'] as String;
    final currentEpoch = row['owner_epoch'] as int;
    if (ownerId != currentOwner || ownerEpoch != currentEpoch) {
      throw StateError('stale owner epoch for $table $id');
    }
    final taskRows = await txn.query(
      'task_tasks',
      columns: <String>['task_id', 'owner_id', 'owner_epoch'],
      where: 'task_id = ?',
      whereArgs: <Object?>[taskId.value],
      limit: 1,
    );
    if (taskRows.isEmpty) {
      throw StateError('task ${taskId.value} does not exist');
    }
    final task = taskRows.single;
    if (ownerId.isNotEmpty &&
        (ownerId != task['owner_id'] || ownerEpoch != task['owner_epoch'])) {
      throw StateError('writer does not own current task epoch');
    }
  }

  Future<void> _writeRecord(
    DatabaseExecutor txn, {
    required String table,
    required String idColumn,
    required String id,
    required TaskId taskId,
    required String ownerId,
    required int ownerEpoch,
    required int updatedAt,
    required Map<String, dynamic> payload,
  }) async {
    await _checkEpoch(
      txn,
      table: table,
      idColumn: idColumn,
      id: id,
      taskId: taskId,
      ownerId: ownerId,
      ownerEpoch: ownerEpoch,
    );
    await txn.insert(table, <String, Object?>{
      idColumn: id,
      if (table == 'task_runs') 'task_id': taskId.value,
      if (table == 'task_calls') ...<String, Object?>{
        'task_id': taskId.value,
        'run_id': payload['run_id']['value'],
      },
      if (table == 'task_effects') ...<String, Object?>{
        'task_id': taskId.value,
        'call_id': payload['call_id']['value'],
      },
      if (table == 'task_checkpoints') ...<String, Object?>{
        'task_id': taskId.value,
        'run_id': payload['run_id']['value'],
      },
      if (table == 'task_leases') ...<String, Object?>{
        'resource_key': payload['resource_key'],
        'holder_id': payload['holder_id'],
      },
      if (table == 'task_approvals') 'call_id': payload['call_id']['value'],
      'owner_id': ownerId,
      'owner_epoch': ownerEpoch,
      'updated_at': updatedAt,
      'payload_json': _json(payload),
    }, conflictAlgorithm: ConflictAlgorithm.replace);
  }

  @override
  Future<TaskAdmission> admit({
    required TaskRecord task,
    required RunRecord run,
    TaskEvent? promptEvent,
    bool acknowledgePrompt = true,
  }) async {
    if (run.taskId.value != task.id.value ||
        run.entryRoute != task.route ||
        run.ownerId != task.ownerId ||
        run.ownerEpoch != task.ownerEpoch) {
      throw StateError(
        'first run must match task identity, route and owner epoch',
      );
    }
    if (promptEvent != null &&
        (promptEvent.kind != TaskEventKind.prompt ||
            promptEvent.route != task.route)) {
      throw StateError('admission event must be a prompt on the task route');
    }
    return _db.transaction<TaskAdmission>((txn) async {
      final existing = await txn.query(
        'task_tasks',
        where: 'task_id = ?',
        whereArgs: <Object?>[task.id.value],
        limit: 1,
      );
      if (existing.isNotEmpty) {
        final prior = TaskRecord.fromJson(_payload(existing.single));
        final same =
            prior.ownerId == task.ownerId &&
            prior.ownerEpoch == task.ownerEpoch &&
            prior.sessionId == task.sessionId &&
            prior.route == task.route &&
            prior.createdAt == task.createdAt;
        return TaskAdmission.conflict(
          prior,
          same
              ? 'task already admitted; no second run created'
              : 'taskId conflict',
        );
      }
      await txn.insert('task_tasks', <String, Object?>{
        'task_id': task.id.value,
        'owner_id': task.ownerId,
        'owner_epoch': task.ownerEpoch,
        'updated_at': task.updatedAt,
        'payload_json': _json(task.toJson()),
      });
      await txn.insert('task_runs', <String, Object?>{
        'run_id': run.id.value,
        'task_id': task.id.value,
        'owner_id': run.ownerId,
        'owner_epoch': run.ownerEpoch,
        'updated_at': run.updatedAt,
        'payload_json': _json(run.toJson()),
      });
      if (promptEvent != null) {
        final accepted = await _acceptEvent(txn, promptEvent);
        if (accepted.status == InboxAcceptanceStatus.conflict) {
          throw StateError('prompt eventId conflict: ${accepted.reason}');
        }
        if (accepted.status == InboxAcceptanceStatus.rejected) {
          throw StateError('prompt event rejected: ${accepted.reason}');
        }
        final binding = await _bindPrompt(txn, promptEvent.id, task.id);
        if (binding.status == InboxAcceptanceStatus.conflict) {
          throw StateError('prompt binding conflict: ${binding.reason}');
        }
        if (acknowledgePrompt) await _ack(txn, promptEvent.id);
      }
      return TaskAdmission.accepted(task, run);
    });
  }

  @override
  Future<InboxAcceptance> acceptEvent(TaskEvent event) async {
    // Event acceptance is mandatory storage, not a UI mirror.
    return _db.transaction<InboxAcceptance>((txn) => _acceptEvent(txn, event));
  }

  Future<InboxAcceptance> _acceptEvent(
    DatabaseExecutor txn,
    TaskEvent event,
  ) async {
    final canonical = event.canonicalContent;
    final rows = await txn.query(
      'task_inbox',
      where: 'event_id = ?',
      whereArgs: <Object?>[event.id.value],
      limit: 1,
    );
    if (rows.isNotEmpty) {
      final row = rows.single;
      if (row['canonical_json'] != canonical) {
        return InboxAcceptance(
          status: InboxAcceptanceStatus.conflict,
          eventId: event.id,
          reason: 'same eventId has different canonical content or binding',
        );
      }
      final bound = row['bound_task_id'] as String?;
      if (event.targetTaskId != null &&
          bound != null &&
          bound != event.targetTaskId!.value) {
        return InboxAcceptance(
          status: InboxAcceptanceStatus.conflict,
          eventId: event.id,
          reason: 'event is bound to $bound, not ${event.targetTaskId}',
        );
      }
      if (event.targetTaskId != null) {
        await _requireTask(txn, event.targetTaskId!);
      }
      return InboxAcceptance(
        status: InboxAcceptanceStatus.duplicate,
        eventId: event.id,
        acknowledged: row['acked_at_ms'] != null,
        reason: 'duplicate eventId',
      );
    }
    if (event.targetTaskId != null) {
      await _requireTask(txn, event.targetTaskId!);
      final taskRows = await txn.query(
        'task_tasks',
        columns: <String>['owner_id', 'owner_epoch'],
        where: 'task_id = ?',
        whereArgs: <Object?>[event.targetTaskId!.value],
        limit: 1,
      );
      final task = taskRows.single;
      if (event.ownerId.isNotEmpty &&
          (event.ownerId != task['owner_id'] ||
              event.ownerEpoch != task['owner_epoch'])) {
        return InboxAcceptance(
          status: InboxAcceptanceStatus.rejected,
          eventId: event.id,
          reason: 'event owner epoch does not own the target task',
        );
      }
    }
    final now = DateTime.now().millisecondsSinceEpoch;
    final ackedAt = now;
    await txn.insert('task_inbox', <String, Object?>{
      'event_id': event.id.value,
      'canonical_json': canonical,
      'route': event.route.wire,
      'kind': event.kind.wire,
      'target_task_id': event.targetTaskId?.value,
      'bound_task_id': event.targetTaskId?.value,
      'owner_id': event.ownerId,
      'owner_epoch': event.ownerEpoch,
      'acked_at_ms': ackedAt,
      'payload_json': _json(event.toJson()),
    });
    if (event.targetTaskId != null) {
      await txn.insert('task_events', <String, Object?>{
        'event_id': event.id.value,
        'task_id': event.targetTaskId!.value,
        'owner_id': event.ownerId,
        'owner_epoch': event.ownerEpoch,
        'sequence': event.sequence,
        'at_ms': event.atMs,
        'payload_json': _json(event.toJson()),
      });
    }
    // Returning from this callback commits; only the outer future resolves.
    return InboxAcceptance(
      status: InboxAcceptanceStatus.accepted,
      eventId: event.id,
      acknowledged: true,
    );
  }

  @override
  Future<InboxAcceptance> acknowledgeEvent(EventId id) =>
      _db.transaction<InboxAcceptance>((txn) => _ack(txn, id));

  Future<InboxAcceptance> _ack(DatabaseExecutor txn, EventId id) async {
    final rows = await txn.query(
      'task_inbox',
      where: 'event_id = ?',
      whereArgs: <Object?>[id.value],
      limit: 1,
    );
    if (rows.isEmpty) {
      return InboxAcceptance(
        status: InboxAcceptanceStatus.rejected,
        eventId: id,
        reason: 'cannot acknowledge an uncommitted event',
      );
    }
    if (rows.single['acked_at_ms'] == null) {
      await txn.update(
        'task_inbox',
        <String, Object?>{'acked_at_ms': DateTime.now().millisecondsSinceEpoch},
        where: 'event_id = ?',
        whereArgs: <Object?>[id.value],
      );
    }
    return InboxAcceptance(
      status: InboxAcceptanceStatus.accepted,
      eventId: id,
      acknowledged: true,
    );
  }

  @override
  Future<InboxAcceptance> bindPromptEvent(EventId id, TaskId taskId) =>
      _db.transaction<InboxAcceptance>((txn) => _bindPrompt(txn, id, taskId));

  Future<InboxAcceptance> _bindPrompt(
    DatabaseExecutor txn,
    EventId id,
    TaskId taskId,
  ) async {
    await _requireTask(txn, taskId);
    final rows = await txn.query(
      'task_inbox',
      where: 'event_id = ?',
      whereArgs: <Object?>[id.value],
      limit: 1,
    );
    if (rows.isEmpty) {
      return InboxAcceptance(
        status: InboxAcceptanceStatus.rejected,
        eventId: id,
        reason: 'prompt event is not committed',
      );
    }
    final row = rows.single;
    final event = TaskEvent.fromJson(_payload(row));
    if (event.kind != TaskEventKind.prompt || event.targetTaskId != null) {
      return InboxAcceptance(
        status: InboxAcceptanceStatus.rejected,
        eventId: id,
        reason: 'only an untargeted prompt can be bound',
      );
    }
    final bound = row['bound_task_id'] as String?;
    if (bound != null && bound != taskId.value) {
      return InboxAcceptance(
        status: InboxAcceptanceStatus.conflict,
        eventId: id,
        reason: 'prompt is already bound to $bound',
      );
    }
    if (bound == null) {
      await txn.update(
        'task_inbox',
        <String, Object?>{'bound_task_id': taskId.value},
        where: 'event_id = ?',
        whereArgs: <Object?>[id.value],
      );
      await txn.insert('task_events', <String, Object?>{
        'event_id': event.id.value,
        'task_id': taskId.value,
        'owner_id': event.ownerId,
        'owner_epoch': event.ownerEpoch,
        'sequence': event.sequence,
        'at_ms': event.atMs,
        'payload_json': _json(event.toJson()),
      });
    }
    return InboxAcceptance(
      status: InboxAcceptanceStatus.accepted,
      eventId: id,
      acknowledged: row['acked_at_ms'] != null,
    );
  }

  @override
  Future<void> saveTask(TaskRecord task) => _db.transaction<void>((txn) async {
    await _requireTask(txn, task.id);
    await _checkEpoch(
      txn,
      table: 'task_tasks',
      idColumn: 'task_id',
      id: task.id.value,
      taskId: task.id,
      ownerId: task.ownerId,
      ownerEpoch: task.ownerEpoch,
    );
    await txn.update(
      'task_tasks',
      <String, Object?>{
        'owner_id': task.ownerId,
        'owner_epoch': task.ownerEpoch,
        'updated_at': task.updatedAt,
        'payload_json': _json(task.toJson()),
      },
      where: 'task_id = ?',
      whereArgs: <Object?>[task.id.value],
    );
  });

  @override
  Future<void> saveRun(RunRecord run) => _db.transaction<void>((txn) async {
    await _requireTask(txn, run.taskId);
    await _writeRecord(
      txn,
      table: 'task_runs',
      idColumn: 'run_id',
      id: run.id.value,
      taskId: run.taskId,
      ownerId: run.ownerId,
      ownerEpoch: run.ownerEpoch,
      updatedAt: run.updatedAt,
      payload: run.toJson(),
    );
  });

  @override
  Future<void> saveCall(CallRecord call) => _db.transaction<void>((txn) async {
    await _requireRun(
      txn,
      RunRecord(
        id: call.runId,
        taskId: call.taskId,
        runNo: 1,
        entryRoute: TaskRoute.localAgent,
        driverSnapshot: const <String, Object?>{},
        modelSnapshot: const <String, Object?>{},
        startedAt: 0,
        updatedAt: 0,
        ownerId: call.ownerId,
        ownerEpoch: call.ownerEpoch,
      ),
    );
    await _writeRecord(
      txn,
      table: 'task_calls',
      idColumn: 'call_id',
      id: call.id.value,
      taskId: call.taskId,
      ownerId: call.ownerId,
      ownerEpoch: call.ownerEpoch,
      updatedAt: call.updatedAt,
      payload: call.toJson(),
    );
  });

  @override
  Future<void> saveCallWithEffect({
    required CallRecord call,
    required EffectRecord effect,
  }) => _db.transaction<void>((txn) async {
    if (effect.callId.value != call.id.value ||
        effect.taskId.value != call.taskId.value ||
        effect.runId.value != call.runId.value ||
        effect.target != call.target) {
      throw StateError('effect must bind the exact call identity and target');
    }
    await _requireRun(
      txn,
      RunRecord(
        id: call.runId,
        taskId: call.taskId,
        runNo: 1,
        entryRoute: TaskRoute.localAgent,
        driverSnapshot: const <String, Object?>{},
        modelSnapshot: const <String, Object?>{},
        startedAt: 0,
        updatedAt: 0,
        ownerId: call.ownerId,
        ownerEpoch: call.ownerEpoch,
      ),
    );
    await _writeRecord(
      txn,
      table: 'task_calls',
      idColumn: 'call_id',
      id: call.id.value,
      taskId: call.taskId,
      ownerId: call.ownerId,
      ownerEpoch: call.ownerEpoch,
      updatedAt: call.updatedAt,
      payload: call.toJson(),
    );
    await _writeRecord(
      txn,
      table: 'task_effects',
      idColumn: 'effect_id',
      id: effect.id.value,
      taskId: effect.taskId,
      ownerId: effect.ownerId,
      ownerEpoch: effect.ownerEpoch,
      updatedAt: effect.updatedAt,
      payload: effect.toJson(),
    );
  });

  @override
  Future<void> saveEffect(EffectRecord effect) =>
      _db.transaction<void>((txn) async {
        await _requireCall(
          txn,
          CallRecord(
            id: effect.callId,
            taskId: effect.taskId,
            runId: effect.runId,
            tool: '',
            argsDigest: '',
            caller: '',
            target: effect.target,
            createdAt: effect.createdAt,
            updatedAt: effect.updatedAt,
            ownerId: effect.ownerId,
            ownerEpoch: effect.ownerEpoch,
          ),
        );
        await _writeRecord(
          txn,
          table: 'task_effects',
          idColumn: 'effect_id',
          id: effect.id.value,
          taskId: effect.taskId,
          ownerId: effect.ownerId,
          ownerEpoch: effect.ownerEpoch,
          updatedAt: effect.updatedAt,
          payload: effect.toJson(),
        );
      });

  @override
  Future<void> saveCheckpoint(CheckpointRecord checkpoint) =>
      _db.transaction<void>((txn) async {
        await _requireTask(txn, checkpoint.taskId);
        final runs = await txn.query(
          'task_runs',
          where: 'run_id = ? AND task_id = ?',
          whereArgs: <Object?>[checkpoint.runId.value, checkpoint.taskId.value],
          limit: 1,
        );
        if (runs.isEmpty) throw StateError('checkpoint run does not exist');
        await _writeRecord(
          txn,
          table: 'task_checkpoints',
          idColumn: 'checkpoint_id',
          id: checkpoint.id.value,
          taskId: checkpoint.taskId,
          ownerId: checkpoint.ownerId,
          ownerEpoch: checkpoint.ownerEpoch,
          updatedAt: checkpoint.createdAt,
          payload: checkpoint.toJson(),
        );
      });

  @override
  Future<void> saveLease(LeaseRecord lease) =>
      _db.transaction<void>((txn) async {
        await _requireTask(txn, lease.taskId);
        await _writeRecord(
          txn,
          table: 'task_leases',
          idColumn: 'lease_id',
          id: lease.id.value,
          taskId: lease.taskId,
          ownerId: lease.holderId,
          ownerEpoch: lease.ownerEpoch,
          updatedAt: lease.expiresAt,
          payload: lease.toJson(),
        );
      });

  @override
  Future<LeaseAcquisition> acquireLease(
    LeaseRecord lease,
  ) => _db.transaction<LeaseAcquisition>((txn) async {
    await _requireTask(txn, lease.taskId);
    final rows = await txn.query(
      'task_leases',
      where: 'resource_key = ?',
      whereArgs: <Object?>[lease.resourceKey],
    );
    final blockers = rows
        .map((row) => LeaseRecord.fromJson(_payload(row)))
        .where(
          (other) =>
              other.id.value != lease.id.value &&
              (other.state == LeaseState.active ||
                  other.state == LeaseState.reconciling ||
                  other.state == LeaseState.expired ||
                  other.state == LeaseState.unknown),
        )
        .toList(growable: false);
    if (blockers.isNotEmpty) {
      final blocker = blockers.first;
      return LeaseAcquisition(
        status: blocker.state == LeaseState.active
            ? LeaseAcquisitionStatus.busy
            : LeaseAcquisitionStatus.reconciliationRequired,
        blockingLeaseId: blocker.id,
        reason:
            'resource ${lease.resourceKey} is held by '
            '${blocker.holderId}/${blocker.id.value} in ${blocker.state.name}',
      );
    }
    final existingRows = await txn.query(
      'task_leases',
      where: 'lease_id = ?',
      whereArgs: <Object?>[lease.id.value],
      limit: 1,
    );
    final same = existingRows.isEmpty
        ? null
        : LeaseRecord.fromJson(_payload(existingRows.single));
    if (same != null &&
        (same.resourceKey != lease.resourceKey ||
            same.holderId != lease.holderId)) {
      return const LeaseAcquisition(
        status: LeaseAcquisitionStatus.conflict,
        reason: 'leaseId is already bound to a different resource or holder',
      );
    }
    if (same == null) {
      await _writeRecord(
        txn,
        table: 'task_leases',
        idColumn: 'lease_id',
        id: lease.id.value,
        taskId: lease.taskId,
        ownerId: lease.holderId,
        ownerEpoch: lease.ownerEpoch,
        updatedAt: lease.expiresAt,
        payload: lease.toJson(),
      );
    }
    return LeaseAcquisition(
      status: LeaseAcquisitionStatus.acquired,
      lease: same ?? lease,
    );
  });

  @override
  Future<void> saveApproval(ActionApprovalRecord approval) =>
      _db.transaction<void>((txn) async {
        await _requireTask(txn, approval.taskId);
        final calls = await txn.query(
          'task_calls',
          columns: <String>['call_id', 'run_id'],
          where: 'call_id = ? AND task_id = ?',
          whereArgs: <Object?>[approval.callId.value, approval.taskId.value],
          limit: 1,
        );
        if (calls.isEmpty || calls.single['run_id'] != approval.runId.value) {
          throw StateError('approval must bind an existing call and run');
        }
        await _writeRecord(
          txn,
          table: 'task_approvals',
          idColumn: 'approval_id',
          id: approval.id,
          taskId: approval.taskId,
          ownerId: '',
          ownerEpoch: 0,
          updatedAt:
              approval.consumedAt ?? approval.decidedAt ?? approval.createdAt,
          payload: approval.toJson(),
        );
      });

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
  }) => _db.transaction<ActionApprovalRecord?>((txn) async {
    final rows = await txn.query(
      'task_approvals',
      where: 'approval_id = ?',
      whereArgs: <Object?>[id],
      limit: 1,
    );
    if (rows.isEmpty) return null;
    final grant = ActionApprovalRecord.fromJson(_payload(rows.single));
    final matches =
        grant.taskId.value == taskId &&
        grant.runId.value == runId &&
        grant.callId.value == callId &&
        grant.tool == tool &&
        grant.argsDigest == argsDigest &&
        grant.target == target &&
        grant.policyVersion == policyVersion;
    if (!matches ||
        grant.state != ActionApprovalState.approved ||
        nowMs >= grant.expiresAt ||
        (grant.decidedAt != null && grant.decidedAt! > nowMs)) {
      return null;
    }
    final consumed = grant.copyWith(
      state: ActionApprovalState.consumed,
      consumedAt: nowMs,
    );
    final changed = await txn.update(
      'task_approvals',
      <String, Object?>{
        'updated_at': nowMs,
        'payload_json': _json(consumed.toJson()),
      },
      where: 'approval_id = ? AND payload_json = ?',
      whereArgs: <Object?>[id, rows.single['payload_json']],
    );
    if (changed != 1) return null;
    return consumed;
  });

  @override
  Future<TaskRecord?> findTask(TaskId id) async {
    final rows = await _db.query(
      'task_tasks',
      where: 'task_id = ?',
      whereArgs: <Object?>[id.value],
      limit: 1,
    );
    return rows.isEmpty ? null : TaskRecord.fromJson(_payload(rows.single));
  }

  @override
  Future<List<TaskRecord>> listTasks({
    String? ownerId,
    int? ownerEpoch,
    TaskExecutionState? state,
    int limit = 100,
  }) async {
    final where = <String>[];
    final args = <Object?>[];
    if (ownerId != null) {
      where.add('owner_id = ?');
      args.add(ownerId);
    }
    if (ownerEpoch != null) {
      where.add('owner_epoch = ?');
      args.add(ownerEpoch);
    }
    if (state != null) {
      where.add("json_extract(payload_json, '\$.execution') = ?");
      args.add(state.wire);
    }
    final rows = await _db.query(
      'task_tasks',
      where: where.isEmpty ? null : where.join(' AND '),
      whereArgs: args,
      orderBy: 'updated_at DESC, task_id ASC',
      limit: limit,
    );
    return rows
        .map((row) => TaskRecord.fromJson(_payload(row)))
        .toList(growable: false);
  }

  @override
  Future<RunRecord?> findRun(RunId id) async {
    final rows = await _db.query(
      'task_runs',
      where: 'run_id = ?',
      whereArgs: <Object?>[id.value],
      limit: 1,
    );
    return rows.isEmpty ? null : RunRecord.fromJson(_payload(rows.single));
  }

  @override
  Future<List<RunRecord>> listRuns(TaskId taskId) async {
    final rows = await _db.query(
      'task_runs',
      where: 'task_id = ?',
      whereArgs: <Object?>[taskId.value],
      orderBy: 'run_no ASC',
    );
    return rows
        .map((row) => RunRecord.fromJson(_payload(row)))
        .toList(growable: false);
  }

  @override
  Future<CallRecord?> findCall(CallId id) async {
    final rows = await _db.query(
      'task_calls',
      where: 'call_id = ?',
      whereArgs: <Object?>[id.value],
      limit: 1,
    );
    return rows.isEmpty ? null : CallRecord.fromJson(_payload(rows.single));
  }

  @override
  Future<List<CallRecord>> listCalls(RunId runId) async {
    final rows = await _db.query(
      'task_calls',
      where: 'run_id = ?',
      whereArgs: <Object?>[runId.value],
      orderBy: 'created_at ASC, call_id ASC',
    );
    return rows
        .map((row) => CallRecord.fromJson(_payload(row)))
        .toList(growable: false);
  }

  @override
  Future<EffectRecord?> findEffect(EffectId id) async {
    final rows = await _db.query(
      'task_effects',
      where: 'effect_id = ?',
      whereArgs: <Object?>[id.value],
      limit: 1,
    );
    return rows.isEmpty ? null : EffectRecord.fromJson(_payload(rows.single));
  }

  @override
  Future<List<EffectRecord>> listEffects(TaskId taskId) async {
    final rows = await _db.query(
      'task_effects',
      where: 'task_id = ?',
      whereArgs: <Object?>[taskId.value],
      orderBy: 'created_at ASC, effect_id ASC',
    );
    return rows
        .map((row) => EffectRecord.fromJson(_payload(row)))
        .toList(growable: false);
  }

  @override
  Future<CheckpointRecord?> findCheckpoint(CheckpointId id) async {
    final rows = await _db.query(
      'task_checkpoints',
      where: 'checkpoint_id = ?',
      whereArgs: <Object?>[id.value],
      limit: 1,
    );
    return rows.isEmpty
        ? null
        : CheckpointRecord.fromJson(_payload(rows.single));
  }

  @override
  Future<List<CheckpointRecord>> listCheckpoints(TaskId taskId) async {
    final rows = await _db.query(
      'task_checkpoints',
      where: 'task_id = ?',
      whereArgs: <Object?>[taskId.value],
      orderBy: 'event_sequence ASC, checkpoint_id ASC',
    );
    return rows
        .map((row) => CheckpointRecord.fromJson(_payload(row)))
        .toList(growable: false);
  }

  @override
  Future<LeaseRecord?> findLease(LeaseId id) async {
    final rows = await _db.query(
      'task_leases',
      where: 'lease_id = ?',
      whereArgs: <Object?>[id.value],
      limit: 1,
    );
    return rows.isEmpty ? null : LeaseRecord.fromJson(_payload(rows.single));
  }

  @override
  Future<List<LeaseRecord>> listLeases(String resourceKey) async {
    final rows = await _db.query(
      'task_leases',
      where: 'resource_key = ?',
      whereArgs: <Object?>[resourceKey],
      orderBy: 'granted_at ASC, lease_id ASC',
    );
    return rows
        .map((row) => LeaseRecord.fromJson(_payload(row)))
        .toList(growable: false);
  }

  @override
  Future<ActionApprovalRecord?> findApproval(String id) async {
    final rows = await _db.query(
      'task_approvals',
      where: 'approval_id = ?',
      whereArgs: <Object?>[id],
      limit: 1,
    );
    return rows.isEmpty
        ? null
        : ActionApprovalRecord.fromJson(_payload(rows.single));
  }

  @override
  Future<List<ActionApprovalRecord>> listApprovals(CallId callId) async {
    final rows = await _db.query(
      'task_approvals',
      where: 'call_id = ?',
      whereArgs: <Object?>[callId.value],
      orderBy: 'created_at ASC, approval_id ASC',
    );
    return rows
        .map((row) => ActionApprovalRecord.fromJson(_payload(row)))
        .toList(growable: false);
  }

  @override
  Future<List<TaskEvent>> listEvents(TaskId taskId) async {
    final rows = await _db.query(
      'task_events',
      where: 'task_id = ?',
      whereArgs: <Object?>[taskId.value],
      orderBy: 'owner_epoch ASC, sequence ASC, at_ms ASC, event_id ASC',
    );
    return rows
        .map((row) => TaskEvent.fromJson(_payload(row)))
        .toList(growable: false);
  }

  @override
  Future<StoredTaskEvent?> findInboxEvent(EventId id) async {
    final rows = await _db.query(
      'task_inbox',
      where: 'event_id = ?',
      whereArgs: <Object?>[id.value],
      limit: 1,
    );
    if (rows.isEmpty) return null;
    final row = rows.single;
    final bound = row['bound_task_id'] as String?;
    return StoredTaskEvent(
      event: TaskEvent.fromJson(_payload(row)),
      boundTaskId: bound == null ? null : TaskId(bound),
      acknowledged: row['acked_at_ms'] != null,
    );
  }

  Future<void> close() => _db.close();
}
