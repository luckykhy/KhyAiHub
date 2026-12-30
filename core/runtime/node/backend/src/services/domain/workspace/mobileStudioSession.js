'use strict';

/**
 * Single-writer session lease + explicit handoff for Mobile Studio (ADR-0006).
 *
 * A session is keyed by `session_id` (the phone uses `project:<projectId>`).
 * Only the lease holder may run an agent turn for that session. Handoff is
 * explicit and conditional on the caller being the current holder (or the
 * lease having expired); expiry is evaluated on every read, not by a timer.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  MOBILE_PROJECT_FRAME_TYPES,
} = require('@khy/core/contracts');

class SessionLeaseError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'SessionLeaseError';
    this.code = code;
    this.details = details || null;
  }
}

const HOLDERS = new Set(['phone', 'pc']);

function assertHolder(value, fallback) {
  const holder = value === undefined || value === null || value === ''
    ? fallback
    : String(value);
  if (!HOLDERS.has(holder)) {
    throw new SessionLeaseError('VALIDATION_ERROR', `未知会话持有方：${holder}`);
  }
  return holder;
}

function assertSessionId(raw) {
  const id = String(raw === undefined || raw === null ? '' : raw).trim();
  if (!id || id.length > 200 || /[\u0000-\u001f]/.test(id)) {
    throw new SessionLeaseError('VALIDATION_ERROR', '会话标识不合法');
  }
  return id;
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, text);
  if (fs.existsSync(file)) fs.rmSync(file, { force: true });
  fs.renameSync(tmp, file);
}

function createSessionLeaseService(options = {}) {
  const clock = typeof options.clock === 'function' ? options.clock : () => Date.now();
  const defaultTtlMs = Math.max(1000, Number(options.ttlMs) || 120000);
  const stateFile = options.stateFile || null;

  function load() {
    if (!stateFile || !fs.existsSync(stateFile)) return {};
    try {
      const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      return raw && typeof raw.sessions === 'object' && raw.sessions ? raw.sessions : {};
    } catch {
      return {};
    }
  }

  let sessions = load();

  function persist() {
    if (!stateFile) return;
    try {
      writeAtomic(stateFile, JSON.stringify({ sessions }, null, 2));
    } catch {
      /* lease state remains in memory if disk is unavailable */
    }
  }

  function active(sessionId) {
    const rec = sessions[sessionId];
    if (!rec) return null;
    if (Number(rec.expiresAt) <= clock()) return null;
    return rec;
  }

  function acquire({ sessionId, holder = 'phone', projectId, ttlMs } = {}) {
    const id = assertSessionId(sessionId);
    const who = assertHolder(holder, 'phone');
    const now = clock();
    const current = active(id);
    if (current && current.holder !== who) {
      throw new SessionLeaseError(
        'SESSION_LEASED',
        `会话正由 ${current.holder === 'phone' ? '手机' : '电脑'} 持有，租约到期或显式交接后才能取得`,
        { holder: current.holder, expiresAt: current.expiresAt }
      );
    }
    const ttl = Math.min(30 * 60 * 1000, Math.max(5000, Number(ttlMs) || defaultTtlMs));
    const rec = {
      sessionId: id,
      holder: who,
      leaseId: current && current.holder === who ? current.leaseId : `lease_${now}_${crypto.randomBytes(4).toString('hex')}`,
      expiresAt: now + ttl,
      projectId: projectId ? String(projectId) : (current && current.projectId) || undefined,
      updatedAt: now,
    };
    sessions[id] = rec;
    persist();
    return rec;
  }

  function handoff({ sessionId, from, to, projectId } = {}) {
    const id = assertSessionId(sessionId);
    const target = assertHolder(to, null);
    const now = clock();
    const current = active(id);
    if (!current) {
      const rec = acquire({ sessionId: id, holder: target, projectId });
      return { ...rec, handedOff: false };
    }
    const expectedFrom = from === undefined || from === null || from === ''
      ? 'phone'
      : assertHolder(from, 'phone');
    if (current.holder === target) return { ...current, handedOff: false };
    if (current.holder !== expectedFrom) {
      throw new SessionLeaseError(
        'SESSION_LEASED',
        `当前持有方是 ${current.holder}，不是 ${expectedFrom}；不能直接交接`,
        { holder: current.holder, expiresAt: current.expiresAt }
      );
    }
    const rec = {
      ...current,
      holder: target,
      leaseId: `lease_${now}_${crypto.randomBytes(4).toString('hex')}`,
      expiresAt: now + defaultTtlMs,
      projectId: projectId ? String(projectId) : current.projectId,
      updatedAt: now,
    };
    sessions[id] = rec;
    persist();
    return { ...rec, handedOff: true };
  }

  function status(sessionId) {
    const id = assertSessionId(sessionId);
    const rec = active(id);
    if (!rec) return null;
    return { ...rec, remainingMs: Math.max(0, rec.expiresAt - clock()) };
  }

  function release({ sessionId, holder } = {}) {
    const id = assertSessionId(sessionId);
    const current = active(id);
    if (!current) return false;
    if (holder && current.holder !== holder) {
      throw new SessionLeaseError('SESSION_LEASED', '只有持有方可以释放租约');
    }
    delete sessions[id];
    persist();
    return true;
  }

  return { acquire, handoff, status, release, load };
}

