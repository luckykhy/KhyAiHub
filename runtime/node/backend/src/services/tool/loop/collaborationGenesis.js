'use strict';

/**
 * collaborationGenesis.js — idempotent legacy snapshot import into the authoritative
 * collaboration ledger. Historical approvals are facts, not newly active grants.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function sourcePath() {
  const { getDataHome } = require('../../../utils/dataHome');
  return path.join(getDataHome(), 'collaboration-grants.json');
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function readSource(filePath = sourcePath()) {
  if (!fs.existsSync(filePath)) return { filePath, exists: false, digest: null, grants: [] };
  const bytes = fs.readFileSync(filePath);
  let parsed;
  try { parsed = JSON.parse(bytes.toString('utf8')); } catch { return { filePath, exists: true, digest: sha256(bytes), grants: [], invalid: true }; }
  const grants = parsed && Array.isArray(parsed.grants) ? parsed.grants : [];
  return { filePath, exists: true, digest: sha256(bytes), grants };
}

function validGrant(grant) {
  return !!(
    grant && typeof grant.key === 'string' && grant.key &&
    grant.scope === 'always' && grant.binding && grant.owner &&
    typeof grant.owner.userId === 'string' && grant.owner.userId &&
    typeof grant.binding.workspaceRoot === 'string' && grant.binding.workspaceRoot &&
    grant.binding.irreversible === false && (!Array.isArray(grant.binding.redlines) || grant.binding.redlines.length === 0) &&
    ['safe', 'low', 'medium'].includes(grant.binding.risk)
  );
}

function eventForGrant(grant, source) {
  const eventId = `genesis:${source.digest}:${grant.key}`;
  const binding = grant.binding || {};
  return {
    schemaVersion: 1,
    eventId,
    type: 'ledger.genesis',
    occurredAt: Number.isSafeInteger(grant.createdAt) && grant.createdAt >= 0 ? grant.createdAt : null,
    actor: { kind: 'system', id: 'legacy-genesis', host: 'migration' },
    correlation: {
      sessionId: 'legacy',
      runId: 'legacy',
      turnId: 'legacy',
      ...(binding.taskId ? { taskId: binding.taskId } : {}),
      ...(binding.callId ? { callId: binding.callId } : {}),
      ...(grant.requestId ? { requestId: grant.requestId } : {}),
    },
    causationId: null,
    refs: [{ type: 'grant', id: grant.key }],
    provenance: 'legacy-genesis',
    payload: {
      source: source.filePath,
      sourceDigest: source.digest,
      importId: `import:${source.digest}`,
      summary: `Recovered legacy always grant ${grant.key}`,
      grant: {
        key: grant.key,
        scope: grant.scope,
        binding,
        owner: grant.owner,
        requestId: grant.requestId || null,
        createdAt: Number.isSafeInteger(grant.createdAt) ? grant.createdAt : null,
      },
    },
  };
}

function unknownEvent(source, index, reason) {
  return {
    schemaVersion: 1,
    eventId: `genesis:${source.digest}:unknown:${index}`,
    type: 'history.unknown',
    occurredAt: null,
    actor: { kind: 'system', id: 'legacy-genesis', host: 'migration' },
    correlation: { sessionId: 'legacy', runId: 'legacy', turnId: 'legacy' },
    causationId: null,
    refs: [],
    provenance: 'legacy-genesis',
    payload: { source: source.filePath, sourceDigest: source.digest, summary: `Unrecoverable legacy grant at index ${index}: ${reason}` },
  };
}

function dryRun(options = {}) {
  const source = readSource(options.filePath);
  const recovered = [];
  const unknown = [];
  if (!source.exists) return { source, recovered: 0, unknown: 0, rejected: 0, events: [], report: 'source-missing' };
  if (source.invalid) return { source, recovered: 0, unknown: 1, rejected: 0, events: [unknownEvent(source, -1, 'source JSON invalid')], report: 'source-invalid' };
  source.grants.forEach((grant, index) => {
    if (validGrant(grant)) recovered.push(eventForGrant(grant, source));
    else unknown.push(unknownEvent(source, index, 'grant failed schema/scope/risk validation'));
  });
  return {
    source,
    recovered: recovered.length,
    unknown: unknown.length,
    rejected: 0,
    events: [...recovered, ...unknown],
    report: 'ok',
  };
}

function importLegacy(options = {}) {
  const result = dryRun(options);
  if (!result.events.length) return { ...result, imported: 0, skipped: 0 };
  if (!options.ledger || typeof options.ledger.append !== 'function') throw new TypeError('ledger is required');
  const existing = new Set(options.ledger.replay()
    .filter((record) => record.type === 'ledger.genesis' || record.type === 'history.unknown')
    .map((record) => record.eventId));
  let backup = null;
  if (result.source.exists && options.backup !== false) {
    const backupPath = `${result.source.filePath}.legacy-backup.json`;
    if (!fs.existsSync(backupPath)) {
      fs.copyFileSync(result.source.filePath, backupPath, fs.constants.COPYFILE_EXCL);
      backup = backupPath;
    }
  }
  let imported = 0;
  let skipped = 0;
  for (const event of result.events) {
    if (existing.has(event.eventId)) { skipped += 1; continue; }
    options.ledger.append(event);
    existing.add(event.eventId);
    imported += 1;
  }
  return { ...result, imported, skipped, backup };
}

module.exports = { sourcePath, readSource, validGrant, dryRun, importLegacy, eventForGrant, unknownEvent };
