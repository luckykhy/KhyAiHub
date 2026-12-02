import type {
  BatchItemDecision,
  CollaborationAction,
  CollaborationDecision,
  CollaborationRequest as CollaborationRequestV1,
  CollaborationResponse as CollaborationResponseV1,
  CollaborationRequestV2,
  CollaborationResponseV2,
  CollaborationScopeValue,
} from '@khy/core';

export type {
  BatchItemDecision,
  CollaborationAction,
  CollaborationDecision,
  CollaborationRequestV1,
  CollaborationRequestV2,
  CollaborationResponseV1,
  CollaborationResponseV2,
  CollaborationScopeValue,
};

/** Desktop accepts the typed v2 contract while retaining the v1/legacy bridge. */
export type CollaborationRequest = CollaborationRequestV1 | CollaborationRequestV2;
export type CollaborationResponse = CollaborationResponseV1 | CollaborationResponseV2;

export interface LegacyControlRequest {
  tool_name?: string;
  input?: Record<string, unknown>;
}

export type ControlRequestPayload = CollaborationRequest | LegacyControlRequest;

export function isCanonicalCollaborationRequest(value: unknown): value is CollaborationRequest {
  if (!value || typeof value !== 'object') return false;
  const request = value as { version?: unknown; subtype?: unknown; requestId?: unknown; actions?: unknown; items?: unknown; questions?: unknown };
  return (request.version === 1 || request.version === 2)
    && request.subtype === 'can_use_tool'
    && typeof request.requestId === 'string'
    && request.requestId.length > 0
    && Array.isArray(request.actions)
    && Array.isArray(request.items)
    && Array.isArray(request.questions);
}

export function isCanonicalCollaborationRequestV2(value: unknown): value is CollaborationRequestV2 {
  return isCanonicalCollaborationRequest(value) && value.version === 2;
}

export interface CollaborationResponseInput {
  actionId: string;
  typed?: string;
  answers?: Record<string, unknown>;
  itemDecisions?: Record<string, unknown> | unknown[];
  text?: string;
}

export function collaborationResourceText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  const resource = value as { kind?: unknown; path?: unknown; command?: unknown; url?: unknown };
  if (resource.kind === 'command') return String(resource.command || '');
  if (resource.kind === 'url') return String(resource.url || '');
  return String(resource.path || '');
}

/** Common view over v1.subject and v2.binding; never guesses from display text. */
export function collaborationRequestView(request: CollaborationRequest): {
  tool: string;
  target: string;
  argsDigest: string;
  requestDigest?: string;
  risk: string;
  irreversible: boolean;
  policyVersion: string;
} {
  if (request.version === 2) {
    const binding = 'binding' in request ? request.binding : undefined;
    return {
      tool: binding?.tool || 'AskUserQuestion',
      target: binding ? collaborationResourceText(binding.target) : 'user-choice',
      argsDigest: binding?.argsDigest || '',
      requestDigest: request.requestDigest,
      risk: binding?.risk || 'safe',
      irreversible: binding?.irreversible === true,
      policyVersion: binding?.policyVersion || '',
    };
  }
  return { ...request.subject };
}

export function collaborationTypedPhrase(request: CollaborationRequest): string {
  return request.version === 2 ? request.typedConfirmation?.phrase || 'YES' : 'YES';
}

export function collaborationTypedRequired(request: CollaborationRequest, action?: CollaborationAction): boolean {
  return request.version === 2
    ? request.typedConfirmation?.required === true || action?.requiresTyped === true
    : request.requireTyped === true || action?.requiresTyped === true;
}

export function collaborationDiffPreview(request: CollaborationRequest): unknown {
  return request.presentation.diffPreview;
}

/**
 * Build the canonical response without guessing an action. Typed v2 responses
 * retain requestDigest/argsDigest and stable questionId/optionId answer keys.
 */
