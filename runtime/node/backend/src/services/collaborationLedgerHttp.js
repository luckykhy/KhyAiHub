'use strict';

/**
 * Authenticated HTTP surface for collaboration ledger inspection and maintenance.
 * Queries never authorize tool execution; the ledger remains observational here.
 */

function createCollaborationLedgerHttp({ parseBody } = {}) {
  const service = () => require('./collaborationLedgerService');

  function userOf(req) {
    const user = req.authContext && req.authContext.user;
    return {
      userId: String(user && user.id != null ? user.id : 'local'),
      role: String(user && user.role || 'user'),
    };
  }

  function ownerOf(req) {
    const user = userOf(req);
    return { userId: user.userId, host: 'web' };
  }

  function isAdmin(req) {
    return userOf(req).role === 'admin';
  }

  async function handle(req, res, pathname, searchParams = new URLSearchParams()) {
    const method = req.method;
    const user = userOf(req);
    if (method === 'GET' && pathname === '/api/ai/collaboration/timeline') {
      const filter = {
        sessionId: searchParams.get('sessionId') || undefined,
        taskId: searchParams.get('taskId') || undefined,
        requestId: searchParams.get('requestId') || undefined,
        limit: Number(searchParams.get('limit')) || 100,
      };
      if (!isAdmin(req) && !filter.sessionId && !filter.taskId) {
        return { status: 400, body: { success: false, error: 'sessionId or taskId is required' } };
      }
      return { status: 200, body: { success: true, data: service().listCollaborationTimeline(filter) } };
    }
    if (method === 'GET' && pathname === '/api/ai/collaboration/grants') {
      const filter = {
        status: searchParams.get('status') || undefined,
        scope: searchParams.get('scope') || undefined,
        limit: Number(searchParams.get('limit')) || 100,
        ...(isAdmin(req) ? {} : { userId: user.userId }),
      };
      return { status: 200, body: { success: true, data: service().listCollaborationGrants(filter) } };
    }
    if (method === 'POST' && pathname === '/api/ai/collaboration/verify') {
      return { status: 200, body: { success: true, data: service().verifyCollaborationLedger() } };
    }
    if (method === 'POST' && pathname === '/api/ai/collaboration/projection/rebuild') {
      return { status: 200, body: { success: true, data: service().rebuildCollaborationProjection() } };
    }
    if (method === 'POST' && pathname === '/api/ai/collaboration/genesis/dry-run') {
      return { status: 200, body: { success: true, data: service().dryRunLegacyCollaboration() } };
    }
    if (method === 'POST' && pathname === '/api/ai/collaboration/genesis/import') {
      if (typeof parseBody !== 'function') throw new Error('request body parser is unavailable');
      const body = await parseBody(req);
      if (!body || body.confirm !== true) {
        return { status: 400, body: { success: false, error: 'confirm:true is required' } };
      }
      return { status: 200, body: { success: true, data: service().importLegacyCollaboration() } };
    }
    const revokeMatch = pathname.match(/^\/api\/ai\/collaboration\/grants\/([^/]+)\/revoke$/);
    if (method === 'POST' && revokeMatch) {
      if (typeof parseBody !== 'function') throw new Error('request body parser is unavailable');
      const body = await parseBody(req);
      if (!body || body.confirm !== true) {
        return { status: 400, body: { success: false, error: 'confirm:true is required' } };
      }
      const result = service().revokeCollaborationGrant(decodeURIComponent(revokeMatch[1]), ownerOf(req));
      return { status: result.ok ? 200 : 409, body: { success: result.ok, ...result } };
    }
    return { status: 404, body: { success: false, error: 'Not found' } };
  }

  return { handle, userOf };
}

module.exports = { createCollaborationLedgerHttp };
