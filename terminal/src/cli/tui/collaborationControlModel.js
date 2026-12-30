'use strict';

/**
 * collaborationControlModel.js — pure adapter between canonical collaboration
 * requests and the existing Ink prompt components. No IO, no React.
 */

function typedV2Enabled(env = process.env) {
  return env.KHY_COLLABORATION_CONTROL_V2 === '1';
}

function isV2Request(request) {
  const envelope = request && request.request && typeof request.request === 'object' ? request.request : request;
  return !!(
    (envelope && envelope.version === 2 && envelope.kind) ||
    (envelope && envelope.input && envelope.input.collaboration && envelope.input.collaboration.version === 2)
  );
}

function v2Core() {
  const core = require('@khy/core');
  if (!core.InternalCollaborationRequestV2Schema || !core.validateResponseAgainstRequest) {
    throw new TypeError('collaboration v2 core is unavailable');
  }
  return core;
}

function parseV2(request) {
  const core = v2Core();
  const canonical = core.InternalCollaborationRequestV2Schema.parse(request);
  if (core.computeRequestDigest(canonical) !== canonical.requestDigest) {
    throw new TypeError('requestDigest does not match the request content');
  }
  return canonical;
}

function isCanonical(request) {
  const envelope = request && request.request && typeof request.request === 'object' ? request.request : request;
  if (envelope && envelope.version === 2 && envelope.kind) return typedV2Enabled();
  const input = envelope && envelope.input;
  if (input && input.collaboration && input.collaboration.version === 2) return typedV2Enabled();
  return !!(
    (envelope && envelope.version === 1 && envelope.kind) ||
    (input && (input.collaboration || input.kind || Array.isArray(input.actions) || Array.isArray(input.questions)))
  );
}

function canonicalOf(request) {
  // Canonical envelopes are parsed in place. Only legacy input uses this adapter.
  if (request && request.version === 2 && request.kind) return parseV2(request);
  if (request && request.request && request.request.version === 2 && request.request.kind) return parseV2(request.request);
  if (isV2Request(request)) return parseV2(v2Core().upgradeRequestToV2(request));
  if (request && request.version === 1 && request.kind) return request;
  const envelope = request && request.request && typeof request.request === 'object' ? request.request : request;
  const input = (envelope && envelope.input) || {};
  return {
    version: 1,
    subtype: 'can_use_tool',
    kind: input.kind || (Array.isArray(input.questions) && input.questions.length ? 'clarification' : 'approval'),
    requestId: String((request && request.requestId) || (envelope && envelope.requestId) || input.requestId || ''),
    correlationId: input.correlationId || { turnId: 'turn', runId: 'run', callId: input.requestId || 'call' },
    subject: {
      tool: (envelope && (envelope.tool_name || envelope.tool)) || 'tool',
      target: input.target || input.path || input.command || 'current task',
      argsDigest: input.argsDigest,
      risk: input.risk || 'unknown',
      irreversible: input.irreversible === true,
      policyVersion: input.policyVersion || 'collaboration-v1',
    },
    presentation: {
      title: input.title || '请确认当前操作',
      summary: input.summary || input.reason || input.command || input.path || '请确认当前操作',
      details: input.details,
      diffPreview: input.diffPreview,
    },
    actions: Array.isArray(input.actions) ? input.actions : [],
    items: Array.isArray(input.items) ? input.items : [],
    questions: Array.isArray(input.questions) ? input.questions : [],
    requireTyped: input.requireTyped === true || typeof input.requireTyped === 'string',
    typedConfirmation: typeof input.requireTyped === 'string' ? input.requireTyped : 'YES',
    expiresAt: input.expiresAt,
    stage: input.stage,
  };
}

function toQuestionRequest(canonical) {
  return {
    subtype: 'can_use_tool',
    tool_name: 'AskUserQuestion',
    input: {
      questions: (canonical.questions || []).map((question) => ({
        question: question.question,
        header: question.header,
        description: question.description,
        options: (question.options || []).map((option) => ({
          id: option.id,
          label: option.label,
          description: option.description,
          preview: option.preview,
        })),
        questionId: question.questionId,
        multiSelect: question.multiSelect,
        recommendedOptionId: question.recommendedOptionId,
        allowCustom: question.allowCustom,
      })),
    },
  };
}

function initialItemStates(items) {
  const states = new Map();
  for (const item of items || []) states.set(item.itemId, 'pending');
  return states;
}

