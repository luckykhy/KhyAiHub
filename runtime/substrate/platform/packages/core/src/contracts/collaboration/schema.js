'use strict';

const crypto = require('crypto');
const { z } = require('zod');

const COLLABORATION_VERSION = 1;
const COLLABORATION_KINDS = ['approval', 'clarification', 'plan_approval', 'batch'];
const COLLABORATION_DECISIONS = ['allow', 'deny', 'answer', 'discuss'];
const COLLABORATION_SCOPES = ['once', 'task', 'always'];
const COLLABORATION_EVENT_TYPES = [
  'turn.phase',
  'tool.started',
  'tool.finished',
  'interaction.requested',
  'interaction.resolved',
  'plan.updated',
  'task.completed',
];

const DigestSchema = z.string().regex(/^[a-f0-9]{64}$/, 'expected a lowercase SHA-256 digest');
const TimestampSchema = z.union([
  z.string().datetime({ offset: true }),
  z.number().int().nonnegative(),
]);

const CollaborationScopeSchema = z.object({
  turnId: z.string().min(1),
  runId: z.string().min(1),
  taskId: z.string().min(1).optional(),
  callId: z.string().min(1).optional(),
});

const CollaborationActionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
  decision: z.enum(COLLABORATION_DECISIONS),
  scope: z.enum(COLLABORATION_SCOPES),
  recommended: z.boolean().optional(),
  dangerous: z.boolean().optional(),
  requiresTyped: z.boolean().optional(),
});

const CollaborationItemSchema = z.object({
  itemId: z.string().min(1),
  callId: z.string().min(1),
  toolName: z.string().min(1),
  action: z.string().min(1),
  resource: z.string().min(1),
  risk: z.string().min(1),
  redlines: z.array(z.string().min(1)),
  fingerprint: DigestSchema,
  diffSummary: z.string().optional(),
});

const CollaborationQuestionOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
  preview: z.unknown().optional(),
});

const CollaborationQuestionSchema = z.object({
  questionId: z.string().min(1),
  header: z.string().min(1),
  description: z.string().optional(),
  question: z.string().min(1),
  options: z.array(CollaborationQuestionOptionSchema).min(1),
  multiSelect: z.boolean(),
  recommendedOptionId: z.string().min(1).optional(),
  allowCustom: z.boolean(),
});

const CollaborationRequestSchema = z.object({
  version: z.literal(COLLABORATION_VERSION),
  subtype: z.literal('can_use_tool'),
  kind: z.enum(COLLABORATION_KINDS),
  requestId: z.string().min(1),
  correlationId: CollaborationScopeSchema,
  subject: z.object({
    tool: z.string().min(1),
    target: z.string().min(1),
    argsDigest: DigestSchema,
    risk: z.string().min(1),
    irreversible: z.boolean(),
    policyVersion: z.string().min(1),
  }),
  presentation: z.object({
    title: z.string().min(1),
    summary: z.string().min(1),
    details: z.unknown().optional(),
    diffPreview: z.unknown().optional(),
  }),
  actions: z.array(CollaborationActionSchema).min(1),
  items: z.array(CollaborationItemSchema),
  questions: z.array(CollaborationQuestionSchema),
  requireTyped: z.boolean().optional(),
  expiresAt: TimestampSchema.optional(),
  stage: z.enum(['observe', 'assist', 'enforce']).optional(),
});

const CollaborationResponseSchema = z.object({
  version: z.literal(COLLABORATION_VERSION),
  requestId: z.string().min(1),
  decision: z.enum(COLLABORATION_DECISIONS),
  scope: z.enum(COLLABORATION_SCOPES),
  actionId: z.string().min(1).optional(),
  typed: z.string().optional(),
  answers: z.record(z.unknown()).optional(),
  itemDecisions: z.union([z.record(z.unknown()), z.array(z.unknown())]).optional(),
  argsDigest: DigestSchema.optional(),
});

const CollaborationEventSchema = z.object({
  version: z.literal(COLLABORATION_VERSION),
  type: z.enum(COLLABORATION_EVENT_TYPES),
  eventId: z.string().min(1),
  seq: z.number().int().nonnegative().optional(),
  at: TimestampSchema,
  scope: CollaborationScopeSchema,
  payload: z.unknown().refine((value) => value !== undefined, 'payload is required'),
});

const SENSITIVE_KEY = /(token|password|secret|apikey|authorization|cookie)/i;
const REDACTED = '[REDACTED]';

function redactString(value) {
  return value
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, `Bearer ${REDACTED}`)
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, REDACTED)
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, `$1${REDACTED}@`);
}

function redactSecrets(value, seen = new WeakSet()) {
  if (typeof value === 'string') {
    return redactString(value);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((entry) => redactSecrets(entry, seen));
    }
    const output = {};
    for (const [key, entry] of Object.entries(value)) {
      if (SENSITIVE_KEY.test(key.replace(/[^a-z0-9]/gi, ''))) {
        output[key] = REDACTED;
      } else {
        output[key] = redactSecrets(entry, seen);
      }
    }
    return output;
  } finally {
    seen.delete(value);
  }
}

function stableNormalize(value, seen = new WeakSet()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return undefined;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value !== 'object') {
    return String(value);
  }
  if (seen.has(value)) {
    throw new TypeError('Cannot fingerprint a circular argument structure');
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((entry) => stableNormalize(entry, seen) ?? null);
    }
    const output = {};
    for (const key of Object.keys(value).sort()) {
      const normalized = stableNormalize(value[key], seen);
      if (normalized !== undefined) {
        output[key] = normalized;
      }
    }
    return output;
  } finally {
    seen.delete(value);
  }
}

function fingerprintAction(input, args, context) {
  let source = input;
  if (typeof input === 'string') {
    source = { tool: input, args: args || {}, ...(context || {}) };
  }
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw new TypeError('fingerprintAction expects an action object');
  }
  if (source.policyVersion !== undefined || source.fingerprintVersion !== undefined) {
    return fingerprintActionV2(source);
  }
  const payload = stableNormalize({
    tool: source.tool ?? source.toolName ?? '',
    args: source.args ?? source.input ?? source.params ?? {},
    cwd: source.cwd ?? '',
    workspaceRoot: source.workspaceRoot ?? '',
    target: source.target ?? '',
  });
  return crypto.createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
}

function isDigest(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return '';
}

function normalizeRedlines(value) {
  if (Array.isArray(value)) {
    return value.filter((entry) => typeof entry === 'string' && entry.trim()).map((entry) => entry.trim());
  }
  return typeof value === 'string' && value.trim() ? [value.trim()] : [];
}

function defaultActions(kind, requireTyped, offerDiscuss) {
  if (requireTyped) {
    return [
      {
        id: 'allow-once',
        label: 'Allow this critical operation once',
        decision: 'allow',
        scope: 'once',
        recommended: true,
        dangerous: true,
        requiresTyped: true,
      },
      { id: 'deny', label: 'Deny', decision: 'deny', scope: 'once' },
    ];
  }
  if (kind === 'clarification') {
    return [
      { id: 'answer', label: 'Submit answers', decision: 'answer', scope: 'once', recommended: true },
      { id: 'discuss', label: 'Discuss first', decision: 'discuss', scope: 'once' },
      { id: 'deny', label: 'Cancel', decision: 'deny', scope: 'once' },
    ];
  }
  return [
    { id: 'allow-once', label: 'Allow once', decision: 'allow', scope: 'once', recommended: true },
    { id: 'allow-task', label: 'Allow for this task', decision: 'allow', scope: 'task' },
    { id: 'allow-always', label: 'Always allow', decision: 'allow', scope: 'always' },
    ...(offerDiscuss
      ? [{ id: 'discuss', label: 'Discuss first', decision: 'discuss', scope: 'once' }]
      : []),
    { id: 'deny', label: 'Deny', decision: 'deny', scope: 'once' },
  ];
}

