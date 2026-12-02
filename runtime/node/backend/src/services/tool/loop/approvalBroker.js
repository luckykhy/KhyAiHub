'use strict';

/**
 * approvalBroker.js — in-memory, session-scoped human interaction registry.
 *
 * The broker owns request lifetime and one-time grant redemption. It does not
 * execute tools and does not replace executeTool/requestPermission: callers must
 * re-run the canonical policy before consuming a grant.
 */

const { AsyncLocalStorage } = require('async_hooks');
const crypto = require('crypto');

const DEFAULT_TTL_MS = 5 * 60 * 1000;

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function fingerprint(binding) {
  return crypto.createHash('sha256').update(stableStringify(binding)).digest('hex');
}

function defaultCodec() {
  try {
    return require('@khy/core');
  } catch {
    return null;
  }
}

function legacyDecision(response) {
  if (response === true) return { decision: 'allow', scope: 'once' };
  if (response === false || response == null) return { decision: 'deny', scope: 'once' };
  if (response === 'always' || response === 'allow-always') return { decision: 'allow', scope: 'always' };
  if (typeof response !== 'object') return { decision: 'deny', scope: 'once' };
  let node = response;
  if (node.type === 'control_response' && node.response) node = node.response;
  const inner = node.response && typeof node.response === 'object' ? node.response : node;
  const behavior = inner.behavior || node.behavior;
  if (behavior === 'allow' || behavior === 'allow-always') {
    return {
      decision: 'allow',
      scope: behavior === 'allow-always' ? 'always' : inner.scope || node.scope || 'once',
      actionId: inner.actionId || node.actionId,
      typed: inner.typed || node.typed,
      answers: inner.answers || node.answers,
      itemDecisions: inner.itemDecisions || node.itemDecisions,
      argsDigest: inner.argsDigest || node.argsDigest,
    };
  }
  if (behavior === 'answer' || behavior === 'discuss') {
    return { decision: behavior, scope: 'once', answers: inner.answers || node.answers, actionId: inner.actionId || node.actionId };
  }
  return { decision: 'deny', scope: 'once' };
}

class ApprovalBroker {
  constructor(options = {}) {
    this.now = options.now || Date.now;
    this.ttlMs = options.ttlMs || DEFAULT_TTL_MS;
    this.codec = options.codec || defaultCodec();
    this.recorder = options.recorder || null;
    this.persistAlways = options.persistAlways === true;
    this.grantStore = this.persistAlways ? require('./collaborationGrantStore') : null;
    this.pending = new Map();
    this.grants = new Map();
    this.denials = new Map();
    if (this.grantStore) {
      for (const stored of this.grantStore.load()) {
        if (!stored || !stored.binding || !stored.owner) continue;
        this.grants.set(stored.key, { ...stored, consumed: false });
      }
    }
    this.context = new AsyncLocalStorage();
    this.closed = false;
  }

  runWithContext(context, fn) {
    return this.context.run({ ...context }, fn);
  }

  currentContext() {
    return this.context.getStore() || {};
  }

  _ownerMatches(expected, actual) {
    if (!expected) return true;
    if (!actual) return false;
    return ['userId', 'sessionId', 'runId', 'taskId'].every((key) => !expected[key] || expected[key] === actual[key]);
  }

  _decode(response) {
    if (this.codec && typeof this.codec.normalizeLegacyResponse === 'function') {
      try {
        return this.codec.normalizeLegacyResponse(response, response?.requestId);
      } catch {
        return legacyDecision(response);
      }
    }
    return legacyDecision(response);
  }

  register({ request, binding, itemBindings, owner, ttlMs } = {}) {
    if (this.closed) throw new Error('approval broker is closed');
    if (!request || !request.requestId) throw new Error('requestId is required');
    const requestId = String(request.requestId);
    const existing = this.pending.get(requestId);
    if (existing) {
      if (existing.bindingFingerprint !== fingerprint(binding || {})) {
        throw new Error('requestId reused with a different action binding');
      }
      return { requestId, promise: existing.promise, existing: true };
    }

    const context = this.currentContext();
    const expectedOwner = { ...context, ...(owner || {}) };
    const expiresAt = request.expiresAt || this.now() + (ttlMs || this.ttlMs);
    let resolvePromise;
    const promise = new Promise((resolve) => { resolvePromise = resolve; });
    const record = {
      requestId,
      request,
      binding: binding || {},
      itemBindings: new Map((Array.isArray(itemBindings) ? itemBindings : []).map((entry) => [entry.itemId, entry.binding])),
      bindingFingerprint: fingerprint(binding || {}),
      expectedOwner,
      expiresAt,
      status: 'pending',
      resolve: resolvePromise,
      promise,
      createdAt: this.now(),
    };
    this.pending.set(requestId, record);
    if (this.recorder && typeof this.recorder.recordRequested === 'function') {
      this.recorder.recordRequested(request, binding || {}, expectedOwner);
    }
    return { requestId, promise, existing: false };
  }