function toggleItem(states, itemId) {
  const next = new Map(states);
  const current = next.get(itemId) || 'pending';
  next.set(itemId, current === 'allow' ? 'deny' : 'allow');
  return next;
}

function setAllItems(states, items, decision) {
  const next = new Map(states);
  for (const item of items || []) next.set(item.itemId, decision);
  return next;
}

function responseBase(canonical) {
  return canonical.version === 2
    ? {
        version: 2,
        requestId: canonical.requestId,
        correlationId: canonical.correlationId,
      }
    : { version: 1, requestId: canonical.requestId };
}

function buildResponse(canonical, input) {
  const response = { ...responseBase(canonical), decision: input.decision };
  if (canonical.version === 2 && input.decision === 'deny') {
    response.reasonCode = input.reasonCode || 'user-denied';
  }
  for (const field of ['actionId', 'scope', 'typed', 'argsDigest', 'answers', 'text', 'itemDecisions']) {
    if (input[field] !== undefined) response[field] = input[field];
  }
  if (canonical.version === 2) {
    if (response.decision === 'allow') {
      response.argsDigest = canonical.binding.argsDigest;
      response.requestDigest = canonical.requestDigest;
      if (input.itemDecisions) {
        response.itemDecisions = input.itemDecisions.map((entry) => ({
          ...entry,
          ...(entry.decision === 'deny' && !entry.reasonCode ? { reasonCode: 'user-denied' } : {}),
        }));
      }
    }
    v2Core().validateResponseAgainstRequest(canonical, response);
  }
  return response;
}

function submitBatch(canonical, states) {
  const itemDecisions = (canonical.items || []).map((item) => ({
    itemId: item.itemId,
    decision: states.get(item.itemId) === 'allow' ? 'allow' : 'deny',
    scope: 'once',
  }));
  const selectedAction = canonical.version === 2
    ? (canonical.actions || []).find((action) => action.decision === 'allow') || { id: 'allow-all' }
    : {};
  return buildResponse(canonical, {
    decision: 'allow',
    actionId: selectedAction.id,
    scope: 'once',
    ...(canonical.version === 1 ? { argsDigest: canonical.subject.argsDigest } : {}),
    itemDecisions,
  });
}

function submitApproval(canonical, action, typed) {
  return buildResponse(canonical, {
    decision: action.decision,
    actionId: action.id,
    scope: action.scope,
    ...(canonical.version === 1 ? { typed, argsDigest: canonical.subject.argsDigest } : { typed }),
  });
}

function submitClarification(canonical, answers, action) {
  return buildResponse(canonical, {
    decision: 'answer',
    actionId: action && action.id,
    answers,
  });
}

function submitDiscuss(canonical, text, action) {
  const discussAction = canonical.version === 2
    ? (canonical.actions || []).find((entry) => entry.decision === 'discuss') || action
    : action;
  return buildResponse(canonical, {
    decision: 'discuss',
    actionId: discussAction && discussAction.id,
    text: text || '用户请求讨论',
  });
}

function submitDeny(canonical, action) {
  const denyAction = canonical.version === 2
    ? (canonical.actions || []).find((entry) => entry.decision === 'deny') || action
    : action;
  return buildResponse(canonical, {
    decision: 'deny',
    actionId: denyAction && denyAction.id,
    scope: 'once',
  });
}

function visibleWindow(items, rows) {
  const all = items || [];
  const max = Math.max(1, Math.min(all.length, (Number(rows) || 24) - 9));
  return { items: all.slice(0, max), hidden: Math.max(0, all.length - max), max };
}

function frameRowCount({ request, rows }) {
  const canonical = canonicalOf(request);
  if (canonical.kind === 'clarification') return null;
  if (canonical.kind === 'batch') {
    const window = visibleWindow(canonical.items, rows);
    return 1 + 1 + window.items.length + (window.hidden ? 1 : 0) + 1 + 2;
  }
  const requiresTyped = canonical.version === 2
    ? !!(canonical.typedConfirmation && canonical.typedConfirmation.required)
    : canonical.requireTyped;
  return 1 + 1 + Math.max(1, canonical.actions.length) + (requiresTyped ? 1 : 0) + 1 + 2;
}

module.exports = {
  isCanonical,
  typedV2Enabled,
  isV2Request,
  canonicalOf,
  toQuestionRequest,
  initialItemStates,
  toggleItem,
  setAllItems,
  submitBatch,
  submitApproval,
  buildResponse,
  submitClarification,
  submitDiscuss,
  submitDeny,
  visibleWindow,
  frameRowCount,
};
