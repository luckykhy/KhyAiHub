import type { ZodType } from 'zod';

export type CollaborationKind = 'approval' | 'clarification' | 'plan_approval' | 'batch';
export type CollaborationDecision = 'allow' | 'deny' | 'answer' | 'discuss';
export type CollaborationScopeValue = 'once' | 'task' | 'always';
export type CollaborationTimestamp = string | number;

export interface CollaborationScope {
  turnId: string;
  runId: string;
  taskId?: string;
  callId?: string;
}

export interface CollaborationAction {
  id: string;
  label: string;
  description?: string;
  decision: CollaborationDecision;
  scope: CollaborationScopeValue;
  recommended?: boolean;
  dangerous?: boolean;
  requiresTyped?: boolean;
}

export interface CollaborationItem {
  itemId: string;
  callId: string;
  toolName: string;
  action: string;
  resource: string;
  risk: string;
  redlines: string[];
  fingerprint: string;
  diffSummary?: string;
}

export interface CollaborationQuestionOption {
  id: string;
  label: string;
  description?: string;
  preview?: unknown;
}

export interface CollaborationQuestion {
  questionId: string;
  header: string;
  description?: string;
  question: string;
  options: CollaborationQuestionOption[];
  multiSelect: boolean;
  recommendedOptionId?: string;
  allowCustom: boolean;
}

export interface CollaborationRequest {
  version: 1;
  subtype: 'can_use_tool';
  kind: CollaborationKind;
  requestId: string;
  correlationId: CollaborationScope;
  subject: {
    tool: string;
    target: string;
    argsDigest: string;
    risk: string;
    irreversible: boolean;
    policyVersion: string;
  };
  presentation: {
    title: string;
    summary: string;
    details?: unknown;
    diffPreview?: unknown;
  };
  actions: CollaborationAction[];
  items: CollaborationItem[];
  questions: CollaborationQuestion[];
  requireTyped?: boolean;
  expiresAt?: CollaborationTimestamp;
  stage?: 'observe' | 'assist' | 'enforce';
}

export interface CollaborationResponse {
  version: 1;
  requestId: string;
  decision: CollaborationDecision;
  scope: CollaborationScopeValue;
  actionId?: string;
  typed?: string;
  answers?: Record<string, unknown>;
  itemDecisions?: Record<string, unknown> | unknown[];
  argsDigest?: string;
}

export type RiskLevelValue = 'safe' | 'low' | 'medium' | 'high' | 'critical';
export type RedlineCodeValue =
  | 'destructive'
  | 'privilege-escalation'
  | 'credential-access'
  | 'network-egress'
  | 'irreversible'
  | 'policy-override'
  | 'other';
export type ItemEffectValue = 'read' | 'write' | 'execute' | 'network' | 'delete';
export type CollaborationStageValue = 'observe' | 'assist' | 'enforce';
export type InteractionStatusValue = 'pending' | 'resolved' | 'expired' | 'cancelled';
export type GrantStatusValue = 'active' | 'revoked' | 'expired' | 'consumed';
export type ReasonCodeValue =
  | 'user-denied'
  | 'policy-denied'
  | 'redline-denied'
  | 'expired'
  | 'invalid-response'
  | 'cancelled'
  | 'needs-discussion'
  | 'missing-information';

export declare const RiskLevel: Readonly<{
  SAFE: 'safe';
  LOW: 'low';
  MEDIUM: 'medium';
  HIGH: 'high';
  CRITICAL: 'critical';
}>;
export declare const RedlineCode: Readonly<{
  DESTRUCTIVE: 'destructive';
  PRIVILEGE_ESCALATION: 'privilege-escalation';
  CREDENTIAL_ACCESS: 'credential-access';
  NETWORK_EGRESS: 'network-egress';
  IRREVERSIBLE: 'irreversible';
  POLICY_OVERRIDE: 'policy-override';
  OTHER: 'other';
}>;
export declare const ItemEffect: Readonly<{
  READ: 'read';
  WRITE: 'write';
  EXECUTE: 'execute';
  NETWORK: 'network';
  DELETE: 'delete';
}>;
export declare const CollaborationStage: Readonly<{
  OBSERVE: 'observe';
  ASSIST: 'assist';
  ENFORCE: 'enforce';
}>;
export declare const InteractionStatus: Readonly<{
  PENDING: 'pending';
  RESOLVED: 'resolved';
  EXPIRED: 'expired';
  CANCELLED: 'cancelled';
}>;
export declare const GrantStatus: Readonly<{
  ACTIVE: 'active';
  REVOKED: 'revoked';
  EXPIRED: 'expired';
  CONSUMED: 'consumed';
}>;
export declare const ReasonCode: Readonly<{
  USER_DENIED: 'user-denied';
  POLICY_DENIED: 'policy-denied';
  REDLINE_DENIED: 'redline-denied';
  EXPIRED: 'expired';
  INVALID_RESPONSE: 'invalid-response';
  CANCELLED: 'cancelled';
  NEEDS_DISCUSSION: 'needs-discussion';
  MISSING_INFORMATION: 'missing-information';
}>;