function normalizeQuestion(raw, index) {
  const source = asObject(raw);
  const options = (Array.isArray(source.options) ? source.options : []).map((entry, optionIndex) => {
    const option = asObject(entry);
    return {
      id: firstString(option.id, `option-${optionIndex + 1}`),
      label: firstString(option.label, option.text, `Option ${optionIndex + 1}`),
      ...(typeof option.description === 'string' ? { description: option.description } : {}),
      ...(option.preview !== undefined ? { preview: option.preview } : {}),
    };
  });
  if (options.length === 0) {
    options.push({ id: 'option-1', label: 'Continue' });
  }
  let recommendedOptionId = firstString(
    source.recommendedOptionId,
    source.recommended_option_id,
    typeof source.recommendedOption === 'string' ? source.recommendedOption : '',
  );
  if (!recommendedOptionId && (source.recommended === true || source.recommendedOption === true)) {
    recommendedOptionId = options[0].id;
  }
  if (!recommendedOptionId) {
    const recommended = options.find((option) => /\(recommended\)/i.test(option.label));
    if (recommended) {
      recommendedOptionId = recommended.id;
    }
  }
  return {
    questionId: firstString(source.questionId, source.question_id, source.id, `question-${index + 1}`),
    header: firstString(source.header, `Question ${index + 1}`),
    ...(typeof source.description === 'string' ? { description: source.description } : {}),
    question: firstString(source.question, source.prompt, `Question ${index + 1}`),
    options,
    multiSelect: source.multiSelect === true || source.multi_select === true,
    ...(recommendedOptionId ? { recommendedOptionId } : {}),
    allowCustom: source.allowCustom ?? source.allow_custom ?? true,
  };
}

function normalizeItem(raw, index, defaults) {
  const source = typeof raw === 'string' ? { resource: raw } : asObject(raw);
  const toolName = firstString(source.toolName, source.tool_name, defaults.tool);
  const resource = firstString(source.resource, source.target, defaults.target);
  const args = source.args ?? source.input ?? source.params ?? defaults.args;
  const cwd = firstString(source.cwd, defaults.cwd);
  const workspaceRoot = firstString(source.workspaceRoot, defaults.workspaceRoot);
  return {
    itemId: firstString(source.itemId, source.item_id, `item-${index + 1}`),
    callId: firstString(source.callId, source.call_id, defaults.callId),
    toolName,
    action: firstString(source.action, 'execute'),
    resource,
    risk: firstString(source.risk, defaults.risk),
    redlines: normalizeRedlines(source.redlines),
    fingerprint: isDigest(source.fingerprint)
      ? source.fingerprint
      : fingerprintAction({ tool: toolName, args, cwd, workspaceRoot, target: resource }),
    ...(typeof source.diffSummary === 'string' ? { diffSummary: source.diffSummary } : {}),
  };
}

function normalizeLegacyRequest(input, context = {}) {
  if (input && input.version === COLLABORATION_V2_VERSION) {
    return downgradeRequestToV1(input);
  }
  if (input && input.version === COLLABORATION_VERSION && input.subtype === 'can_use_tool') {
    return CollaborationRequestSchema.parse(redactSecrets(input));
  }
  const envelope = asObject(input);
  const request = asObject(envelope.request);
  const toolInput = asObject(request.input);
  const toolName = firstString(request.tool_name, request.toolName, request.tool, 'tool');
  const sourceCorrelation = asObject(envelope.correlationId || envelope.correlation || toolInput.correlationId);
  const turnId = firstString(envelope.turnId, toolInput.turnId, sourceCorrelation.turnId, context.turnId, 'legacy-turn');
  const runId = firstString(envelope.runId, toolInput.runId, sourceCorrelation.runId, context.runId, 'legacy-run');
  const taskId = firstString(envelope.taskId, toolInput.taskId, sourceCorrelation.taskId, context.taskId);
  const callId = firstString(envelope.callId, toolInput.callId, sourceCorrelation.callId, context.callId, 'legacy-call');
  const cwd = firstString(envelope.cwd, toolInput.cwd, context.cwd);
  const workspaceRoot = firstString(envelope.workspaceRoot, toolInput.workspaceRoot, context.workspaceRoot);
  const target = firstString(toolInput.target, toolInput.resource, toolInput.path, toolInput.file_path, toolInput.command, toolName);
  const questions = Array.isArray(toolInput.questions) ? toolInput.questions : [];
  const rawItems = Array.isArray(toolInput.items) ? toolInput.items : [];
  const kind = firstString(request.kind, toolInput.kind) ||
    (rawItems.length > 1 || toolInput.kind === 'batch'
      ? 'batch'
      : questions.length > 0 || /question/i.test(toolName)
        ? 'clarification'
        : 'approval');
  const requireTyped = typeof toolInput.requireTyped === 'string'
    ? true
    : toolInput.requireTyped === true;
  const risk = firstString(toolInput.risk, toolInput.level, 'unknown');
  const argsDigest = isDigest(toolInput.argsDigest)
    ? toolInput.argsDigest
    : fingerprintAction({ tool: toolName, args: toolInput, cwd, workspaceRoot, target });
  const explanation = asObject(toolInput.explanation);
  const title = firstString(toolInput.title, requireTyped ? `Critical: ${toolName}` : `${toolName} confirmation`);
  const summary = firstString(
    toolInput.summary,
    toolInput.reason,
    explanation.text,
    toolInput.command,
    `Review ${toolName} before it runs.`,
  );
  const offerDiscuss = Array.isArray(toolInput.options) &&
    toolInput.options.some((option) => String(option).toLowerCase() === 'discuss');
  const actions = Array.isArray(toolInput.actions) && toolInput.actions.length > 0
    ? toolInput.actions
    : defaultActions(kind, requireTyped, offerDiscuss);
  const items = rawItems.length > 0
    ? rawItems.map((item, index) => normalizeItem(item, index, {
      tool: toolName,
      target,
      args: toolInput,
      cwd,
      workspaceRoot,
      callId,
      risk,
    }))
    : kind === 'clarification' || kind === 'plan_approval'
      ? []
      : [normalizeItem({}, 0, {
        tool: toolName,
        target,
        args: toolInput,
        cwd,
        workspaceRoot,
        callId,
        risk,
      })];
  const candidate = {
    version: COLLABORATION_VERSION,
    subtype: 'can_use_tool',
    kind,
    requestId: firstString(envelope.requestId, toolInput.requestId),
    correlationId: {
      turnId,
      runId,
      ...(taskId ? { taskId } : {}),
      callId,
    },
    subject: {
      tool: toolName,
      target,
      argsDigest,
      risk,
      irreversible: toolInput.irreversible === true,
      policyVersion: firstString(toolInput.policyVersion, 'legacy-v1'),
    },
    presentation: {
      title,
      summary,
      ...(toolInput.details !== undefined ? { details: toolInput.details } : {}),
      ...(toolInput.diffPreview !== undefined ? { diffPreview: toolInput.diffPreview } : {}),
    },
    actions,
    items,
    questions: questions.map(normalizeQuestion),
    ...(toolInput.requireTyped !== undefined ? { requireTyped } : {}),
    ...(toolInput.expiresAt !== undefined ? { expiresAt: toolInput.expiresAt } : {}),
    ...(COLLABORATION_STAGE_VALUES.includes(toolInput.stage) ? { stage: toolInput.stage } : {}),
  };
  return CollaborationRequestSchema.parse(redactSecrets(candidate));
}

