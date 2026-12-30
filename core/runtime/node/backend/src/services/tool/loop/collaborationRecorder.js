'use strict';

/**
 * collaborationRecorder.js — lifecycle recorder shared by broker, preflight,
 * permission boundary and hosts. It never decides authorization.
 */

const crypto = require('crypto');

function safeSummary(value, limit = 500) {
  const text = String(value || '');
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function correlationOf(request, binding, owner = {}) {
  const source = request?.correlationId || {};
  return {
    sessionId: owner.sessionId || source.sessionId || 'unknown',
    turnId: owner.turnId || source.turnId || binding?.turnId || 'unknown',
    runId: owner.runId || source.runId || binding?.runId || 'unknown',
    ...(owner.taskId || source.taskId || binding?.taskId ? { taskId: owner.taskId || source.taskId || binding.taskId } : {}),
    ...(owner.callId || source.callId || binding?.callId ? { callId: owner.callId || source.callId || binding.callId } : {}),
    ...(request?.requestId ? { requestId: request.requestId } : {}),
  };
}

function createCollaborationRecorder(options = {}) {
  const ledger = options.ledger || null;
  const stage = options.stage || 'observe';
  const host = options.host || 'khy';
  const now = options.now || Date.now;

  function append(type, payload, context = {}) {
    if (!ledger || typeof ledger.append !== 'function') return { ok: false, reason: 'ledger-unavailable' };
    const event = {
      schemaVersion: 1,
      eventId: `evt_${crypto.randomUUID()}`,
      type,
      occurredAt: Number.isSafeInteger(context.occurredAt) ? context.occurredAt : now(),
      actor: context.actor || { kind: 'system', id: 'collaboration', host },
      correlation: context.correlation || { sessionId: 'unknown', turnId: 'unknown', runId: 'unknown' },
      causationId: context.causationId || null,
      refs: Array.isArray(context.refs) ? context.refs : [],
      provenance: context.provenance || 'runtime',
      payload,
    };
    try {
      const result = ledger.append(event);
      return { ok: true, eventId: event.eventId, seq: result.record.seq, projectionError: result.projectionError };
    } catch (error) {
      if (context.critical && stage === 'enforce') return { ok: false, error, reason: 'ledger-write-failed' };
      return { ok: false, error, failSoft: true, reason: 'ledger-write-failed' };
    }
  }

  function recordRequested(request, binding, owner = {}) {
    return append('interaction.requested', {
      requestId: request.requestId,
      requestDigest: request.requestDigest || request.subject?.argsDigest || binding?.argsDigest || '',
      kind: request.kind,
      stage: request.stage || stage,
      summary: safeSummary(request.presentation?.summary || request.summary),
      subject: request.subject ? { ...request.subject } : {},
      items: (request.items || []).map((item) => ({
        itemId: item.itemId,
        callId: item.callId,
        toolName: item.toolName,
        action: item.action,
        resource: safeSummary(item.resource, 300),
        risk: item.risk,
        redlines: item.redlines || [],
        fingerprint: item.fingerprint,
      })),
    }, { correlation: correlationOf(request, binding, owner), actor: { kind: 'agent', id: 'tool-loop', host }, critical: stage === 'enforce' });
  }

  function recordDecision(request, response, owner = {}) {
    return append('interaction.decision_recorded', {
      requestId: request.requestId,
      decision: response?.decision || response?.behavior || 'unknown',
      scope: response?.scope || 'once',
      ...(response?.actionId ? { actionId: response.actionId } : {}),
      ...(response?.reasonCode ? { reasonCode: response.reasonCode } : {}),
    }, { correlation: correlationOf(request, null, owner), actor: { kind: 'human', id: owner.userId || 'user', host } });
  }

  function recordResolved(request, result, owner = {}) {
    return append('interaction.resolved', {
      requestId: request.requestId,
      decision: result.decision,
      scope: result.scope,
      ...(result.actionId ? { actionId: result.actionId } : {}),
      ...(result.reasonCode || result.reason ? { reasonCode: result.reasonCode || result.reason } : {}),
      ...(result.argsDigest || request.subject?.argsDigest ? { argsDigest: result.argsDigest || request.subject.argsDigest } : {}),
    }, { correlation: correlationOf(request, null, owner), actor: { kind: 'system', id: 'broker', host }, critical: stage === 'enforce' });
  }

  function recordRejected(request, reason, owner = {}) {
    return append('interaction.rejected', {
      requestId: request.requestId,
      decision: 'deny',
      scope: 'once',
      reasonCode: String(reason || 'rejected'),
    }, { correlation: correlationOf(request, null, owner), actor: { kind: 'system', id: 'broker', host } });
  }

  function recordExpired(request, owner = {}) {
    return append('interaction.expired', {
      requestId: request.requestId,
      decision: 'deny',
      scope: 'once',
      reasonCode: 'expired',
    }, { correlation: correlationOf(request, null, owner), actor: { kind: 'system', id: 'broker', host } });
  }

  function recordGrant(type, grant, request, owner = {}) {
    return append(`grant.${type}`, {
      grantId: grant.key,
      requestId: request?.requestId || grant.requestId,
      scope: grant.scope,
      status: type === 'issued' ? 'active' : type === 'consumed' ? 'consumed' : type === 'revoked' ? 'revoked' : 'expired',
      owner: grant.owner || owner,
      binding: grant.binding || {},
    }, { correlation: correlationOf(request, grant.binding, owner), refs: [{ type: 'grant', id: grant.key }], critical: stage === 'enforce' });
  }

  function recordExecution(type, payload, owner = {}) {
    return append(`execution.${type}`, {
      executionId: payload.executionId,
      callId: payload.callId,
      requestId: payload.requestId || null,
      grantId: payload.grantId || null,
      tool: payload.tool || 'unknown',
      target: safeSummary(payload.target, 300),
      status: payload.status,
    }, { correlation: correlationOf(payload.request ? { requestId: payload.requestId, correlationId: owner } : null, payload.binding, owner), actor: { kind: 'agent', id: 'tool-loop', host } });
  }

  function recordPlan(plan, owner = {}) {
    return append('plan.updated', {
      planId: plan.id || plan.planId,
      revision: Number(plan.revision) || 0,
      status: plan.status || 'unknown',
      summary: safeSummary(plan.title || plan.summary),
    }, { correlation: correlationOf(null, null, owner), actor: { kind: 'agent', id: 'tool-loop', host } });
  }

  return { append, recordRequested, recordDecision, recordResolved, recordRejected, recordExpired, recordGrant, recordExecution, recordPlan };
}

module.exports = { createCollaborationRecorder, correlationOf, safeSummary };
