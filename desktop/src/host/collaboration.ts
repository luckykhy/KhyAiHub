export type DesktopAgentMode = 'confirm' | 'autoEdit' | 'plan' | 'fullAccess';
export type DesktopPermissionMode = 'default' | 'acceptEdits' | 'plan' | 'bypass';
export type CollaborationStage = 'observe' | 'assist' | 'enforce';

const MODE_MAP: Record<DesktopAgentMode, DesktopPermissionMode> = {
  confirm: 'default',
  autoEdit: 'acceptEdits',
  plan: 'plan',
  fullAccess: 'bypass',
};

export function desktopPermissionMode(agentMode: unknown): DesktopPermissionMode {
  return MODE_MAP[String(agentMode || '') as DesktopAgentMode] || 'default';
}

export interface DesktopCollaborationInput {
  id: string;
  options: Record<string, unknown>;
  cwd: string;
  sessionId: string;
  stage: CollaborationStage;
  broker: unknown;
  recorder?: unknown;
  onCollaborationEvent: (event: unknown) => void;
}

export function buildDesktopCollaboration(input: DesktopCollaborationInput) {
  const { id, options, cwd, sessionId, stage, broker, recorder, onCollaborationEvent } = input;
  const requestedMode = String(options.agentMode || 'confirm');
  const agentMode: DesktopAgentMode = ['confirm', 'autoEdit', 'plan', 'fullAccess'].includes(requestedMode)
    ? requestedMode as DesktopAgentMode
    : 'confirm';
  // New collaboration red lines are not enforced before S3. Keep the legacy
  // permission floor during observe/assist so fullAccess cannot silently bypass
  // a red line while the mechanism is still collecting samples.
  const permissionMode: DesktopPermissionMode = stage === 'enforce'
    ? desktopPermissionMode(agentMode)
    : agentMode === 'plan' ? 'plan' : 'default';
  const taskId = typeof options.taskId === 'string' ? options.taskId.trim() : '';
  const turnId = typeof options.turnId === 'string' && options.turnId.trim() ? options.turnId.trim() : id;
  const callId = typeof options.callId === 'string' && options.callId.trim() ? options.callId.trim() : undefined;
  const userId = typeof options.userId === 'string' && options.userId.trim() ? options.userId.trim() : undefined;
  const enabled = typeof options.agentMode === 'string' && options.agentMode.trim().length > 0;
  const scope = {
    runId: id,
    turnId,
    ...(taskId ? { taskId } : {}),
    ...(callId ? { callId } : {}),
  };
  const collaboration = {
    enabled,
    mode: agentMode,
    stage,
    wireVersion: 2 as const,
    cwd,
    workspaceRoot: cwd,
    ...scope,
    ...(userId ? { userId } : {}),
    ...(sessionId ? { sessionId } : {}),
    broker,
    ...(recorder ? { recorder } : {}),
    onCollaborationEvent,
  };
  return {
    collaboration,
    permissionMode,
    collaborationTraceContext: {
      collaboration,
      cwd,
      workspaceRoot: cwd,
      ...scope,
      ...(userId ? { userId } : {}),
      ...(sessionId ? { sessionId } : {}),
    },
    scope,
  };
}

export type DesktopLedgerOperation = 'query' | 'verify' | 'rebuild' | 'genesis' | 'revoke';

export interface DesktopLedgerOwner {
  userId?: string;
  sessionId?: string;
  runId?: string;
  turnId?: string;
  taskId?: string;
  callId?: string;
  host?: string;
}

export type DesktopLedgerRequest =
  | { op: 'query'; filter?: Record<string, unknown> }
  | { op: 'verify' }
  | { op: 'rebuild' }
  | { op: 'genesis'; apply?: boolean; options?: Record<string, unknown> }
  | { op: 'revoke'; grantId: string; owner?: DesktopLedgerOwner };

/** Typed host-facing ledger API. The Desktop UI may stay absent; IPC callers still get a stable contract. */
export interface DesktopCollaborationLedgerApi {
  listCollaborationTimeline: (filter?: Record<string, unknown>) => unknown[];
  listCollaborationGrants: (filter?: Record<string, unknown>) => unknown[];
  verifyCollaborationLedger: () => unknown;
  rebuildCollaborationProjection: () => unknown;
  dryRunLegacyCollaboration: (options?: Record<string, unknown>) => unknown;
  importLegacyCollaboration: (options?: Record<string, unknown>) => unknown;
  revokeCollaborationGrant: (grantId: string, owner?: DesktopLedgerOwner) => unknown;
}

export function executeDesktopLedgerRequest(
  api: DesktopCollaborationLedgerApi,
  request: DesktopLedgerRequest,
): unknown {
  switch (request.op) {
    case 'query':
      return {
        timeline: api.listCollaborationTimeline(request.filter),
        grants: api.listCollaborationGrants(request.filter),
      };
    case 'verify':
      return api.verifyCollaborationLedger();
    case 'rebuild':
      return api.rebuildCollaborationProjection();
    case 'genesis':
      return request.apply === true
        ? api.importLegacyCollaboration(request.options)
        : api.dryRunLegacyCollaboration(request.options);
    case 'revoke': {
      const grantId = String(request.grantId || '').trim();
      if (!grantId) throw new Error('grantId is required');
      return api.revokeCollaborationGrant(grantId, request.owner);
    }
    default:
      throw new Error(`unsupported collaboration ledger operation: ${String((request as { op?: unknown }).op || '')}`);
  }
}