function normalizeScope(value, fallback = 'once') {
  if (COLLABORATION_SCOPES.includes(value)) {
    return value;
  }
  if (value === 'session' || value === 'allow-session') {
    return 'task';
  }
  if (value === 'forever' || value === 'always' || value === 'allow-always') {
    return 'always';
  }
  return fallback;
}

function unwrapLegacyResponse(raw) {
  let node = raw;
  let requestId = '';
  for (let depth = 0; depth < 8 && node && typeof node === 'object'; depth += 1) {
    requestId = requestId || firstString(node.requestId, node.request_id);
    if (node.type === 'control_response' && node.response && typeof node.response === 'object') {
      node = node.response;
      continue;
    }
    if (node.subtype === 'success' && node.response && typeof node.response === 'object') {
      node = node.response;
      continue;
    }
    if (node.response && typeof node.response === 'object') {
      node = node.response.response && typeof node.response.response === 'object'
        ? node.response.response
        : node.response;
      continue;
    }
    break;
  }
  return { node, requestId };
}

function normalizeLegacyResponse(input, requestId) {
  if (input && input.version === COLLABORATION_V2_VERSION) {
    return downgradeResponseToV1(input);
  }
  if (input && input.version === COLLABORATION_VERSION && input.requestId && input.decision) {
    return CollaborationResponseSchema.parse(input);
  }
  const { node, requestId: nestedRequestId } = unwrapLegacyResponse(input);
  const source = asObject(node);
  const updatedInput = asObject(source.updatedInput);
  const answers = asObject(source.answers || updatedInput.answers);
  const hasAnswers = Object.keys(answers).length > 0;
  const rawDecision = node === true
    ? 'allow'
    : node === false
      ? 'deny'
      : typeof node === 'string'
        ? node
        : firstString(source.decision, source.behavior, source.outcome);
  let decision = rawDecision;
  let scope = normalizeScope(source.scope || source.permissionScope, 'once');
  if (rawDecision === 'always') {
    decision = 'allow';
    scope = 'always';
  } else if (rawDecision === 'allow-always') {
    decision = 'allow';
    scope = 'always';
  } else if (rawDecision === 'allow-session') {
    decision = 'allow';
    scope = 'task';
  } else if (rawDecision === 'allow' && hasAnswers) {
    decision = 'answer';
  } else if (!rawDecision && hasAnswers) {
    decision = 'answer';
  }
  if (!COLLABORATION_DECISIONS.includes(decision)) {
    decision = 'deny';
    scope = 'once';
  }
  const itemDecisions = source.itemDecisions ?? updatedInput.itemDecisions;
  const argsDigest = firstString(source.argsDigest, updatedInput.argsDigest);
  return CollaborationResponseSchema.parse({
    version: COLLABORATION_VERSION,
    requestId: firstString(requestId, nestedRequestId, 'legacy-response'),
    decision,
    scope,
    ...(firstString(source.actionId, source.action_id) ? { actionId: firstString(source.actionId, source.action_id) } : {}),
    ...(typeof source.typed === 'string' ? { typed: source.typed } : {}),
    ...(hasAnswers ? { answers } : {}),
    ...(itemDecisions !== undefined ? { itemDecisions } : {}),
    ...(isDigest(argsDigest) ? { argsDigest } : {}),
  });
}

function encodeLegacyRequest(request) {
  if (request && request.version === COLLABORATION_V2_VERSION) {
    return encodeLegacyRequestV2(request);
  }
  const canonical = CollaborationRequestSchema.parse(request);
  return {
    requestId: canonical.requestId,
    request: {
      subtype: 'can_use_tool',
      tool_name: canonical.subject.tool,
      input: {
        kind: canonical.kind,
        correlationId: canonical.correlationId,
        target: canonical.subject.target,
        argsDigest: canonical.subject.argsDigest,
        risk: canonical.subject.risk,
        irreversible: canonical.subject.irreversible,
        policyVersion: canonical.subject.policyVersion,
        title: canonical.presentation.title,
        summary: canonical.presentation.summary,
        ...(canonical.presentation.details !== undefined ? { details: canonical.presentation.details } : {}),
        ...(canonical.presentation.diffPreview !== undefined ? { diffPreview: canonical.presentation.diffPreview } : {}),
        actions: canonical.actions,
        items: canonical.items,
        questions: canonical.questions,
        ...(canonical.requireTyped !== undefined ? { requireTyped: canonical.requireTyped } : {}),
        ...(canonical.expiresAt !== undefined ? { expiresAt: canonical.expiresAt } : {}),
        ...(canonical.stage !== undefined ? { stage: canonical.stage } : {}),
      },
    },
  };
}

function encodeLegacyResponse(response) {
  if (response && response.version === COLLABORATION_V2_VERSION) {
    return encodeLegacyResponseV2(response);
  }
  const canonical = CollaborationResponseSchema.parse(response);
  if (canonical.decision === 'allow' && canonical.scope === 'always') {
    return {
      behavior: 'allow-always',
      ...(canonical.actionId ? { actionId: canonical.actionId } : {}),
      ...(canonical.typed !== undefined ? { typed: canonical.typed } : {}),
      ...(canonical.itemDecisions !== undefined ? { itemDecisions: canonical.itemDecisions } : {}),
      ...(canonical.argsDigest ? { argsDigest: canonical.argsDigest } : {}),
    };
  }
  return {
    behavior: canonical.decision === 'answer' ? 'allow' : canonical.decision,
    scope: canonical.scope,
    ...(canonical.actionId ? { actionId: canonical.actionId } : {}),
    ...(canonical.typed !== undefined ? { typed: canonical.typed } : {}),
    ...(canonical.answers !== undefined ? { updatedInput: { answers: canonical.answers } } : {}),
    ...(canonical.itemDecisions !== undefined ? { itemDecisions: canonical.itemDecisions } : {}),
    ...(canonical.argsDigest ? { argsDigest: canonical.argsDigest } : {}),
  };
}

const COLLABORATION_V2_VERSION = 2;
const FINGERPRINT_VERSION = 2;

const RiskLevel = Object.freeze({
  SAFE: 'safe',
  LOW: 'low',
  MEDIUM: 'medium',
  HIGH: 'high',
  CRITICAL: 'critical',
});
const RedlineCode = Object.freeze({
  DESTRUCTIVE: 'destructive',
  PRIVILEGE_ESCALATION: 'privilege-escalation',
  CREDENTIAL_ACCESS: 'credential-access',
  NETWORK_EGRESS: 'network-egress',
  IRREVERSIBLE: 'irreversible',
  POLICY_OVERRIDE: 'policy-override',
  OTHER: 'other',
});
const ItemEffect = Object.freeze({
  READ: 'read',
  WRITE: 'write',
  EXECUTE: 'execute',
  NETWORK: 'network',
  DELETE: 'delete',
});
const CollaborationStage = Object.freeze({
  OBSERVE: 'observe',
  ASSIST: 'assist',
  ENFORCE: 'enforce',
});
const InteractionStatus = Object.freeze({
  PENDING: 'pending',
  RESOLVED: 'resolved',
  EXPIRED: 'expired',
  CANCELLED: 'cancelled',
});
const GrantStatus = Object.freeze({
  ACTIVE: 'active',
  REVOKED: 'revoked',
  EXPIRED: 'expired',
  CONSUMED: 'consumed',
});
const ReasonCode = Object.freeze({
  USER_DENIED: 'user-denied',
  POLICY_DENIED: 'policy-denied',
  REDLINE_DENIED: 'redline-denied',
  EXPIRED: 'expired',
  INVALID_RESPONSE: 'invalid-response',
  CANCELLED: 'cancelled',
  NEEDS_DISCUSSION: 'needs-discussion',
  MISSING_INFORMATION: 'missing-information',
});

