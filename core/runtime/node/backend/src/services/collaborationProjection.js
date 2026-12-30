'use strict';

/**
 * collaborationProjection.js — rebuildable SQLite read model for the authoritative
 * collaboration JSONL ledger. This module never grants authority by itself.
 */

const fs = require('fs');
const path = require('path');

let _db = null;
let _stmts = {};
let _available = false;
let _filePath = null;

function dbPath() {
  const { getProjectDataPath } = require('../utils/dataHome');
  return getProjectDataPath('collaboration-projection.db');
}

function init(options = {}) {
  if (_db) return _db;
  _filePath = options.filePath || dbPath();
  let Database;
  try { Database = require('../config/sqlite-adapter'); } catch { _available = false; return null; }
  try {
    fs.mkdirSync(path.dirname(_filePath), { recursive: true });
    _db = new Database(_filePath);
    _db.pragma('journal_mode = WAL');
    _db.pragma('synchronous = NORMAL');
    _db.pragma('wal_autocheckpoint = 256');
    _db.exec(`
      CREATE TABLE IF NOT EXISTS collab_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS collab_events (
        seq INTEGER PRIMARY KEY,
        event_id TEXT NOT NULL UNIQUE,
        type TEXT NOT NULL,
        actor_json TEXT NOT NULL,
        correlation_json TEXT NOT NULL,
        refs_json TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        provenance TEXT NOT NULL,
        occurred_at INTEGER,
        recorded_at INTEGER NOT NULL,
        prev_hash TEXT,
        hash TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS collab_requests (
        request_id TEXT PRIMARY KEY,
        request_digest TEXT NOT NULL,
        kind TEXT NOT NULL,
        stage TEXT NOT NULL,
        status TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        created_at INTEGER,
        updated_at INTEGER,
        last_event_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS collab_decisions (
        request_id TEXT PRIMARY KEY,
        decision TEXT NOT NULL,
        scope TEXT NOT NULL,
        action_id TEXT,
        reason_code TEXT,
        event_id TEXT NOT NULL,
        decided_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS collab_grants (
        grant_id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        status TEXT NOT NULL,
        owner_json TEXT NOT NULL,
        binding_json TEXT NOT NULL,
        issued_at INTEGER,
        updated_at INTEGER,
        last_event_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS collab_grant_transitions (
        grant_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        status TEXT NOT NULL,
        occurred_at INTEGER,
        recorded_at INTEGER NOT NULL,
        PRIMARY KEY (grant_id, event_id)
      );
      CREATE TABLE IF NOT EXISTS collab_executions (
        execution_id TEXT PRIMARY KEY,
        call_id TEXT NOT NULL,
        request_id TEXT,
        grant_id TEXT,
        tool TEXT NOT NULL,
        target TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        last_event_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS collab_plans (
        plan_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        status TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL,
        last_event_id TEXT NOT NULL,
        PRIMARY KEY (plan_id, revision)
      );
      CREATE TABLE IF NOT EXISTS collab_refs (
        event_id TEXT NOT NULL,
        ref_type TEXT NOT NULL,
        ref_id TEXT NOT NULL,
        PRIMARY KEY (event_id, ref_type, ref_id)
      );
      CREATE TABLE IF NOT EXISTS collab_imports (
        import_id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        source_digest TEXT NOT NULL,
        recovered_count INTEGER NOT NULL,
        unknown_count INTEGER NOT NULL,
        rejected_count INTEGER NOT NULL,
        report_json TEXT NOT NULL,
        imported_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_collab_events_type ON collab_events(type, seq);
      CREATE INDEX IF NOT EXISTS idx_collab_events_request ON collab_events(correlation_json, seq);
      CREATE INDEX IF NOT EXISTS idx_collab_grants_status ON collab_grants(status, scope);
      CREATE INDEX IF NOT EXISTS idx_collab_executions_call ON collab_executions(call_id);
    `);
    _db.prepare('INSERT OR IGNORE INTO collab_meta(key,value) VALUES (?,?)').run('projectionVersion', '1');
    _stmts = prepareStatements(_db);
    _available = true;
    return _db;
  } catch (error) {
    _available = false;
    try { _db?.close(); } catch {}
    _db = null;
    if (options.strict) throw error;
    return null;
  }
}

