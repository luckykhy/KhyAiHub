'use strict';

/**
 * collaborationLedgerService.js — process-level owner of the authoritative
 * collaboration ledger, its recorder and rebuildable SQLite projection.
 */

const path = require('path');
const { createCollaborationLedger } = require('./tool/loop/collaborationLedger');
const { createCollaborationRecorder } = require('./tool/loop/collaborationRecorder');
const { resolveCollaborationStage } = require('./tool/loop/collaborationStage');

let _runtime = null;

function getCollaborationRuntime(options = {}) {
  if (_runtime && !options.refresh) return _runtime;
  const stage = resolveCollaborationStage(options.stage || process.env.KHY_HUMAN_AGENT_STAGE);
  const { getDataHome, getProjectDataPath } = require('../utils/dataHome');
  const ledgerPath = path.join(getDataHome(), 'collaboration-events.jsonl');
  const projectionPath = getProjectDataPath('collaboration-projection.db');
  let ledger = null;
  let projection = null;
  let error = null;
  try {
    projection = require('./collaborationProjection');
    projection.init({ filePath: projectionPath });
  } catch (projectionError) {
    error = projectionError;
  }
  try {
    ledger = createCollaborationLedger({ filePath: ledgerPath, projection });
  } catch (ledgerError) {
    error = ledgerError;
  }
  const recorder = createCollaborationRecorder({ ledger, stage, host: options.host || 'khy' });
  _runtime = {
    stage,
    ledger,
    projection,
    recorder,
    ledgerPath,
    projectionPath,
    error,
    get available() { return !!ledger; },
  };
  return _runtime;
}

function resetCollaborationRuntime() {
  const runtime = _runtime;
  _runtime = null;
  try { runtime?.ledger?.close(); } catch {}
  try { runtime?.projection?.shutdown(); } catch {}
}

function foldGrants(records) {
  const grants = new Map();
  for (const record of records.slice().sort((left, right) => left.seq - right.seq)) {
    if (!record.type.startsWith('grant.')) continue;
    const payload = record.payload;
    const previous = grants.get(payload.grantId) || { grantId: payload.grantId, status: 'unknown' };
    grants.set(payload.grantId, { ...previous, ...payload, status: payload.status, lastEventId: record.eventId });
  }
  return grants;
}

function verifyCollaborationLedger() {
  const runtime = getCollaborationRuntime();
  if (!runtime.ledger) return { ok: false, reason: 'ledger-unavailable', error: runtime.error };
  const ledger = runtime.ledger.verify();
  const records = runtime.ledger.replay();
  const projection = runtime.projection && typeof runtime.projection.verify === 'function'
    ? runtime.projection.verify(records)
    : { ok: false, reason: 'projection-unavailable' };
  return { ok: ledger.ok && projection.ok, ledger, projection };
}

function rebuildCollaborationProjection() {
  const runtime = getCollaborationRuntime();
  if (!runtime.ledger) throw new Error('collaboration ledger unavailable');
  const records = runtime.ledger.replay();
  return runtime.projection.rebuild(records, { filePath: runtime.projectionPath });
}

function dryRunLegacyCollaboration(options = {}) {
  return require('./tool/loop/collaborationGenesis').dryRun(options);
}

function importLegacyCollaboration(options = {}) {
  const runtime = getCollaborationRuntime();
  if (!runtime.ledger) throw new Error('collaboration ledger unavailable');
  return require('./tool/loop/collaborationGenesis').importLegacy({ ...options, ledger: runtime.ledger });
}

function listCollaborationTimeline(filter = {}) {
  const runtime = getCollaborationRuntime();
  if (!runtime.projection) return [];
  return runtime.projection.timeline(filter);
}

function listCollaborationGrants(filter = {}) {
  const runtime = getCollaborationRuntime();
  if (!runtime.projection) return [];
  return runtime.projection.listGrants(filter);
}

function revokeCollaborationGrant(grantId, owner = {}) {
  const runtime = getCollaborationRuntime();
  if (!runtime.ledger) throw new Error('collaboration ledger unavailable');
  const records = runtime.ledger.replay();
  const grant = foldGrants(records).get(String(grantId));
  if (!grant) return { ok: false, reason: 'not-found' };
  if (owner.userId && grant.owner?.userId && String(owner.userId) !== String(grant.owner.userId)) {
    return { ok: false, reason: 'owner-mismatch' };
  }
  if (grant.status !== 'active') return { ok: false, reason: grant.status };
  const correlation = {
    sessionId: owner.sessionId || grant.owner?.sessionId || 'unknown',
    turnId: owner.turnId || grant.binding?.turnId || 'unknown',
    runId: owner.runId || grant.binding?.runId || 'unknown',
    ...(owner.taskId || grant.binding?.taskId ? { taskId: owner.taskId || grant.binding.taskId } : {}),
    ...(grant.requestId ? { requestId: grant.requestId } : {}),
  };
  const event = {
    schemaVersion: 1,
    eventId: `evt_${require('crypto').randomUUID()}`,
    type: 'grant.revoked',
    occurredAt: Date.now(),
    actor: { kind: 'human', id: owner.userId || 'user', host: owner.host || 'khy' },
    correlation,
    causationId: grant.lastEventId || null,
    refs: [{ type: 'grant', id: grant.grantId }],
    provenance: 'runtime',
    payload: {
      grantId: grant.grantId,
      requestId: grant.requestId,
      scope: grant.scope,
      status: 'revoked',
      owner: grant.owner || owner,
      binding: grant.binding || {},
    },
  };
  runtime.ledger.append(event);
  try { require('./tool/loop/collaborationGrantStore').revoke(grant.grantId); } catch {}
  return { ok: true, grantId: grant.grantId };
}

module.exports = {
  getCollaborationRuntime,
  resetCollaborationRuntime,
  verifyCollaborationLedger,
  rebuildCollaborationProjection,
  dryRunLegacyCollaboration,
  importLegacyCollaboration,
  listCollaborationTimeline,
  listCollaborationGrants,
  revokeCollaborationGrant,
};