const RISK_LEVEL_VALUES = Object.freeze(Object.values(RiskLevel));
const REDLINE_CODE_VALUES = Object.freeze(Object.values(RedlineCode));
const ITEM_EFFECT_VALUES = Object.freeze(Object.values(ItemEffect));
const COLLABORATION_STAGE_VALUES = Object.freeze(Object.values(CollaborationStage));
const INTERACTION_STATUS_VALUES = Object.freeze(Object.values(InteractionStatus));
const GRANT_STATUS_VALUES = Object.freeze(Object.values(GrantStatus));
const REASON_CODE_VALUES = Object.freeze(Object.values(ReasonCode));

const strictObject = (shape) => z.object(shape).strict();
const NonEmptyStringSchema = z.string().min(1);
const DigestSchemaV2 = DigestSchema;

const CollaborationScopeV2Schema = strictObject({
  sessionId: NonEmptyStringSchema,
  turnId: NonEmptyStringSchema,
  runId: NonEmptyStringSchema,
  taskId: NonEmptyStringSchema.optional(),
  callId: NonEmptyStringSchema.optional(),
});

const ResourceRefSchema = z.discriminatedUnion('kind', [
  strictObject({ kind: z.literal('file'), path: NonEmptyStringSchema }),
  strictObject({ kind: z.literal('command'), command: NonEmptyStringSchema }),
  strictObject({ kind: z.literal('url'), url: z.string().url() }),
  strictObject({ kind: z.literal('workspace'), path: NonEmptyStringSchema }),
]);

const PresentationEvidenceSchema = z.discriminatedUnion('kind', [
  strictObject({ kind: z.literal('text'), text: z.string() }),
  strictObject({
    kind: z.literal('diff-summary'),
    summary: NonEmptyStringSchema,
    additions: z.number().int().nonnegative().optional(),
    deletions: z.number().int().nonnegative().optional(),
  }),
  strictObject({ kind: z.literal('file-list'), files: z.array(NonEmptyStringSchema).min(1) }),
  strictObject({
    kind: z.literal('test-result'),
    suite: NonEmptyStringSchema,
    passed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  }),
  strictObject({
    kind: z.literal('artifact-ref'),
    ref: NonEmptyStringSchema,
    mediaType: NonEmptyStringSchema.optional(),
    digest: DigestSchemaV2.optional(),
  }),
]).superRefine((value, ctx) => {
  if (value.kind === 'test-result' && value.passed + value.failed !== value.total) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'test-result counts must add up to total',
      path: ['total'],
    });
  }
});

const ExtensionPayloadSchema = strictObject({
  version: z.number().int().positive(),
  namespace: NonEmptyStringSchema,
  data: z.unknown().refine((value) => value !== undefined, 'extension data is required'),
});

const TypedConfirmationSchema = strictObject({
  required: z.boolean(),
  phrase: NonEmptyStringSchema,
  prompt: NonEmptyStringSchema.optional(),
}).refine((value) => !value.required || Boolean(value.phrase), {
  message: 'a typed confirmation phrase is required',
  path: ['phrase'],
});

const ActionBindingSchema = strictObject({
  tool: NonEmptyStringSchema,
  target: ResourceRefSchema,
  argsDigest: DigestSchemaV2,
  cwd: NonEmptyStringSchema.optional(),
  workspaceRoot: NonEmptyStringSchema.optional(),
  policyVersion: NonEmptyStringSchema,
  risk: z.enum(RISK_LEVEL_VALUES),
  irreversible: z.boolean(),
  redlines: z.array(z.enum(REDLINE_CODE_VALUES)),
  taskId: NonEmptyStringSchema.optional(),
  runId: NonEmptyStringSchema.optional(),
  callId: NonEmptyStringSchema.optional(),
});

const CollaborationActionV2Schema = strictObject({
  id: NonEmptyStringSchema,
  label: NonEmptyStringSchema,
  description: z.string().optional(),
  decision: z.enum(COLLABORATION_DECISIONS),
  scope: z.enum(COLLABORATION_SCOPES),
  recommended: z.boolean().optional(),
  dangerous: z.boolean().optional(),
  requiresTyped: z.boolean().optional(),
});

const CollaborationItemV2Schema = strictObject({
  itemId: NonEmptyStringSchema,
  callId: NonEmptyStringSchema,
  toolName: NonEmptyStringSchema,
  action: NonEmptyStringSchema,
  resource: ResourceRefSchema,
  effect: z.enum(ITEM_EFFECT_VALUES),
  risk: z.enum(RISK_LEVEL_VALUES),
  redlines: z.array(z.enum(REDLINE_CODE_VALUES)),
  fingerprint: DigestSchemaV2,
  diffSummary: z.string().optional(),
});

const CollaborationQuestionOptionV2Schema = strictObject({
  id: NonEmptyStringSchema,
  label: NonEmptyStringSchema,
  description: z.string().optional(),
  preview: PresentationEvidenceSchema.optional(),
});

const CollaborationQuestionV2Schema = strictObject({
  questionId: NonEmptyStringSchema,
  header: NonEmptyStringSchema,
  description: z.string().optional(),
  question: NonEmptyStringSchema,
  options: z.array(CollaborationQuestionOptionV2Schema).min(1),
  multiSelect: z.boolean(),
  recommendedOptionId: NonEmptyStringSchema.optional(),
  allowCustom: z.boolean(),
});

const CollaborationPlanStepV2Schema = strictObject({
  stepId: NonEmptyStringSchema,
  title: NonEmptyStringSchema,
  description: z.string().optional(),
  effect: z.enum(ITEM_EFFECT_VALUES),
  risk: z.enum(RISK_LEVEL_VALUES),
  resource: ResourceRefSchema.optional(),
});

const CollaborationPresentationV2Schema = strictObject({
  title: NonEmptyStringSchema,
  summary: NonEmptyStringSchema,
  preview: z.array(PresentationEvidenceSchema).optional(),
  details: z.array(PresentationEvidenceSchema).optional(),
  diffPreview: z.array(PresentationEvidenceSchema).optional(),
  extensions: z.array(ExtensionPayloadSchema).optional(),
});

const requestV2Base = {
  version: z.literal(COLLABORATION_V2_VERSION),
  subtype: z.literal('can_use_tool'),
  requestId: NonEmptyStringSchema,
  requestDigest: DigestSchemaV2,
  fingerprintVersion: z.literal(FINGERPRINT_VERSION).optional(),
  correlationId: CollaborationScopeV2Schema,
  presentation: CollaborationPresentationV2Schema,
  actions: z.array(CollaborationActionV2Schema).min(1),
  items: z.array(CollaborationItemV2Schema),
  questions: z.array(CollaborationQuestionV2Schema),
  typedConfirmation: TypedConfirmationSchema.optional(),
  expiresAt: TimestampSchema.optional(),
  stage: z.enum(COLLABORATION_STAGE_VALUES).optional(),
  extensions: z.array(ExtensionPayloadSchema).optional(),
};

const requestV2Variants = [
  strictObject({
    ...requestV2Base,
    kind: z.literal('approval'),
    binding: ActionBindingSchema,
    items: z.array(CollaborationItemV2Schema).min(1),
    questions: z.array(CollaborationQuestionV2Schema).length(0),
  }),
  strictObject({
    ...requestV2Base,
    kind: z.literal('batch'),
    binding: ActionBindingSchema,
    items: z.array(CollaborationItemV2Schema).min(2),
    questions: z.array(CollaborationQuestionV2Schema).length(0),
  }),
  strictObject({
    ...requestV2Base,
    kind: z.literal('clarification'),
    items: z.array(CollaborationItemV2Schema).length(0),
    questions: z.array(CollaborationQuestionV2Schema).min(1),
  }),
  strictObject({
    ...requestV2Base,
    kind: z.literal('plan_approval'),
    binding: ActionBindingSchema,
    items: z.array(CollaborationItemV2Schema).length(0),
    questions: z.array(CollaborationQuestionV2Schema).length(0),
    planId: NonEmptyStringSchema,
    revision: z.number().int().nonnegative(),
    steps: z.array(CollaborationPlanStepV2Schema).min(1),
    riskSummary: NonEmptyStringSchema,
    validationSummary: NonEmptyStringSchema,
  }),
];