export function buildCollaborationResponse(
  request: CollaborationRequest,
  input: CollaborationResponseInput,
): CollaborationResponse | null {
  const action = request.actions.find((entry) => entry.id === input.actionId);
  if (!action) return null;
  const phrase = collaborationTypedPhrase(request);
  const needsTyped = collaborationTypedRequired(request, action);
  if (action.decision === 'allow' && needsTyped && input.typed !== phrase) return null;

  if (request.version === 2) {
    const base = {
      version: 2 as const,
      requestId: request.requestId,
      correlationId: request.correlationId,
      actionId: action.id,
    };
    if (action.decision === 'allow') {
      if (!('binding' in request) || !request.binding) return null;
      return {
        ...base,
        decision: 'allow',
        scope: action.scope,
        argsDigest: request.binding.argsDigest,
        requestDigest: request.requestDigest,
        ...(input.typed !== undefined ? { typed: input.typed } : {}),
        ...(input.itemDecisions !== undefined
          ? { itemDecisions: input.itemDecisions as BatchItemDecision[] }
          : {}),
      };
    }
    if (action.decision === 'deny') {
      return {
        ...base,
        decision: 'deny',
        reasonCode: 'user-denied',
        scope: action.scope,
        ...(input.text ? { text: input.text } : {}),
      };
    }
    if (action.decision === 'answer') {
      return {
        ...base,
        decision: 'answer',
        answers: (input.answers || {}) as Record<string, string | string[]>,
      };
    }
    return {
      ...base,
      decision: 'discuss',
      text: input.text?.trim() || 'Discussion requested',
    };
  }

  return {
    version: 1,
    requestId: request.requestId,
    decision: action.decision,
    scope: action.scope,
    actionId: action.id,
    ...(input.typed !== undefined ? { typed: input.typed } : {}),
    ...(input.answers !== undefined ? { answers: input.answers } : {}),
    ...(input.itemDecisions !== undefined ? { itemDecisions: input.itemDecisions } : {}),
    argsDigest: request.subject.argsDigest,
  };
}

export function denyCollaborationRequest(request: CollaborationRequest): CollaborationResponse {
  const action = request.actions.find((entry) => entry.decision === 'deny');
  if (request.version === 2) {
    return {
      version: 2,
      requestId: request.requestId,
      correlationId: request.correlationId,
      decision: 'deny',
      reasonCode: 'user-denied',
      ...(action ? { actionId: action.id, scope: action.scope } : { scope: 'once' as const }),
    };
  }
  return {
    version: 1,
    requestId: request.requestId,
    decision: 'deny',
    scope: action?.scope || 'once',
    ...(action ? { actionId: action.id } : {}),
    argsDigest: request.subject.argsDigest,
  };
}

export function buildBatchItemDecisions(
  request: CollaborationRequest,
  allowedItemIds: readonly string[],
): { itemId: string; decision: CollaborationDecision; scope: CollaborationScopeValue; reasonCode?: 'user-denied' }[] {
  const allowed = new Set(allowedItemIds);
  return request.items.map((item) => {
    const decision: CollaborationDecision = allowed.has(item.itemId) ? 'allow' : 'deny';
    return {
      itemId: item.itemId,
      decision,
      scope: 'once',
      ...(request.version === 2 && decision === 'deny' ? { reasonCode: 'user-denied' as const } : {}),
    };
  });
}

export function collaborationAnswerText(value: unknown): string {
  if (Array.isArray(value)) return value.map((entry) => collaborationAnswerText(entry)).filter(Boolean).join(', ');
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

export function collaborationRemainingSeconds(expiresAt: string | number | undefined, now: number): number | null {
  if (expiresAt === undefined) return null;
  const deadline = typeof expiresAt === 'number' ? expiresAt : Date.parse(expiresAt);
  if (!Number.isFinite(deadline)) return null;
  return Math.max(0, Math.ceil((deadline - now) / 1000));
}

export function formatCollaborationCountdown(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
}

export type ControlResponseAckStatus = 'accepted' | 'duplicate' | 'rejected' | 'expired' | 'unknown';

export interface ControlResponseAck {
  type: 'control_response_ack';
  requestId: string;
  status?: ControlResponseAckStatus;
  success?: boolean;
  duplicate?: boolean;
  code?: string;
  requestDigest?: string;
}

const TERMINAL_ACK_CODES = new Set(['NOT_FOUND', 'ALREADY_RESOLVED', 'EXPIRED', 'TURN_CLOSED']);

/** The renderer removes pending work only for accepted/duplicate acknowledgements. */
export function parseControlResponseAck(
  payload: Partial<ControlResponseAck>,
  request?: CollaborationRequest,
): { status: ControlResponseAckStatus; code: string; retryable: boolean; terminal: boolean } {
  const code = String(payload.code || '').trim().toUpperCase();
  let status = String(payload.status || '').trim().toLowerCase() as ControlResponseAckStatus;
  if (!status) {
    if (payload.success === true) status = payload.duplicate === true ? 'duplicate' : 'accepted';
    else if (payload.success === false) status = TERMINAL_ACK_CODES.has(code) ? 'expired' : 'rejected';
    else status = 'unknown';
  }
  const expectedDigest = request?.version === 2 ? request.requestDigest : undefined;
  const echoedDigest = payload.requestDigest;
  const digestMismatch = Boolean(expectedDigest && echoedDigest && expectedDigest !== echoedDigest);
  return {
    status,
    code,
    retryable: status === 'rejected' && !TERMINAL_ACK_CODES.has(code) && !digestMismatch,
    terminal: status === 'accepted' || status === 'duplicate' || status === 'expired'
      || TERMINAL_ACK_CODES.has(code) || digestMismatch,
  };
}