export type ResourceRef =
  | { kind: 'file'; path: string }
  | { kind: 'command'; command: string }
  | { kind: 'url'; url: string }
  | { kind: 'workspace'; path: string };

export type PresentationEvidence =
  | { kind: 'text'; text: string }
  | { kind: 'diff-summary'; summary: string; additions?: number; deletions?: number }
  | { kind: 'file-list'; files: string[] }
  | { kind: 'test-result'; suite: string; passed: number; failed: number; total: number }
  | { kind: 'artifact-ref'; ref: string; mediaType?: string; digest?: string };

export interface ExtensionPayload {
  version: number;
  namespace: string;
  data: unknown;
}

export interface TypedConfirmation {
  required: boolean;
  phrase: string;
  prompt?: string;
}

export interface CollaborationScopeV2 {
  sessionId: string;
  turnId: string;
  runId: string;
  taskId?: string;
  callId?: string;
}

export interface ActionBinding {
  tool: string;
  target: ResourceRef;
  argsDigest: string;
  cwd?: string;
  workspaceRoot?: string;
  policyVersion: string;
  risk: RiskLevelValue;
  irreversible: boolean;
  redlines: RedlineCodeValue[];
  taskId?: string;
  runId?: string;
  callId?: string;
}

export interface CollaborationItemV2 {
  itemId: string;
  callId: string;
  toolName: string;
  action: string;
  resource: ResourceRef;
  effect: ItemEffectValue;
  risk: RiskLevelValue;
  redlines: RedlineCodeValue[];
  fingerprint: string;
  diffSummary?: string;
}

export interface CollaborationQuestionOptionV2 {
  id: string;
  label: string;
  description?: string;
  preview?: PresentationEvidence;
}

export interface CollaborationQuestionV2 {
  questionId: string;
  header: string;
  description?: string;
  question: string;
  options: CollaborationQuestionOptionV2[];
  multiSelect: boolean;
  recommendedOptionId?: string;
  allowCustom: boolean;
}

export interface CollaborationPlanStepV2 {
  stepId: string;
  title: string;
  description?: string;
  effect: ItemEffectValue;
  risk: RiskLevelValue;
  resource?: ResourceRef;
}

export interface CollaborationRequestV2Base {
  version: 2;
  subtype: 'can_use_tool';
  requestId: string;
  requestDigest: string;
  fingerprintVersion?: 2;
  correlationId: CollaborationScopeV2;
  presentation: {
    title: string;
    summary: string;
    preview?: PresentationEvidence[];
    details?: PresentationEvidence[];
    diffPreview?: PresentationEvidence[];
    extensions?: ExtensionPayload[];
  };
  actions: CollaborationAction[];
  typedConfirmation?: TypedConfirmation;
  expiresAt?: CollaborationTimestamp;
  stage?: CollaborationStageValue;
  extensions?: ExtensionPayload[];
}

export interface CollaborationApprovalRequestV2 extends CollaborationRequestV2Base {
  kind: 'approval';
  binding: ActionBinding;
  items: [CollaborationItemV2, ...CollaborationItemV2[]];
  questions: [];
}

export interface CollaborationBatchRequestV2 extends CollaborationRequestV2Base {
  kind: 'batch';
  binding: ActionBinding;
  items: [CollaborationItemV2, CollaborationItemV2, ...CollaborationItemV2[]];
  questions: [];
}