function prepareStatements(db) {
  return {
    hasEvent: db.prepare('SELECT seq,hash FROM collab_events WHERE event_id=?'),
    insertEvent: db.prepare(`INSERT INTO collab_events
      (seq,event_id,type,actor_json,correlation_json,refs_json,payload_json,provenance,occurred_at,recorded_at,prev_hash,hash)
      VALUES (@seq,@eventId,@type,@actorJson,@correlationJson,@refsJson,@payloadJson,@provenance,@occurredAt,@recordedAt,@prevHash,@hash)`),
    upsertRequest: db.prepare(`INSERT INTO collab_requests
      (request_id,request_digest,kind,stage,status,summary,created_at,updated_at,last_event_id)
      VALUES (@requestId,@requestDigest,@kind,@stage,@status,@summary,@createdAt,@updatedAt,@eventId)
      ON CONFLICT(request_id) DO UPDATE SET request_digest=excluded.request_digest,kind=excluded.kind,
      stage=excluded.stage,status=excluded.status,summary=excluded.summary,updated_at=excluded.updated_at,last_event_id=excluded.last_event_id`),
    updateRequestStatus: db.prepare('UPDATE collab_requests SET status=?,updated_at=?,last_event_id=? WHERE request_id=?'),
    upsertDecision: db.prepare(`INSERT INTO collab_decisions
      (request_id,decision,scope,action_id,reason_code,event_id,decided_at)
      VALUES (@requestId,@decision,@scope,@actionId,@reasonCode,@eventId,@decidedAt)
      ON CONFLICT(request_id) DO UPDATE SET decision=excluded.decision,scope=excluded.scope,
      action_id=excluded.action_id,reason_code=excluded.reason_code,event_id=excluded.event_id,decided_at=excluded.decided_at`),
    upsertGrant: db.prepare(`INSERT INTO collab_grants
      (grant_id,request_id,scope,status,owner_json,binding_json,issued_at,updated_at,last_event_id)
      VALUES (@grantId,@requestId,@scope,@status,@ownerJson,@bindingJson,@issuedAt,@updatedAt,@eventId)
      ON CONFLICT(grant_id) DO UPDATE SET request_id=excluded.request_id,scope=excluded.scope,status=excluded.status,
      owner_json=excluded.owner_json,binding_json=excluded.binding_json,updated_at=excluded.updated_at,last_event_id=excluded.last_event_id`),
    insertTransition: db.prepare(`INSERT OR IGNORE INTO collab_grant_transitions
      (grant_id,event_id,status,occurred_at,recorded_at) VALUES (@grantId,@eventId,@status,@occurredAt,@recordedAt)`),
    upsertExecution: db.prepare(`INSERT INTO collab_executions
      (execution_id,call_id,request_id,grant_id,tool,target,status,started_at,finished_at,last_event_id)
      VALUES (@executionId,@callId,@requestId,@grantId,@tool,@target,@status,@startedAt,@finishedAt,@eventId)
      ON CONFLICT(execution_id) DO UPDATE SET request_id=excluded.request_id,grant_id=excluded.grant_id,
      status=excluded.status,finished_at=COALESCE(excluded.finished_at,collab_executions.finished_at),last_event_id=excluded.last_event_id`),
    upsertPlan: db.prepare(`INSERT INTO collab_plans
      (plan_id,revision,status,summary,updated_at,last_event_id)
      VALUES (@planId,@revision,@status,@summary,@updatedAt,@eventId)
      ON CONFLICT(plan_id,revision) DO UPDATE SET status=excluded.status,summary=excluded.summary,
      updated_at=excluded.updated_at,last_event_id=excluded.last_event_id`),
    insertRef: db.prepare('INSERT OR IGNORE INTO collab_refs(event_id,ref_type,ref_id) VALUES (?,?,?)'),
    insertImport: db.prepare(`INSERT OR REPLACE INTO collab_imports
      (import_id,source,source_digest,recovered_count,unknown_count,rejected_count,report_json,imported_at)
      VALUES (@importId,@source,@sourceDigest,@recoveredCount,@unknownCount,@rejectedCount,@reportJson,@importedAt)`),
    setMeta: db.prepare('INSERT OR REPLACE INTO collab_meta(key,value) VALUES (?,?)'),
    getMeta: db.prepare('SELECT value FROM collab_meta WHERE key=?'),
  };
}