  _grantKey(binding, scope, owner = {}) {
    return stableStringify({
      tool: binding.tool,
      target: binding.target,
      risk: binding.risk,
      workspaceRoot: binding.workspaceRoot,
      cwd: binding.cwd,
      policyVersion: binding.policyVersion,
      redlines: binding.redlines || [],
      ...(scope === 'task' ? { taskId: binding.taskId } : {}),
      ...(scope === 'always' ? { userId: owner.userId } : {}),
    });
  }

  _issueGrant(binding, scope, owner, requestId) {
    if (!['once', 'task', 'always'].includes(scope)) return null;
    if (scope !== 'once' && (binding.irreversible || (Array.isArray(binding.redlines) && binding.redlines.length) || !['safe', 'low', 'medium'].includes(binding.risk))) return null;
    const context = { ...this.currentContext(), ...(owner || {}) };
    const key = scope === 'once' ? `once:${fingerprint(binding)}` : `${scope}:${this._grantKey(binding, scope, context)}`;
    const grant = {
      key,
      scope,
      binding: { ...binding },
      owner: scope === 'always' ? { userId: context.userId } : scope === 'task' ? { userId: context.userId, taskId: context.taskId || binding.taskId } : context,
      requestId,
      createdAt: this.now(),
      consumed: false,
      status: 'active',
    };
    // Ledger first: a failed critical grant write must never leave a persistent
    // task/always grant behind. If persistence fails after the ledger accepts the
    // grant, compensate with a revoked fact and still deny the approval.
    let recorded = null;
    try {
      recorded = this.recorder && typeof this.recorder.recordGrant === 'function'
        ? this.recorder.recordGrant('issued', grant, { requestId, correlationId: context }, owner)
        : null;
    } catch {
      recorded = { ok: false, reason: 'ledger-write-failed' };
    }
    if (recorded && !recorded.ok && !recorded.failSoft) return null;
    if (scope !== 'once' && this.grantStore) {
      const persistentBinding = { ...binding };
      delete persistentBinding.argsDigest;
      delete persistentBinding.runId;
      delete persistentBinding.callId;
      if (scope === 'always') delete persistentBinding.taskId;
      try {
        this.grantStore.upsert({
          key,
          scope,
          binding: persistentBinding,
          owner: grant.owner,
          requestId,
          createdAt: grant.createdAt,
        });
      } catch {
        try {
          this.recorder?.recordGrant?.('revoked', grant, { requestId, correlationId: context }, owner);
        } catch {
          /* compensation is best-effort; no active in-memory/persistent grant was admitted */
        }
        return null;
      }
    }
    this.grants.set(key, grant);
    return grant;
  }

  _denyBinding(binding, owner, requestId, reason) {
    const context = { ...this.currentContext(), ...(owner || {}) };
    this.denials.set(`deny:${fingerprint(binding)}`, { binding: { ...binding }, owner: context, requestId, reason, at: this.now() });
  }

  isDenied(binding, owner = {}) {
    const denial = this.denials.get(`deny:${fingerprint(binding)}`);
    if (!denial) return false;
    return this._ownerMatches(denial.owner, { ...this.currentContext(), ...(owner || {}) });
  }