function addRequestIntegrityIssues(request, ctx) {
  const ids = [
    ['action', request.actions, 'actions'],
    ['item', request.items, 'items'],
    ['question', request.questions, 'questions'],
    ['step', request.steps || [], 'steps'],
  ];
  for (const [label, entries, path] of ids) {
    const seen = new Set();
    entries.forEach((entry, index) => {
      const id = entry.id || entry.itemId || entry.questionId || entry.stepId;
      if (seen.has(id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `duplicate ${label} id: ${id}`,
          path: [path, index],
        });
      }
      seen.add(id);
    });
  }
  request.questions.forEach((question, questionIndex) => {
    const optionIds = question.options.map((option) => option.id);
    if (new Set(optionIds).size !== optionIds.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `duplicate option id for question ${question.questionId}`,
        path: ['questions', questionIndex, 'options'],
      });
    }
    if (question.recommendedOptionId && !optionIds.includes(question.recommendedOptionId)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `unknown recommended option id: ${question.recommendedOptionId}`,
        path: ['questions', questionIndex, 'recommendedOptionId'],
      });
    }
  });
}

const CollaborationRequestV2Schema = z.discriminatedUnion('kind', requestV2Variants)
  .superRefine(addRequestIntegrityIssues);

const ServerContextSchema = strictObject({
  receivedAt: TimestampSchema,
  issuer: NonEmptyStringSchema,
  policySnapshotDigest: DigestSchemaV2.optional(),
});

const InternalCollaborationRequestV2Schema = z.discriminatedUnion(
  'kind',
  requestV2Variants.map((variant) => variant.extend({ server: ServerContextSchema.optional() })),
).superRefine(addRequestIntegrityIssues);

const AnswerValueSchema = z.union([
  NonEmptyStringSchema,
  z.array(NonEmptyStringSchema).min(1),
]);

const BatchItemDecisionSchema = z.discriminatedUnion('decision', [
  strictObject({
    itemId: NonEmptyStringSchema,
    decision: z.literal('allow'),
    scope: z.literal('once'),
    reasonCode: z.enum(REASON_CODE_VALUES).optional(),
  }),
  strictObject({
    itemId: NonEmptyStringSchema,
    decision: z.literal('deny'),
    scope: z.literal('once'),
    reasonCode: z.enum(REASON_CODE_VALUES),
  }),
]);

const responseV2Base = {
  version: z.literal(COLLABORATION_V2_VERSION),
  requestId: NonEmptyStringSchema,
  correlationId: CollaborationScopeV2Schema,
  reasonCode: z.enum(REASON_CODE_VALUES).optional(),
  extensions: z.array(ExtensionPayloadSchema).optional(),
};

const CollaborationResponseV2Schema = z.discriminatedUnion('decision', [
  strictObject({
    ...responseV2Base,
    decision: z.literal('allow'),
    actionId: NonEmptyStringSchema,
    scope: z.enum(COLLABORATION_SCOPES),
    argsDigest: DigestSchemaV2,
    requestDigest: DigestSchemaV2,
    typed: z.string().optional(),
    itemDecisions: z.array(BatchItemDecisionSchema).optional(),
  }),
  strictObject({
    ...responseV2Base,
    decision: z.literal('deny'),
    reasonCode: z.enum(REASON_CODE_VALUES),
    actionId: NonEmptyStringSchema.optional(),
    scope: z.enum(COLLABORATION_SCOPES).optional(),
    text: z.string().optional(),
  }),
  strictObject({
    ...responseV2Base,
    decision: z.literal('answer'),
    actionId: NonEmptyStringSchema.optional(),
    answers: z.record(NonEmptyStringSchema, AnswerValueSchema),
  }),
  strictObject({
    ...responseV2Base,
    decision: z.literal('discuss'),
    actionId: NonEmptyStringSchema.optional(),
    text: NonEmptyStringSchema,
  }),
]);

function fingerprintActionV2(input, args, context) {
  let source = input;
  if (typeof input === 'string') {
    source = { tool: input, args: args || {}, ...(context || {}) };
  }
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw new TypeError('fingerprintActionV2 expects an action object');
  }
  const payload = stableNormalize({
    fingerprintVersion: source.fingerprintVersion ?? FINGERPRINT_VERSION,
    policyVersion: source.policyVersion ?? '',
    tool: source.tool ?? source.toolName ?? '',
    args: source.args ?? source.input ?? source.params ?? {},
    cwd: source.cwd ?? '',
    workspaceRoot: source.workspaceRoot ?? '',
    target: source.target ?? '',
  });
  return crypto.createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
}

function computeRequestDigest(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new TypeError('computeRequestDigest expects a request object');
  }
  const source = { ...request };
  delete source.requestDigest;
  const payload = stableNormalize(source);
  return crypto.createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
}

function normalizeRiskV2(value) {
  const candidate = firstString(value).toLowerCase();
  if (candidate === 'safe' || candidate === 'l0') return RiskLevel.SAFE;
  if (candidate === 'low' || candidate === 'l1') return RiskLevel.LOW;
  if (candidate === 'high') return RiskLevel.HIGH;
  if (candidate === 'critical' || candidate === 'l2') return RiskLevel.CRITICAL;
  return RiskLevel.MEDIUM;
}

function normalizeRedlinesV2(value) {
  return normalizeRedlines(value).map((entry) => {
    const candidate = entry.toLowerCase();
    return REDLINE_CODE_VALUES.includes(candidate) ? candidate : RedlineCode.OTHER;
  });
}

function inferEffectV2(tool, action) {
  const candidate = `${tool} ${action}`.toLowerCase();
  if (/delete|remove|rm\b|unlink/.test(candidate)) return ItemEffect.DELETE;
  if (/read|grep|glob|search|inspect/.test(candidate)) return ItemEffect.READ;
  if (/http|fetch|network|curl|wget/.test(candidate)) return ItemEffect.NETWORK;
  if (/execute|shell|bash|command|run/.test(candidate)) return ItemEffect.EXECUTE;
  return ItemEffect.WRITE;
}

function toResourceRefV2(target, tool = '') {
  if (target && typeof target === 'object' && !Array.isArray(target)) {
    const parsed = ResourceRefSchema.safeParse(target);
    if (parsed.success) return parsed.data;
  }
  const value = firstString(target);
  if (/^https?:\/\//i.test(value)) return { kind: 'url', url: value };
  if (/shell|bash|command|exec/i.test(tool) && /\s/.test(value)) {
    return { kind: 'command', command: value };
  }
  if (value === 'workspace') return { kind: 'workspace', path: value };
  return { kind: 'file', path: value || tool || 'unknown' };
}

function resourceRefToStringV2(resource) {
  if (resource.kind === 'command') return resource.command;
  if (resource.kind === 'url') return resource.url;
  return resource.path;
}

function toEvidenceV2(value) {
  if (typeof value === 'string') return { kind: 'text', text: value };
  const parsed = PresentationEvidenceSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  return { kind: 'text', text: JSON.stringify(stableNormalize(value)) };
}

function toEvidenceListV2(value) {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) return value.map(toEvidenceV2);
  return [toEvidenceV2(value)];
}

function normalizeQuestionV2(raw, index) {
  const question = normalizeQuestion(raw, index);
  return {
    ...question,
    options: question.options.map((option) => ({
      ...option,
      ...(option.preview !== undefined ? { preview: toEvidenceV2(option.preview) } : {}),
    })),
  };
}