function apply(record) {
  const db = init({ strict: true });
  const existing = _stmts.hasEvent.get(record.eventId);
  if (existing) {
    if (existing.hash !== record.hash || existing.seq !== record.seq) throw new Error(`collaboration projection event conflict: ${record.eventId}`);
    return { applied: false, eventId: record.eventId };
  }
  const txn = db.transaction(() => {
    _stmts.insertEvent.run({
      seq: record.seq,
      eventId: record.eventId,
      type: record.type,
      actorJson: JSON.stringify(record.actor),
      correlationJson: JSON.stringify(record.correlation),
      refsJson: JSON.stringify(record.refs),
      payloadJson: JSON.stringify(record.payload),
      provenance: record.provenance,
      occurredAt: record.occurredAt,
      recordedAt: record.recordedAt,
      prevHash: record.prevHash,
      hash: record.hash,
    });
    const payload = record.payload;
    if (record.type === 'interaction.requested') {
      _stmts.upsertRequest.run({
        requestId: payload.requestId,
        requestDigest: payload.requestDigest,
        kind: payload.kind,
        stage: payload.stage || 'observe',
        status: 'pending',
        summary: String(payload.summary || '').slice(0, 500),
        createdAt: record.occurredAt ?? record.recordedAt,
        updatedAt: record.recordedAt,
        eventId: record.eventId,
      });
    } else if (['interaction.resolved', 'interaction.rejected', 'interaction.expired'].includes(record.type)) {
      _stmts.upsertDecision.run({
        requestId: payload.requestId,
        decision: payload.decision,
        scope: payload.scope || 'once',
        actionId: payload.actionId || null,
        reasonCode: payload.reasonCode || null,
        eventId: record.eventId,
        decidedAt: record.recordedAt,
      });
      _stmts.updateRequestStatus.run(
        record.type === 'interaction.resolved' ? 'resolved' : record.type === 'interaction.expired' ? 'expired' : 'rejected',
        record.recordedAt,
        record.eventId,
        payload.requestId
      );
    } else if (record.type.startsWith('grant.')) {
      _stmts.upsertGrant.run({
        grantId: payload.grantId,
        requestId: payload.requestId,
        scope: payload.scope,
        status: payload.status,
        ownerJson: JSON.stringify(payload.owner || record.actor),
        bindingJson: JSON.stringify(payload.binding || {}),
        issuedAt: payload.issuedAt ?? record.occurredAt ?? record.recordedAt,
        updatedAt: record.recordedAt,
        eventId: record.eventId,
      });
      _stmts.insertTransition.run({
        grantId: payload.grantId,
        eventId: record.eventId,
        status: payload.status,
        occurredAt: record.occurredAt,
        recordedAt: record.recordedAt,
      });
    } else if (record.type.startsWith('execution.')) {
      _stmts.upsertExecution.run({
        executionId: payload.executionId,
        callId: payload.callId,
        requestId: payload.requestId || null,
        grantId: payload.grantId || null,
        tool: payload.tool || 'unknown',
        target: String(payload.target || '').slice(0, 500),
        status: payload.status,
        startedAt: payload.startedAt ?? (record.type === 'execution.started' ? record.recordedAt : null),
        finishedAt: payload.finishedAt ?? (record.type === 'execution.finished' ? record.recordedAt : null),
        eventId: record.eventId,
      });
    } else if (record.type === 'ledger.genesis') {
      _stmts.insertImport.run({
        importId: payload.importId || record.eventId,
        source: payload.source || 'legacy',
        sourceDigest: payload.sourceDigest || '',
        recoveredCount: Number(payload.recoveredCount) || 1,
        unknownCount: Number(payload.unknownCount) || 0,
        rejectedCount: Number(payload.rejectedCount) || 0,
        reportJson: JSON.stringify(payload.report || { eventId: record.eventId, grant: payload.grant || null }),
        importedAt: record.recordedAt,
      });
    } else if (record.type === 'plan.updated') {
      _stmts.upsertPlan.run({
        planId: payload.planId,
        revision: payload.revision,
        status: payload.status,
        summary: String(payload.summary || '').slice(0, 500),
        updatedAt: record.recordedAt,
        eventId: record.eventId,
      });
    }
    for (const ref of record.refs || []) {
      if (!ref || typeof ref.type !== 'string' || typeof ref.id !== 'string') continue;
      _stmts.insertRef.run(record.eventId, ref.type, ref.id);
    }
    _stmts.setMeta.run('lastAppliedSeq', String(record.seq));
    _stmts.setMeta.run('lastAppliedHash', record.hash);
  });
  txn();
  return { applied: true, eventId: record.eventId };
}