function assertPhoneWriteAllowed(service, projectId) {
  if (!service || typeof service.status !== 'function' || !projectId) return;
  const lease = service.status(`project:${projectId}`);
  if (lease && lease.holder === 'pc') {
    throw new SessionLeaseError('SESSION_LEASED', '会话已交给电脑持有，手机端需先取回会话');
  }
}

function leaseGrantFrame(rec, replyTo, extra = {}) {
  const frame = {
    type: MOBILE_PROJECT_FRAME_TYPES.DEV_SESSION_LEASE_GRANT,
    session_id: rec.sessionId,
    holder: rec.holder,
    lease_id: rec.leaseId,
    expires_at: rec.expiresAt,
    ok: true,
    ...extra,
  };
  if (rec.projectId) frame.project_id = rec.projectId;
  if (replyTo) frame.reply_to = String(replyTo);
  return frame;
}

function installSessionHandlers(router, options = {}) {
  const service = options.service || createSessionLeaseService(options);
  const errorFrame = options.errorFrame || router.errorFrame;
  const handler = (context, msg) => {
    try {
      if (msg.type === MOBILE_PROJECT_FRAME_TYPES.DEV_SESSION_LEASE_REQUEST) {
        const rec = service.acquire({
          sessionId: msg.session_id,
          holder: msg.holder || 'phone',
          projectId: msg.project_id,
          ttlMs: msg.ttl_ms,
        });
        context.send(leaseGrantFrame(rec, msg.msg_id));
        return;
      }
      if (msg.type === MOBILE_PROJECT_FRAME_TYPES.DEV_SESSION_HANDOFF) {
        const rec = service.handoff({
          sessionId: msg.session_id,
          from: msg.from,
          to: msg.to,
          projectId: msg.project_id,
        });
        context.send({
          type: MOBILE_PROJECT_FRAME_TYPES.DEV_SESSION_HANDOFF,
          session_id: rec.sessionId,
          holder: rec.holder,
          lease_id: rec.leaseId,
          expires_at: rec.expiresAt,
          ok: true,
          handed_off: rec.handedOff === true,
          ...(rec.projectId ? { project_id: rec.projectId } : {}),
          ...(msg.msg_id ? { reply_to: String(msg.msg_id) } : {}),
        });
        return;
      }
      context.send(errorFrame(msg, 'FEATURE_UNSUPPORTED', `当前版本未启用能力帧：${msg.type}`));
    } catch (err) {
      context.send(errorFrame(msg, (err && err.code) || 'INTERNAL', (err && err.message) || '会话租约失败', err && err.details));
    }
  };
  const types = [
    MOBILE_PROJECT_FRAME_TYPES.DEV_SESSION_LEASE_REQUEST,
    MOBILE_PROJECT_FRAME_TYPES.DEV_SESSION_HANDOFF,
  ];
  for (const type of types) router.registerHandler(type, handler);
  return {
    service,
    unregister() {
      for (const type of types) router.unregisterHandler(type);
    },
  };
}

module.exports = {
  SessionLeaseError,
  createSessionLeaseService,
  assertPhoneWriteAllowed,
  leaseGrantFrame,
  installSessionHandlers,
};