function normalizeItemV2(raw, index, defaults) {
  const legacy = normalizeItem(raw, index, defaults);
  return {
    itemId: legacy.itemId,
    callId: legacy.callId,
    toolName: legacy.toolName,
    action: legacy.action,
    resource: toResourceRefV2(legacy.resource, legacy.toolName),
    effect: inferEffectV2(legacy.toolName, legacy.action),
    risk: normalizeRiskV2(legacy.risk),
    redlines: normalizeRedlinesV2(legacy.redlines),
    fingerprint: legacy.fingerprint,
    ...(legacy.diffSummary !== undefined ? { diffSummary: legacy.diffSummary } : {}),
  };
}

function buildBindingV2(request, context = {}) {
  const subject = asObject(request.subject);
  const correlation = asObject(request.correlationId);
  const firstItem = Array.isArray(request.items) ? asObject(request.items[0]) : {};
  return {
    tool: firstString(subject.tool, firstItem.toolName, 'tool'),
    target: toResourceRefV2(firstString(subject.target, firstItem.resource), firstString(subject.tool, firstItem.toolName)),
    argsDigest: isDigest(subject.argsDigest) ? subject.argsDigest : fingerprintActionV2({
      tool: firstString(subject.tool, firstItem.toolName, 'tool'),
      args: request,
      cwd: firstString(request.cwd, context.cwd),
      workspaceRoot: firstString(request.workspaceRoot, context.workspaceRoot),
      target: firstString(subject.target, firstItem.resource),
      policyVersion: firstString(subject.policyVersion, 'legacy-v1'),
    }),
    ...(firstString(request.cwd, context.cwd) ? { cwd: firstString(request.cwd, context.cwd) } : {}),
    ...(firstString(request.workspaceRoot, context.workspaceRoot)
      ? { workspaceRoot: firstString(request.workspaceRoot, context.workspaceRoot) }
      : {}),
    policyVersion: firstString(subject.policyVersion, 'legacy-v1'),
    risk: normalizeRiskV2(subject.risk),
    irreversible: subject.irreversible === true,
    redlines: normalizeRedlinesV2(subject.redlines || firstItem.redlines),
    ...(firstString(correlation.taskId, context.taskId) ? { taskId: firstString(correlation.taskId, context.taskId) } : {}),
    ...(firstString(correlation.runId, context.runId) ? { runId: firstString(correlation.runId, context.runId) } : {}),
    ...(firstString(correlation.callId, context.callId) ? { callId: firstString(correlation.callId, context.callId) } : {}),
  };
}

function upgradeRequestToV2(input, context = {}) {
  if (input && input.version === COLLABORATION_V2_VERSION) {
    return CollaborationRequestV2Schema.parse(redactSecrets(input));
  }
  const request = normalizeLegacyRequest(input, context);
  const envelope = asObject(input);
  const rawInput = asObject(asObject(envelope.request).input || envelope.input || envelope);
  const correlation = {
    sessionId: firstString(
      request.correlationId.sessionId,
      context.sessionId,
      request.sessionId,
      request.correlationId.turnId,
      'legacy-session',
    ),
    turnId: request.correlationId.turnId,
    runId: request.correlationId.runId,
    ...(request.correlationId.taskId ? { taskId: request.correlationId.taskId } : {}),
    ...(request.correlationId.callId ? { callId: request.correlationId.callId } : {}),
  };
  const binding = buildBindingV2(request, context);
  const typedConfirmation = request.typedConfirmation !== undefined
    ? typeof request.typedConfirmation === 'string'
      ? { required: true, phrase: request.typedConfirmation }
      : request.typedConfirmation
    : request.requireTyped
      ? { required: true, phrase: 'YES' }
      : undefined;
  const candidate = {
    version: COLLABORATION_V2_VERSION,
    subtype: 'can_use_tool',
    kind: request.kind,
    requestId: request.requestId,
    correlationId: correlation,
    presentation: {
      title: request.presentation.title,
      summary: request.presentation.summary,
      ...(request.presentation.preview !== undefined ? { preview: toEvidenceListV2(request.presentation.preview) } : {}),
      ...(request.presentation.details !== undefined ? { details: toEvidenceListV2(request.presentation.details) } : {}),
      ...(request.presentation.diffPreview !== undefined
        ? { diffPreview: toEvidenceListV2(request.presentation.diffPreview) }
        : {}),
    },
    actions: request.actions,
    items: request.items.map((item, index) => normalizeItemV2(item, index, {
      tool: request.subject.tool,
      target: request.subject.target,
      args: {},
      cwd: context.cwd,
      workspaceRoot: context.workspaceRoot,
      callId: request.correlationId.callId,
      risk: request.subject.risk,
    })),
    questions: request.questions.map(normalizeQuestionV2),
    ...(request.kind === 'approval' || request.kind === 'batch' || request.kind === 'plan_approval' ? { binding } : {}),
    ...(typedConfirmation !== undefined ? { typedConfirmation } : {}),
    ...(request.expiresAt !== undefined ? { expiresAt: request.expiresAt } : {}),
    ...(request.stage !== undefined ? { stage: request.stage } : {}),
  };
  if (request.kind === 'plan_approval') {
    candidate.planId = firstString(request.planId, rawInput.planId, request.requestId);
    candidate.revision = Number.isInteger(rawInput.revision) ? rawInput.revision : 0;
    candidate.steps = Array.isArray(rawInput.steps) && rawInput.steps.length > 0
      ? rawInput.steps.map((step, index) => {
        const source = asObject(step);
        return {
          stepId: firstString(source.stepId, source.id, `step-${index + 1}`),
          title: firstString(source.title, source.label, `Step ${index + 1}`),
          ...(typeof source.description === 'string' ? { description: source.description } : {}),
          effect: ITEM_EFFECT_VALUES.includes(source.effect)
            ? source.effect
            : inferEffectV2(source.toolName, source.action),
          risk: normalizeRiskV2(source.risk),
          ...(source.resource !== undefined
            ? { resource: toResourceRefV2(source.resource, source.toolName) }
            : {}),
        };
      })
      : [{
        stepId: 'step-1',
        title: request.presentation.title,
        effect: ItemEffect.WRITE,
        risk: normalizeRiskV2(request.subject.risk),
      }];
    candidate.riskSummary = firstString(request.riskSummary, rawInput.riskSummary, request.presentation.summary);
    candidate.validationSummary = firstString(request.validationSummary, rawInput.validationSummary, 'Not provided by legacy request');
  }
  candidate.requestDigest = isDigest(request.requestDigest) ? request.requestDigest : computeRequestDigest(candidate);
  return CollaborationRequestV2Schema.parse(redactSecrets(candidate));
}

function downgradeQuestionV1(question) {
  return {
    questionId: question.questionId,
    header: question.header,
    ...(question.description !== undefined ? { description: question.description } : {}),
    question: question.question,
    options: question.options.map((option) => ({
      id: option.id,
      label: option.label,
      ...(option.description !== undefined ? { description: option.description } : {}),
      ...(option.preview !== undefined ? { preview: option.preview } : {}),
    })),
    multiSelect: question.multiSelect,
    ...(question.recommendedOptionId !== undefined ? { recommendedOptionId: question.recommendedOptionId } : {}),
    allowCustom: question.allowCustom,
  };
}