export interface CollaborationClarificationRequestV2 extends CollaborationRequestV2Base {
  kind: 'clarification';
  items: [];
  questions: [CollaborationQuestionV2, ...CollaborationQuestionV2[]];
}

export interface CollaborationPlanApprovalRequestV2 extends CollaborationRequestV2Base {
  kind: 'plan_approval';
  binding: ActionBinding;
  items: [];
  questions: [];
  planId: string;
  revision: number;
  steps: [CollaborationPlanStepV2, ...CollaborationPlanStepV2[]];
  riskSummary: string;
  validationSummary: string;
}

export type CollaborationRequestV2 =
  | CollaborationApprovalRequestV2
  | CollaborationBatchRequestV2
  | CollaborationClarificationRequestV2
  | CollaborationPlanApprovalRequestV2;

export interface ServerContext {
  receivedAt: CollaborationTimestamp;
  issuer: string;
  policySnapshotDigest?: string;
}

export type InternalCollaborationRequestV2 = CollaborationRequestV2 & { server?: ServerContext };

export type BatchItemDecision =
  | { itemId: string; decision: 'allow'; scope: 'once'; reasonCode?: ReasonCodeValue }
  | { itemId: string; decision: 'deny'; scope: 'once'; reasonCode: ReasonCodeValue };

export interface CollaborationResponseV2Base {
  version: 2;
  requestId: string;
  correlationId: CollaborationScopeV2;
  reasonCode?: ReasonCodeValue;
  extensions?: ExtensionPayload[];
}

export interface CollaborationAllowResponseV2 extends CollaborationResponseV2Base {
  decision: 'allow';
  actionId: string;
  scope: CollaborationScopeValue;
  argsDigest: string;
  requestDigest: string;
  typed?: string;
  itemDecisions?: BatchItemDecision[];
}

export interface CollaborationDenyResponseV2 extends CollaborationResponseV2Base {
  decision: 'deny';
  reasonCode: ReasonCodeValue;
  actionId?: string;
  scope?: CollaborationScopeValue;
  text?: string;
}

export interface CollaborationAnswerResponseV2 extends CollaborationResponseV2Base {
  decision: 'answer';
  actionId?: string;
  answers: Record<string, string | string[]>;
}

export interface CollaborationDiscussResponseV2 extends CollaborationResponseV2Base {
  decision: 'discuss';
  actionId?: string;
  text: string;
}

export type CollaborationResponseV2 =
  | CollaborationAllowResponseV2
  | CollaborationDenyResponseV2
  | CollaborationAnswerResponseV2
  | CollaborationDiscussResponseV2;

export type CollaborationEventType =
  | 'turn.phase'
  | 'tool.started'
  | 'tool.finished'
  | 'interaction.requested'
  | 'interaction.resolved'
  | 'plan.updated'
  | 'task.completed';

export interface CollaborationEvent {
  version: 1;
  type: CollaborationEventType;
  eventId: string;
  seq?: number;
  at: CollaborationTimestamp;
  scope: CollaborationScope;
  payload: unknown;
}

export interface LegacyCollaborationRequest {
  requestId: string;
  request: {
    subtype: 'can_use_tool';
    tool_name: string;
    input: Record<string, unknown>;
  };
}

export interface LegacyCollaborationResponse {
  behavior: CollaborationDecision | 'allow-always' | 'allow-session';
  scope?: CollaborationScopeValue;
  actionId?: string;
  typed?: string;
  updatedInput?: {
    answers?: Record<string, unknown>;
    itemDecisions?: Record<string, unknown> | unknown[];
    argsDigest?: string;
  };
  itemDecisions?: Record<string, unknown> | unknown[];
  argsDigest?: string;
  correlationId?: CollaborationScopeV2;
  reasonCode?: ReasonCodeValue;
  requestDigest?: string;
  text?: string;
}

export interface FingerprintActionInput {
  tool?: string;
  toolName?: string;
  args?: unknown;
  input?: unknown;
  params?: unknown;
  cwd?: string;
  workspaceRoot?: string;
  target?: string | ResourceRef;
  policyVersion?: string;
  fingerprintVersion?: number;
}

export interface LegacyRequestContext extends Partial<CollaborationScope> {
  sessionId?: string;
  cwd?: string;
  workspaceRoot?: string;
}