function catchUp(records) {
  const db = init({ strict: true });
  const last = Number(_stmts.getMeta.get('lastAppliedSeq')?.value || 0);
  let applied = 0;
  for (const record of records) {
    if (record.seq <= last) continue;
    apply(record);
    applied += 1;
  }
  return { applied, lastAppliedSeq: Number(_stmts.getMeta.get('lastAppliedSeq')?.value || 0) };
}

function verify(records) {
  const db = init({ strict: true });
  const rows = db.prepare('SELECT seq,event_id,hash FROM collab_events ORDER BY seq').all();
  const expected = records.slice().sort((left, right) => left.seq - right.seq);
  if (rows.length !== expected.length) return { ok: false, reason: 'event-count', expected: expected.length, actual: rows.length };
  for (let index = 0; index < expected.length; index += 1) {
    if (rows[index].seq !== expected[index].seq || rows[index].event_id !== expected[index].eventId || rows[index].hash !== expected[index].hash) {
      return { ok: false, reason: 'event-mismatch', seq: expected[index].seq };
    }
  }
  return { ok: true, count: rows.length, lastSeq: rows.length ? rows[rows.length - 1].seq : 0 };
}

function rebuild(records, options = {}) {
  const target = options.filePath || _filePath || dbPath();
  const backup = `${target}.backup-${process.pid}`;
  const ordered = records.slice().sort((left, right) => left.seq - right.seq);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  shutdown();
  let moved = false;
  try {
    try { fs.unlinkSync(backup); } catch {}
    if (fs.existsSync(target)) {
      fs.renameSync(target, backup);
      moved = true;
    }
    _filePath = target;
    init({ filePath: target, strict: true });
    catchUp(ordered);
    const verified = verify(ordered);
    if (!verified.ok) throw new Error(`collaboration projection rebuild verification failed: ${verified.reason}`);
    try { fs.unlinkSync(backup); } catch {}
    return { ok: true, count: ordered.length, lastSeq: verified.lastSeq };
  } catch (error) {
    shutdown();
    try { fs.unlinkSync(target); } catch {}
    try { fs.unlinkSync(`${target}-wal`); } catch {}
    try { fs.unlinkSync(`${target}-shm`); } catch {}
    if (moved) {
      try { fs.renameSync(backup, target); } catch {}
    }
    throw error;
  }
}

function timeline(filter = {}) {
  const db = init({ strict: true });
  const clauses = [];
  const values = [];
  if (filter.requestId) { clauses.push('json_extract(correlation_json,\'$.requestId\')=?'); values.push(filter.requestId); }
  if (filter.taskId) { clauses.push('json_extract(correlation_json,\'$.taskId\')=?'); values.push(filter.taskId); }
  if (filter.sessionId) { clauses.push('json_extract(correlation_json,\'$.sessionId\')=?'); values.push(filter.sessionId); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = Number.isSafeInteger(filter.limit) && filter.limit > 0 ? filter.limit : 100;
  return db.prepare(`SELECT seq,event_id,type,actor_json,correlation_json,refs_json,payload_json,provenance,occurred_at,recorded_at,prev_hash,hash FROM collab_events ${where} ORDER BY seq DESC LIMIT ?`).all(...values, limit);
}

function listGrants(filter = {}) {
  const db = init({ strict: true });
  const clauses = [];
  const values = [];
  if (filter.status) { clauses.push('status=?'); values.push(filter.status); }
  if (filter.scope) { clauses.push('scope=?'); values.push(filter.scope); }
  if (filter.userId) { clauses.push("json_extract(owner_json,'$.userId')=?"); values.push(String(filter.userId)); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return db.prepare(`SELECT * FROM collab_grants ${where} ORDER BY updated_at DESC LIMIT ?`).all(...values, Number.isSafeInteger(filter.limit) && filter.limit > 0 ? filter.limit : 100);
}

function shutdown() {
  if (_db) { try { _db.close(); } catch {} }
  _db = null;
  _stmts = {};
  _available = false;
}

module.exports = { init, apply, catchUp, verify, rebuild, timeline, listGrants, shutdown, dbPath };