function downgradeRequestToV1(input) {
  if (!input || input.version !== COLLABORATION_V2_VERSION) {
    return CollaborationRequestSchema.parse(input);
  }
  const request = CollaborationRequestV2Schema.parse(input);
  const binding = request.binding || buildBindingV2({
    subject: {
      tool: 'AskUserQuestion',
      target: 'user-choice',
      risk: RiskLevel.SAFE,
      irreversible: false,
      policyVersion: 'legacy-v1',
    },
    items: [],
    correlationId: request.correlationId,
  });
  const candidate = {
    version: COLLABORATION_VERSION,
    subtype: 'can_use_tool',
    kind: request.kind,
    requestId: request.requestId,
    correlationId: {
      turnId: request.correlationId.turnId,
      runId: request.correlationId.runId,
      ...(request.correlationId.taskId ? { taskId: request.correlationId.taskId } : {}),
      ...(request.correlationId.callId ? { callId: request.correlationId.callId } : {}),
    },
    subject: {
      tool: binding.tool,
      target: resourceRefToStringV2(binding.target),
      argsDigest: binding.argsDigest,
      risk: binding.risk,
      irreversible: binding.irreversible,
      policyVersion: binding.policyVersion,
    },
    presentation: {
      title: request.presentation.title,
      summary: request.presentation.summary,
      ...(request.presentation.details !== undefined ? { details: request.presentation.details } : {}),
      ...(request.presentation.diffPreview !== undefined ? { diffPreview: request.presentation.diffPreview } : {}),
    },
    actions: request.actions,
    items: request.items.map((item) => ({
      itemId: item.itemId,
      callId: item.callId,
      toolName: item.toolName,
      action: item.action,
      resource: resourceRefToStringV2(item.resource),
      risk: item.risk,
      redlines: item.redlines,
      fingerprint: item.fingerprint,
      ...(item.diffSummary !== undefined ? { diffSummary: item.diffSummary } : {}),
    })),
    questions: request.questions.map(downgradeQuestionV1),
    ...(request.typedConfirmation !== undefined ? { requireTyped: request.typedConfirmation.required } : {}),
    ...(request.expiresAt !== undefined ? { expiresAt: request.expiresAt } : {}),
    ...(request.stage !== undefined ? { stage: request.stage } : {}),
  };
  if (request.kind === 'plan_approval') {
    candidate.planId = request.planId;
    candidate.revision = request.revision;
    candidate.steps = request.steps;
    candidate.riskSummary = request.riskSummary;
    candidate.validationSummary = request.validationSummary;
  }
  const canonical = CollaborationRequestSchema.parse(candidate);
  return request.kind === 'plan_approval'
    ? {
      ...canonical,
      planId: request.planId,
      revision: request.revision,
      steps: request.steps,
      riskSummary: request.riskSummary,
      validationSummary: request.validationSummary,
    }
    : canonical;
}

function mapLegacyAnswersV2(answers, request) {
  const output = {};
  for (const [key, rawValue] of Object.entries(asObject(answers))) {
    let question = request.questions.find((entry) => entry.questionId === key);
    if (!question) question = request.questions.find((entry) => entry.question === key || entry.header === key);
    const questionId = question ? question.questionId : key;
    let value = rawValue;
    if (question && typeof rawValue === 'string') {
      const values = question.multiSelect ? rawValue.split(',').map((entry) => entry.trim()).filter(Boolean) : [rawValue.trim()];
      const mapped = values.map((entry) => {
        const option = question.options.find((candidate) => candidate.id === entry || candidate.label === entry);
        return option ? option.id : entry;
      });
      value = question.multiSelect ? mapped : mapped[0];
    }
    output[questionId] = value;
  }
  return output;
}

function normalizeItemDecisionsV2(value) {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) {
    return value.map((entry) => {
      const source = asObject(entry);
      return {
        ...source,
        ...(source.decision === 'deny' && !firstString(source.reasonCode)
          ? { reasonCode: ReasonCode.USER_DENIED }
          : {}),
      };
    });
  }
  return Object.entries(asObject(value)).map(([itemId, decision]) => {
    const source = asObject(decision);
    return {
      itemId,
      ...source,
      ...(source.decision === 'deny' && !firstString(source.reasonCode)
        ? { reasonCode: ReasonCode.USER_DENIED }
        : {}),
    };
  });
}

function upgradeResponseToV2(input, requestIdOrRequest, maybeRequest) {
  let request = maybeRequest;
  let requestId = typeof requestIdOrRequest === 'string' ? requestIdOrRequest : '';
  if (requestIdOrRequest && typeof requestIdOrRequest === 'object') request = requestIdOrRequest;
  if (input && input.version === COLLABORATION_V2_VERSION) {
    return CollaborationResponseV2Schema.parse(input);
  }
  if (!request) {
    throw new TypeError('upgradeResponseToV2 requires the corresponding v2 request');
  }
  const canonicalRequest = upgradeRequestToV2(request);
  const legacy = normalizeLegacyResponse(input, requestId || canonicalRequest.requestId);
  const source = asObject(unwrapLegacyResponse(input).node);
  const actionId = firstString(source.actionId, source.action_id) ||
    canonicalRequest.actions.find((action) => action.decision === legacy.decision && action.scope === legacy.scope)?.id ||
    canonicalRequest.actions.find((action) => action.decision === legacy.decision)?.id ||
    undefined;
  const answers = legacy.answers !== undefined
    ? mapLegacyAnswersV2(legacy.answers, canonicalRequest)
    : undefined;
  const itemDecisions = normalizeItemDecisionsV2(legacy.itemDecisions);
  const reasonCode = firstString(source.reasonCode, source.reason_code) ||
    (legacy.decision === 'deny' ? ReasonCode.USER_DENIED : undefined);
  const candidate = {
    version: COLLABORATION_V2_VERSION,
    requestId: legacy.requestId,
    correlationId: canonicalRequest.correlationId,
    decision: legacy.decision,
    ...(reasonCode ? { reasonCode } : {}),
    ...(actionId ? { actionId } : {}),
  };
  if (legacy.decision === 'allow') {
    candidate.scope = legacy.scope;
    candidate.argsDigest = firstString(legacy.argsDigest, canonicalRequest.binding?.argsDigest);
    candidate.requestDigest = canonicalRequest.requestDigest;
    if (!candidate.argsDigest) {
      throw new TypeError('cannot upgrade an allow response without an argsDigest');
    }
  } else if (legacy.decision === 'deny') {
    if (legacy.scope) candidate.scope = legacy.scope;
  } else if (legacy.decision === 'answer') {
    if (!answers || Object.keys(answers).length === 0) {
      throw new TypeError('cannot upgrade an answer response without answers');
    }
    candidate.answers = answers;
  } else if (legacy.decision === 'discuss') {
    candidate.text = firstString(source.text, source.discussion, 'Discussion requested');
  }
  if (legacy.typed !== undefined) candidate.typed = legacy.typed;
  if (itemDecisions !== undefined) candidate.itemDecisions = itemDecisions;
  const response = CollaborationResponseV2Schema.parse(candidate);
  validateResponseAgainstRequest(canonicalRequest, response);
  return response;
}

function downgradeResponseToV1(input) {
  if (!input || input.version !== COLLABORATION_V2_VERSION) {
    return CollaborationResponseSchema.parse(input);
  }
  const response = CollaborationResponseV2Schema.parse(input);
  return CollaborationResponseSchema.parse({
    version: COLLABORATION_VERSION,
    requestId: response.requestId,
    decision: response.decision,
    scope: response.scope || 'once',
    ...(response.actionId !== undefined ? { actionId: response.actionId } : {}),
    ...(response.typed !== undefined ? { typed: response.typed } : {}),
    ...(response.answers !== undefined ? { answers: response.answers } : {}),
    ...(response.itemDecisions !== undefined ? { itemDecisions: response.itemDecisions } : {}),
    ...(response.argsDigest !== undefined ? { argsDigest: response.argsDigest } : {}),
  });
}