export declare const COLLABORATION_VERSION: 1;
export declare const COLLABORATION_V2_VERSION: 2;
export declare const FINGERPRINT_VERSION: 2;
export declare const COLLABORATION_KINDS: CollaborationKind[];
export declare const COLLABORATION_DECISIONS: CollaborationDecision[];
export declare const COLLABORATION_SCOPES: CollaborationScopeValue[];
export declare const COLLABORATION_EVENT_TYPES: CollaborationEventType[];
export declare const RISK_LEVEL_VALUES: readonly RiskLevelValue[];
export declare const REDLINE_CODE_VALUES: readonly RedlineCodeValue[];
export declare const ITEM_EFFECT_VALUES: readonly ItemEffectValue[];
export declare const COLLABORATION_STAGE_VALUES: readonly CollaborationStageValue[];
export declare const INTERACTION_STATUS_VALUES: readonly InteractionStatusValue[];
export declare const GRANT_STATUS_VALUES: readonly GrantStatusValue[];
export declare const REASON_CODE_VALUES: readonly ReasonCodeValue[];

export declare const CollaborationScopeSchema: ZodType<CollaborationScope>;
export declare const CollaborationActionSchema: ZodType<CollaborationAction>;
export declare const CollaborationItemSchema: ZodType<CollaborationItem>;
export declare const CollaborationQuestionOptionSchema: ZodType<CollaborationQuestionOption>;
export declare const CollaborationQuestionSchema: ZodType<CollaborationQuestion>;
export declare const CollaborationRequestSchema: ZodType<CollaborationRequest>;
export declare const CollaborationResponseSchema: ZodType<CollaborationResponse>;
export declare const CollaborationEventSchema: ZodType<CollaborationEvent>;

export declare const CollaborationScopeV2Schema: ZodType<CollaborationScopeV2>;
export declare const ResourceRefSchema: ZodType<ResourceRef>;
export declare const PresentationEvidenceSchema: ZodType<PresentationEvidence>;
export declare const ExtensionPayloadSchema: ZodType<ExtensionPayload>;
export declare const TypedConfirmationSchema: ZodType<TypedConfirmation>;
export declare const ActionBindingSchema: ZodType<ActionBinding>;
export declare const CollaborationItemV2Schema: ZodType<CollaborationItemV2>;
export declare const CollaborationQuestionOptionV2Schema: ZodType<CollaborationQuestionOptionV2>;
export declare const CollaborationQuestionV2Schema: ZodType<CollaborationQuestionV2>;
export declare const CollaborationPlanStepV2Schema: ZodType<CollaborationPlanStepV2>;
export declare const CollaborationRequestV2Schema: ZodType<CollaborationRequestV2>;
export declare const CollaborationResponseV2Schema: ZodType<CollaborationResponseV2>;
export declare const InternalCollaborationRequestV2Schema: ZodType<InternalCollaborationRequestV2>;
export declare const BatchItemDecisionSchema: ZodType<BatchItemDecision>;

export declare function normalizeLegacyRequest(input: unknown, context?: LegacyRequestContext): CollaborationRequest;
export declare function normalizeLegacyResponse(input: unknown, requestId?: string): CollaborationResponse;
export declare function encodeLegacyRequest(request: CollaborationRequest | CollaborationRequestV2): LegacyCollaborationRequest;
export declare function encodeLegacyResponse(response: CollaborationResponse | CollaborationResponseV2): LegacyCollaborationResponse;
export declare function upgradeRequestToV2(input: unknown, context?: LegacyRequestContext): CollaborationRequestV2;
export declare function upgradeResponseToV2(
  input: unknown,
  requestIdOrRequest?: string | CollaborationRequestV2,
  request?: CollaborationRequestV2,
): CollaborationResponseV2;
export declare function downgradeRequestToV1(input: CollaborationRequestV2): CollaborationRequest;
export declare function downgradeResponseToV1(input: CollaborationResponseV2): CollaborationResponse;
export declare const normalizeLegacyRequestV2: typeof upgradeRequestToV2;
export declare const normalizeLegacyResponseV2: typeof upgradeResponseToV2;
export declare function encodeLegacyRequestV2(request: CollaborationRequestV2): LegacyCollaborationRequest;
export declare function encodeLegacyResponseV2(response: CollaborationResponseV2): LegacyCollaborationResponse;
export declare function validateResponseAgainstRequest(
  request: CollaborationRequestV2,
  response: CollaborationResponseV2,
): CollaborationResponseV2;
export declare function redactSecrets<T>(value: T): T;
export declare function fingerprintAction(input: FingerprintActionInput | string, args?: unknown, context?: Partial<FingerprintActionInput>): string;
export declare function fingerprintActionV2(input: FingerprintActionInput | string, args?: unknown, context?: Partial<FingerprintActionInput>): string;
export declare function computeRequestDigest(request: CollaborationRequestV2 | Record<string, unknown>): string;