  resolve(requestId, response, owner = {}) {
    const record = this.pending.get(String(requestId));
    if (!record) return { ok: false, reason: 'not-found' };
    if (record.status !== 'pending') return { ok: false, reason: record.status };
    if (!this._ownerMatches(record.expectedOwner, owner)) {
      this.recorder?.recordRejected?.(record.request, 'owner-mismatch', owner);
      return { ok: false, reason: 'owner-mismatch' };
    }
    if (this.now() >= record.expiresAt) {
      record.status = 'expired';
      this.recorder?.recordExpired?.(record.request, owner);
      record.resolve({ version: 1, requestId: record.requestId, decision: 'deny', scope: 'once', reason: 'expired' });
      this.pending.delete(record.requestId);
      return { ok: false, reason: 'expired' };
    }

    let decoded = this._decode(response);
    // A batch-level allow without itemDecisions is an explicit allow-all.
    // Expand it before strict v2 validation, and keep every item one-shot:
    // the aggregate scope never grants task/always authority over the batch.
    if (record.request.kind === 'batch' && decoded?.decision === 'allow' && decoded.itemDecisions === undefined) {
      decoded = {
        ...decoded,
        scope: 'once',
        itemDecisions: (record.request.items || []).map((item) => ({ itemId: item.itemId, decision: 'allow', scope: 'once' })),
      };
    }
    if (record.request.version === 2 && this.codec) {
      try {
        // normalizeLegacyResponse 在旧应答缺 requestId 时填占位值；严格升级前
        // 必须换回真实请求身份，digest 也只能取请求侧 binding。
        decoded = {
          ...decoded,
          requestId: decoded.requestId === 'legacy-response' ? record.requestId : decoded.requestId,
          ...(decoded.decision === 'allow' ? { argsDigest: decoded.argsDigest || record.request.binding?.argsDigest } : {}),
        };
        if (typeof this.codec.upgradeResponseToV2 === 'function') decoded = this.codec.upgradeResponseToV2(decoded, record.request);
        if (decoded && decoded.version !== 2 && typeof this.codec.upgradeResponseToV2 === 'function') decoded = this.codec.upgradeResponseToV2(decoded, record.request);
        if (decoded && decoded.decision === 'allow') {
          decoded.argsDigest = decoded.argsDigest || record.request.binding?.argsDigest;
          decoded.requestDigest = decoded.requestDigest || record.request.requestDigest;
          decoded.actionId = decoded.actionId || (record.request.actions || []).find((action) => action.decision === 'allow')?.id;
        }
        if (typeof this.codec.validateResponseAgainstRequest === 'function') decoded = this.codec.validateResponseAgainstRequest(record.request, decoded);
      } catch {
        decoded = null;
      }
    }
    if (!decoded || !['allow', 'deny', 'answer', 'discuss'].includes(decoded.decision)) {
      record.status = 'denied';
      this.recorder?.recordRejected?.(record.request, 'invalid-response', owner);
      record.resolve({ version: 1, requestId: record.requestId, decision: 'deny', scope: 'once', reason: 'invalid-response' });
      return { ok: false, reason: 'invalid-response' };
    }
    this.recorder?.recordDecision?.(record.request, decoded, owner);
    const expectedArgsDigest = record.request.version === 2 ? record.request.binding?.argsDigest : record.binding.argsDigest;
    if (decoded.argsDigest && expectedArgsDigest && decoded.argsDigest !== expectedArgsDigest) {
      record.status = 'denied';
      this.recorder?.recordRejected?.(record.request, 'binding-mismatch', owner);
      record.resolve({ version: 1, requestId: record.requestId, decision: 'deny', scope: 'once', reason: 'binding-mismatch' });
      return { ok: false, reason: 'binding-mismatch' };
    }
    if (decoded.decision === 'allow' && record.request.requireTyped) {
      const expected = record.request.typedConfirmation || 'YES';
      if (decoded.typed !== expected) {
        record.status = 'denied';
        this.recorder?.recordRejected?.(record.request, 'typed-confirmation-mismatch', owner);
        record.resolve({ version: 1, requestId: record.requestId, decision: 'deny', scope: 'once', reason: 'typed-confirmation-mismatch' });
        return { ok: false, reason: 'typed-confirmation-mismatch' };
      }
    }

    const result = {
      version: record.request.version === 2 ? 2 : 1,
      requestId: record.requestId,
      decision: decoded.decision,
      scope: decoded.scope || 'once',
      actionId: decoded.actionId,
      typed: decoded.typed,
      answers: decoded.answers,
      itemDecisions: decoded.itemDecisions,
      argsDigest: record.binding.argsDigest,
      correlationId: record.request.correlationId || {},
    };

    if (decoded.decision === 'allow') {
      if (record.request.kind === 'batch' && Array.isArray(decoded.itemDecisions)) {
        result.itemDecisions = (record.request.items || []).map((item) => {
          const itemDecision = decoded.itemDecisions.find((entry) => entry.itemId === item.itemId) || { itemId: item.itemId, decision: 'deny', scope: 'once' };
          if (itemDecision.decision === 'allow') {
            const grant = this._issueGrant(record.itemBindings.get(item.itemId) || item.binding || record.binding, itemDecision.scope || 'once', owner, record.requestId);
            if (!grant) return { ...itemDecision, decision: 'deny', reasonCode: 'ledger-write-failed' };
          } else {
            this._denyBinding(record.itemBindings.get(item.itemId) || item.binding || record.binding, owner, record.requestId, 'batch-item-denied');
          }
          return itemDecision;
        });
        if (!result.itemDecisions.some((entry) => entry.decision === 'allow')) {
          result.decision = 'deny';
          result.reasonCode = 'ledger-write-failed';
        }
      } else {
        const grant = this._issueGrant(record.binding, result.scope, owner, record.requestId);
        if (!grant) {
          result.decision = 'deny';
          result.reasonCode = 'ledger-write-failed';
        }
      }
    } else if (decoded.decision === 'deny') {
      this._denyBinding(record.binding, owner, record.requestId, 'user-denied');
      if (record.request.kind === 'batch') {
        for (const item of record.request.items || []) this._denyBinding(record.itemBindings.get(item.itemId) || item.binding || record.binding, owner, record.requestId, 'batch-denied');
      }
    }

    record.status = result.decision === 'deny' ? 'denied' : 'resolved';
    this.recorder?.recordResolved?.(record.request, result, owner);
    record.resolve(result);
    this.pending.delete(record.requestId);
    return { ok: true, result };
  }