function validateResponseAgainstRequest(requestInput, responseInput) {
  const request = upgradeRequestToV2(requestInput);
  const response = upgradeResponseToV2(responseInput, request);
  if (response.requestId !== request.requestId) {
    throw new TypeError('response requestId does not match the request');
  }
  if (computeRequestDigest(request) !== request.requestDigest) {
    throw new TypeError('requestDigest does not match the request content');
  }
  if (JSON.stringify(response.correlationId) !== JSON.stringify(request.correlationId)) {
    throw new TypeError('response correlationId does not match the request');
  }
  if (response.actionId !== undefined) {
    const action = request.actions.find((entry) => entry.id === response.actionId);
    if (!action) throw new TypeError(`unknown actionId: ${response.actionId}`);
    if (action.decision !== response.decision) {
      throw new TypeError(`action ${response.actionId} does not support decision ${response.decision}`);
    }
    if (response.decision === 'allow' && action.scope !== response.scope) {
      throw new TypeError('response scope does not match the selected action');
    }
  }
  if (response.decision === 'allow') {
    if (!request.binding) throw new TypeError('allow response requires an action binding');
    if (response.argsDigest !== request.binding.argsDigest) {
      throw new TypeError('response argsDigest does not match the action binding');
    }
    if (response.requestDigest !== request.requestDigest) {
      throw new TypeError('response requestDigest does not match the request');
    }
    const redlined = request.binding.redlines.length > 0 || request.items.some((item) => item.redlines.length > 0);
    if (redlined && response.scope !== 'once') {
      throw new TypeError('redlined actions may only be approved once');
    }
    const selectedAction = request.actions.find((action) => action.id === response.actionId);
    if (selectedAction?.requiresTyped || request.typedConfirmation?.required) {
      const phrase = request.typedConfirmation?.phrase;
      if (!response.typed || (phrase && response.typed !== phrase)) {
        throw new TypeError('typed confirmation does not match the request');
      }
    }
  }
  if (response.decision === 'answer') {
    const questionIds = request.questions.map((question) => question.questionId);
    const answerIds = Object.keys(response.answers);
    if (answerIds.length !== questionIds.length || answerIds.some((id) => !questionIds.includes(id))) {
      throw new TypeError('answers must cover every question exactly once');
    }
    for (const question of request.questions) {
      const answer = response.answers[question.questionId];
      const values = Array.isArray(answer) ? answer : [answer];
      if (question.multiSelect !== Array.isArray(answer)) {
        throw new TypeError(`answer shape does not match multiSelect for ${question.questionId}`);
      }
      if (new Set(values).size !== values.length) {
        throw new TypeError(`duplicate option answer for ${question.questionId}`);
      }
      for (const value of values) {
        const option = question.options.find((entry) => entry.id === value);
        if (!option && !question.allowCustom) {
          throw new TypeError(`unknown optionId or disallowed custom answer for ${question.questionId}: ${value}`);
        }
      }
    }
  }
  if (request.kind === 'batch' && response.decision === 'allow' && response.itemDecisions === undefined) {
    throw new TypeError('batch allow responses require itemDecisions');
  }
  if (request.kind === 'batch' && response.itemDecisions !== undefined) {
    const expectedIds = request.items.map((item) => item.itemId);
    const actualIds = response.itemDecisions.map((entry) => entry.itemId);
    if (actualIds.length !== expectedIds.length ||
        new Set(actualIds).size !== actualIds.length ||
        actualIds.some((id) => !expectedIds.includes(id))) {
      throw new TypeError('batch itemDecisions must cover every item exactly once');
    }
    for (const item of request.items) {
      const decision = response.itemDecisions.find((entry) => entry.itemId === item.itemId);
      if (decision.scope !== 'once') throw new TypeError('batch item scope must be once');
      if (item.redlines.length > 0 && decision.decision === 'allow' && response.scope !== 'once') {
        throw new TypeError('redlined batch items may only be approved once');
      }
    }
  }
  return response;
}

function encodeLegacyRequestV2(request) {
  const canonical = CollaborationRequestV2Schema.parse(request);
  const legacy = encodeLegacyRequest(downgradeRequestToV1(canonical));
  if (canonical.kind === 'plan_approval') {
    legacy.request.input.planId = canonical.planId;
    legacy.request.input.revision = canonical.revision;
    legacy.request.input.steps = canonical.steps;
    legacy.request.input.riskSummary = canonical.riskSummary;
    legacy.request.input.validationSummary = canonical.validationSummary;
  }
  return legacy;
}

function encodeLegacyResponseV2(response) {
  const canonical = CollaborationResponseV2Schema.parse(response);
  return {
    ...encodeLegacyResponse(downgradeResponseToV1(canonical)),
    correlationId: canonical.correlationId,
    ...(canonical.reasonCode !== undefined ? { reasonCode: canonical.reasonCode } : {}),
    ...(canonical.requestDigest !== undefined ? { requestDigest: canonical.requestDigest } : {}),
    ...(canonical.text !== undefined ? { text: canonical.text } : {}),
  };
}

module.exports = {
  COLLABORATION_V2_VERSION,
  FINGERPRINT_VERSION,
  RiskLevel,
  RedlineCode,
  ItemEffect,
  CollaborationStage,
  InteractionStatus,
  GrantStatus,
  ReasonCode,
  RISK_LEVEL_VALUES,
  REDLINE_CODE_VALUES,
  ITEM_EFFECT_VALUES,
  COLLABORATION_STAGE_VALUES,
  INTERACTION_STATUS_VALUES,
  GRANT_STATUS_VALUES,
  REASON_CODE_VALUES,
  CollaborationScopeV2Schema,
  ResourceRefSchema,
  PresentationEvidenceSchema,
  ExtensionPayloadSchema,
  TypedConfirmationSchema,
  ActionBindingSchema,
  CollaborationActionV2Schema,
  CollaborationItemV2Schema,
  CollaborationQuestionOptionV2Schema,
  CollaborationQuestionV2Schema,
  CollaborationPlanStepV2Schema,
  CollaborationPresentationV2Schema,
  CollaborationRequestV2Schema,
  CollaborationResponseV2Schema,
  InternalCollaborationRequestV2Schema,
  BatchItemDecisionSchema,
  fingerprintActionV2,
  computeRequestDigest,
  upgradeRequestToV2,
  upgradeResponseToV2,
  downgradeRequestToV1,
  downgradeResponseToV1,
  normalizeLegacyRequestV2: upgradeRequestToV2,
  normalizeLegacyResponseV2: upgradeResponseToV2,
  encodeLegacyRequestV2,
  encodeLegacyResponseV2,
  toV2Request: upgradeRequestToV2,
  toV2Response: upgradeResponseToV2,
  toV1Request: downgradeRequestToV1,
  toV1Response: downgradeResponseToV1,
  validateResponseAgainstRequest,
  COLLABORATION_VERSION,
  COLLABORATION_KINDS,
  COLLABORATION_DECISIONS,
  COLLABORATION_SCOPES,
  COLLABORATION_EVENT_TYPES,
  CollaborationScopeSchema,
  CollaborationActionSchema,
  CollaborationItemSchema,
  CollaborationQuestionOptionSchema,
  CollaborationQuestionSchema,
  CollaborationRequestSchema,
  CollaborationResponseSchema,
  CollaborationEventSchema,
  normalizeLegacyRequest,
  normalizeLegacyResponse,
  encodeLegacyRequest,
  encodeLegacyResponse,
  redactSecrets,
  fingerprintAction,
  parseLegacyRequest: normalizeLegacyRequest,
  parseLegacyResponse: normalizeLegacyResponse,
  decodeLegacyRequest: normalizeLegacyRequest,
  decodeLegacyResponse: normalizeLegacyResponse,
  toLegacyRequest: encodeLegacyRequest,
  toLegacyResponse: encodeLegacyResponse,
};
