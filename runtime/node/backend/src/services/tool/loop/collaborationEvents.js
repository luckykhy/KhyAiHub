'use strict';

/**
 * collaborationEvents.js — safe, concise projections for every host.
 * Transport adapters may rename fields, but may not add raw parameters, secrets,
 * internal prompts or diagnostic logs to the default event stream.
 */

const SENSITIVE_KEY = /(token|password|passwd|secret|apikey|api_key|authorization|cookie|credential)/i;

function redact(value, codec) {
  let safe = value;
  if (codec && typeof codec.redactSecrets === 'function') {
    try { safe = codec.redactSecrets(value); } catch { safe = value; }
  }
  if (Array.isArray(safe)) return safe.map((entry) => redact(entry));
  if (safe && typeof safe === 'object') {
    const out = {};
    for (const [key, entry] of Object.entries(safe)) out[key] = SENSITIVE_KEY.test(key) ? '[redacted]' : redact(entry);
    return out;
  }
  if (typeof safe === 'string') {
    return safe
      .replace(/Authorization\s*:\s*Bearer/gi, 'Authorization: [redacted]')
      .replace(/Authorization\s*:\s*Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Authorization: [redacted]')
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
      .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[redacted]')
      .replace(/(https?:\/\/)[^/@\s]+:[^/@\s]+@/gi, '$1[redacted]@');
  }
  return safe;
}

function codec() {
  try { return require('@khy/core'); } catch { return null; }
}

function interactionRequested(request) {
  const safe = redact(request, codec());
  return {
    version: 1,
    type: 'interaction.requested',
    eventId: `interaction:${request.requestId}`,
    at: Date.now(),
    scope: safe.correlationId || {},
    payload: {
      requestId: safe.requestId,
      kind: safe.kind,
      title: safe.title,
      summary: safe.summary,
      risk: safe.risk,
      actions: safe.actions,
      items: (safe.items || []).map((item) => ({
        itemId: item.itemId,
        callId: item.callId,
        toolName: item.toolName,
        action: item.action,
        resource: item.resource,
        risk: item.risk,
        redlines: item.redlines,
        diffSummary: item.diffSummary,
      })),
      questions: safe.questions,
      requireTyped: safe.requireTyped,
      expiresAt: safe.expiresAt,
      stage: safe.stage,
    },
  };
}

function interactionResolved(result) {
  return {
    version: 1,
    type: 'interaction.resolved',
    eventId: `interaction:${result.requestId}:resolved`,
    at: Date.now(),
    scope: result.correlationId || { turnId: 'turn', runId: result.runId || 'run' },
    payload: redact({
      requestId: result.requestId,
      decision: result.decision,
      scope: result.scope,
      actionId: result.actionId,
      reason: result.reason,
    }, codec()),
  };
}

function toolEvent(phase, toolCall) {
  const name = String(toolCall?.name || toolCall?.tool || 'tool');
  const input = toolCall?.params || toolCall?.input || {};
  const target = input.file_path || input.filePath || input.path || input.target || input.command || '';
  return {
    version: 1,
    type: phase === 'started' ? 'tool.started' : 'tool.finished',
    eventId: `tool:${toolCall?.id || toolCall?.callId || name}:${phase}`,
    at: Date.now(),
    scope: { turnId: toolCall?.turnId || toolCall?.runId || 'turn', callId: toolCall?.id || toolCall?.callId, runId: toolCall?.runId || 'run', taskId: toolCall?.taskId },
    payload: {
      tool: name,
      callId: toolCall?.id || toolCall?.callId,
      target: String(target).slice(0, 300),
      status: phase === 'started' ? 'running' : toolCall?.success === false ? 'error' : toolCall?.success === true ? 'ok' : 'unknown',
      elapsed: toolCall?.elapsed,
      summary: toolCall?.summary ? String(toolCall.summary).slice(0, 400) : undefined,
    },
  };
}

function planUpdated(plan) {
  return {
    version: 1,
    type: 'plan.updated',
    eventId: `plan:${plan?.id || plan?.taskId || 'current'}:${plan?.revision || Date.now()}`,
    at: Date.now(),
    scope: { turnId: plan?.turnId || plan?.runId || 'turn', taskId: plan?.taskId, runId: plan?.runId || 'run' },
    payload: {
      id: plan?.id,
      title: plan?.title,
      status: plan?.status,
      steps: (plan?.steps || []).map((step) => ({ id: step.id, label: step.label || step.title, status: step.status })),
    },
  };
}

module.exports = {
  redact,
  interactionRequested,
  interactionResolved,
  toolEvent,
  planUpdated,
};