  redeem(binding, requestedScope = 'once', owner = {}) {
    const context = { ...this.currentContext(), ...(owner || {}) };
    const scopes = requestedScope === 'task' ? ['task', 'always', 'once'] : requestedScope === 'always' ? ['always', 'once'] : ['once', 'task', 'always'];
    for (const scope of scopes) {
      const key = scope === 'once' ? `once:${fingerprint(binding)}` : `${scope}:${this._grantKey(binding, scope, context)}`;
      const grant = this.grants.get(key);
      if (!grant || grant.consumed || grant.status === 'revoked') continue;
      if (scope !== 'once' && this.grantStore && !this.grantStore.load().some((entry) => entry.key === key)) {
        grant.status = 'revoked';
        continue;
      }
      if (!this._ownerMatches(grant.owner, context)) continue;
      if (scope !== 'once' && (binding.irreversible || (Array.isArray(binding.redlines) && binding.redlines.length) || !['safe', 'low', 'medium'].includes(binding.risk))) continue;
      const recorded = this.recorder && typeof this.recorder.recordGrant === 'function'
        ? this.recorder.recordGrant('consumed', grant, { requestId: grant.requestId, correlationId: context }, owner)
        : null;
      if (recorded && !recorded.ok && !recorded.failSoft) return { allowed: false, reason: 'ledger-write-failed' };
      if (scope === 'once') grant.consumed = true;
      grant.status = scope === 'once' ? 'consumed' : 'active';
      grant.usageCount = (grant.usageCount || 0) + 1;
      grant.lastUsedAt = this.now();
      return { allowed: true, scope, requestId: grant.requestId };
    }
    return { allowed: false, reason: 'no-matching-grant' };
  }

  revoke(grantKey, owner = {}) {
    const grant = this.grants.get(String(grantKey));
    if (!grant) return { ok: false, reason: 'not-found' };
    if (grant.consumed || grant.status === 'revoked') return { ok: false, reason: grant.status };
    const context = { ...this.currentContext(), ...(owner || {}) };
    if (!this._ownerMatches(grant.owner, context)) return { ok: false, reason: 'owner-mismatch' };
    const recorded = this.recorder && typeof this.recorder.recordGrant === 'function'
      ? this.recorder.recordGrant('revoked', grant, { requestId: grant.requestId, correlationId: context }, owner)
      : null;
    if (recorded && !recorded.ok && !recorded.failSoft) return { ok: false, reason: 'ledger-write-failed' };
    grant.status = 'revoked';
    grant.revokedAt = this.now();
    if (this.grantStore) {
      try { this.grantStore.revoke(grant.key); } catch { return { ok: true, grantKey: grant.key, warning: 'grant-store-write-failed' }; }
    }
    return { ok: true, grantKey: grant.key };
  }

  close(reason = 'closed') {
    if (this.closed) return;
    this.closed = true;
    for (const record of this.pending.values()) {
      if (record.status !== 'pending') continue;
      record.status = reason;
      this.recorder?.recordExpired?.(record.request, record.expectedOwner);
      record.resolve({ version: 1, requestId: record.requestId, decision: 'deny', scope: 'once', reason });
    }
    this.pending.clear();
  }
}

module.exports = {
  ApprovalBroker,
  fingerprint,
  stableStringify,
  legacyDecision,
};