export declare const parseLegacyRequest: typeof normalizeLegacyRequest;
export declare const parseLegacyResponse: typeof normalizeLegacyResponse;
export declare const decodeLegacyRequest: typeof normalizeLegacyRequest;
export declare const decodeLegacyResponse: typeof normalizeLegacyResponse;
export declare const toLegacyRequest: typeof encodeLegacyRequest;
export declare const toLegacyResponse: typeof encodeLegacyResponse;
export declare const toV2Request: typeof upgradeRequestToV2;
export declare const toV2Response: typeof upgradeResponseToV2;
export declare const toV1Request: typeof downgradeRequestToV1;
export declare const toV1Response: typeof downgradeResponseToV1;

export type LedgerEventType =
  | 'interaction.requested'
  | 'interaction.decision_recorded'
  | 'interaction.resolved'
  | 'interaction.rejected'
  | 'interaction.expired'
  | 'grant.issued'
  | 'grant.consumed'
  | 'grant.revoked'
  | 'grant.expired'
  | 'execution.started'
  | 'execution.finished'
  | 'plan.updated'
  | 'ledger.genesis'
  | 'history.unknown';

export interface LedgerActor {
  kind: 'human' | 'agent' | 'system' | 'operator';
  id: string;
  host?: string;
}

export interface LedgerCorrelation {
  sessionId: string;
  turnId: string;
  runId: string;
  taskId?: string;
  callId?: string;
  requestId?: string;
}

export interface LedgerRef {
  type: string;
  id: string;
}

export interface LedgerEventV1Base {
  schemaVersion: 1;
  eventId: string;
  seq: number;
  occurredAt: number | null;
  recordedAt: number;
  actor: LedgerActor;
  correlation: LedgerCorrelation;
  causationId: string | null;
  refs: LedgerRef[];
  provenance: 'runtime' | 'legacy-genesis' | 'recovered';
  prevHash: string | null;
  hash: string;
}

export type LedgerEventV1 = LedgerEventV1Base & (
  | { type: 'interaction.requested'; payload: { requestId: string; requestDigest: string; kind: CollaborationKind; stage: CollaborationStageValue; summary: string; subject?: Record<string, unknown>; items: Record<string, unknown>[] } }
  | { type: 'interaction.decision_recorded' | 'interaction.resolved'; payload: { requestId: string; decision: CollaborationDecision; scope: CollaborationScopeValue; actionId?: string; reasonCode?: string; argsDigest?: string } }
  | { type: 'interaction.rejected' | 'interaction.expired'; payload: { requestId: string; decision: 'deny'; scope: 'once'; reasonCode: string } }
  | { type: 'grant.issued' | 'grant.consumed' | 'grant.revoked' | 'grant.expired'; payload: { grantId: string; requestId: string; scope: CollaborationScopeValue; status: GrantStatusValue; owner: Record<string, unknown>; binding: Record<string, unknown> } }
  | { type: 'execution.started' | 'execution.finished'; payload: { executionId: string; callId: string; requestId?: string; grantId?: string; tool: string; target: string; status: 'running' | 'ok' | 'error' | 'cancelled' | 'unknown' } }
  | { type: 'plan.updated'; payload: { planId: string; revision: number; status: string; summary: string } }
  | { type: 'ledger.genesis'; payload: { source: string; sourceDigest: string; importId?: string; summary: string; grant?: Record<string, unknown> } }
  | { type: 'history.unknown'; payload: { source: string; summary: string } }
);

export declare const LEDGER_EVENT_TYPES: readonly LedgerEventType[];
export declare const LedgerEventV1Schema: ZodType<LedgerEventV1>;

