'use strict';

const { z } = require('zod');

const DigestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const StageSchema = z.enum(['observe', 'assist', 'enforce']);
const ScopeSchema = z.enum(['once', 'task', 'always']);
const DecisionSchema = z.enum(['allow', 'deny', 'answer', 'discuss']);

const ActorSchema = z.object({
  kind: z.enum(['human', 'agent', 'system', 'operator']),
  id: z.string().min(1),
  host: z.string().min(1).optional(),
});

const CorrelationSchema = z.object({
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  runId: z.string().min(1),
  taskId: z.string().min(1).optional(),
  callId: z.string().min(1).optional(),
  requestId: z.string().min(1).optional(),
});

const RefSchema = z.object({ type: z.string().min(1), id: z.string().min(1) });

const RequestedPayloadSchema = z.object({
  requestId: z.string().min(1),
  requestDigest: DigestSchema,
  kind: z.enum(['approval', 'batch', 'clarification', 'plan_approval']),
  stage: StageSchema,
  summary: z.string(),
  subject: z.record(z.unknown()).optional(),
  items: z.array(z.record(z.unknown())),
});

const DecisionPayloadSchema = z.object({
  requestId: z.string().min(1),
  decision: DecisionSchema,
  scope: ScopeSchema,
  actionId: z.string().min(1).optional(),
  reasonCode: z.string().min(1).optional(),
});

const ResolvedPayloadSchema = DecisionPayloadSchema.extend({
  argsDigest: DigestSchema.optional(),
});

const RejectedPayloadSchema = z.object({
  requestId: z.string().min(1),
  decision: z.literal('deny'),
  scope: z.literal('once'),
  reasonCode: z.string().min(1),
});

const GrantPayloadSchema = z.object({
  grantId: z.string().min(1),
  requestId: z.string().min(1),
  scope: ScopeSchema,
  status: z.enum(['active', 'consumed', 'revoked', 'expired']),
  owner: z.record(z.unknown()),
  binding: z.record(z.unknown()),
});

const ExecutionPayloadSchema = z.object({
  executionId: z.string().min(1),
  callId: z.string().min(1),
  requestId: z.string().min(1).optional(),
  grantId: z.string().min(1).optional(),
  tool: z.string().min(1),
  target: z.string(),
  status: z.enum(['running', 'ok', 'error', 'cancelled', 'unknown']),
});

const PlanPayloadSchema = z.object({
  planId: z.string().min(1),
  revision: z.number().int().nonnegative(),
  status: z.string().min(1),
  summary: z.string(),
});

const GenesisPayloadSchema = z.object({
  source: z.string().min(1),
  sourceDigest: DigestSchema,
  importId: z.string().min(1).optional(),
  summary: z.string().min(1),
  grant: z.record(z.unknown()).optional(),
});

const UnknownPayloadSchema = z.object({
  source: z.string().min(1),
  summary: z.string().min(1),
});

const BaseEventSchema = z.object({
  schemaVersion: z.literal(1),
  eventId: z.string().min(1),
  seq: z.number().int().positive(),
  occurredAt: z.number().int().nonnegative().nullable(),
  recordedAt: z.number().int().nonnegative(),
  actor: ActorSchema,
  correlation: CorrelationSchema,
  causationId: z.string().min(1).nullable(),
  refs: z.array(RefSchema),
  provenance: z.enum(['runtime', 'legacy-genesis', 'recovered']),
  prevHash: DigestSchema.nullable(),
  hash: DigestSchema,
});

const event = (type, payload) => BaseEventSchema.extend({ type: z.literal(type), payload });

const LedgerEventV1Schema = z.discriminatedUnion('type', [
  event('interaction.requested', RequestedPayloadSchema),
  event('interaction.decision_recorded', DecisionPayloadSchema),
  event('interaction.resolved', ResolvedPayloadSchema),
  event('interaction.rejected', RejectedPayloadSchema),
  event('interaction.expired', RejectedPayloadSchema),
  event('grant.issued', GrantPayloadSchema),
  event('grant.consumed', GrantPayloadSchema),
  event('grant.revoked', GrantPayloadSchema),
  event('grant.expired', GrantPayloadSchema),
  event('execution.started', ExecutionPayloadSchema),
  event('execution.finished', ExecutionPayloadSchema),
  event('plan.updated', PlanPayloadSchema),
  event('ledger.genesis', GenesisPayloadSchema),
  event('history.unknown', UnknownPayloadSchema),
]);

const LEDGER_EVENT_TYPES = Object.freeze([
  'interaction.requested',
  'interaction.decision_recorded',
  'interaction.resolved',
  'interaction.rejected',
  'interaction.expired',
  'grant.issued',
  'grant.consumed',
  'grant.revoked',
  'grant.expired',
  'execution.started',
  'execution.finished',
  'plan.updated',
  'ledger.genesis',
  'history.unknown',
]);

module.exports = {
  LEDGER_EVENT_TYPES,
  LedgerEventV1Schema,
  ActorSchema,
  CorrelationSchema,
  RefSchema,
  RequestedPayloadSchema,
  DecisionPayloadSchema,
  ResolvedPayloadSchema,
  RejectedPayloadSchema,
  GrantPayloadSchema,
  ExecutionPayloadSchema,
  PlanPayloadSchema,
  GenesisPayloadSchema,
  UnknownPayloadSchema,
};
