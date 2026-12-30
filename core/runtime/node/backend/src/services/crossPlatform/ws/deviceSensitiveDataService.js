'use strict';

/**
 * F-12 PC-side sensitive data service (SMS / contacts / call log / calendar).
 *
 * Default OFF: the caller must pass `enabled: true` (from
 * `KHY_DEVICE_LINK_SENSITIVE_DATA=1`). The service sends `data:query` /
 * `data:clear` / `data:state` frames over the injected `sendFrame(deviceId,
 * frame)`, tracks pending requests by query_id / msg_id with an activity-aware
 * timer (incoming frames from the same device touch the deadline), validates
 * phone responses and resolves the waiting admin call.
 *
 * Privacy: item payloads only travel to the awaiting caller and are never
 * copied into logs, notes, or `getSummary()` (which keeps counts/status only).
 */
const crypto = require('crypto');
const {
  FRAME_TYPES, DIRECTIONS, DEVICE_LINK_PROTOCOL_VERSION, LIMITS,
} = require('@khy/core/contracts');
const featureRouterDefault = require('./deviceLinkFeatureRouter');
const policy = require('./sensitiveDataPolicy');

const DEFAULT_TIMEOUT_MS = Number(LIMITS.DATA_KEEP_ALIVE_MS) > 0
  ? Number(LIMITS.DATA_KEEP_ALIVE_MS) : 30000;
const MAX_PENDING = 64;
const FEATURE_ENV = 'KHY_DEVICE_LINK_SENSITIVE_DATA';

function _parseNonNegativeInt(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) return null;
    return Number.isSafeInteger(value) ? value : null;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (!/^\d+$/.test(text)) return null;
    const parsed = Number(text);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function _pickString(...values) {
  for (const value of values) {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

function _param(searchParams, key) {
  if (!searchParams) return '';
  if (typeof searchParams.get === 'function') {
    const value = searchParams.get(key);
    return value === undefined || value === null ? '' : String(value);
  }
  if (searchParams instanceof Map) {
    const value = searchParams.get(key);
    return value === undefined || value === null ? '' : String(value);
  }
  if (typeof searchParams === 'object') {
    const value = searchParams[key];
    if (Array.isArray(value)) return value.length > 0 ? String(value[0]) : '';
    return value === undefined || value === null ? '' : String(value);
  }
  return '';
}

function _cloneEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  return { ...entry };
}

function createDeviceSensitiveDataService(options = {}) {
  const featureEnabled = options.enabled === true;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const sendFrame = typeof options.sendFrame === 'function' ? options.sendFrame : null;
  const timeoutMs = Number(options.timeoutMs) > 0
    ? Math.floor(Number(options.timeoutMs))
    : (Number(options.queryTimeoutMs) > 0
      ? Math.floor(Number(options.queryTimeoutMs))
      : DEFAULT_TIMEOUT_MS);
  const maxResultItems = Number(options.maxResultItems) > 0
    ? Math.floor(Number(options.maxResultItems))
    : policy.MAX_RESULT_ITEMS;
  const maxPending = Number(options.maxPending) > 0
    ? Math.floor(Number(options.maxPending))
    : MAX_PENDING;
  const allowedPackages = Array.isArray(options.allowedPackages)
    ? options.allowedPackages.filter((item) => typeof item === 'string')
    : [];
  const note = typeof options.note === 'function' ? options.note : () => {};
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : null;
  const setTimeoutImpl = typeof options.setTimeout === 'function' ? options.setTimeout : setTimeout;
  const clearTimeoutImpl = typeof options.clearTimeout === 'function' ? options.clearTimeout : clearTimeout;
  const autoTimers = options.autoTimers !== false;

  const pendingQueries = new Map(); // query_id → record
  const pendingClears = new Map(); // request msg_id → record
  const pendingStates = new Map(); // request msg_id → record
  const deviceStates = new Map(); // deviceId → Map(kind → state summary)

  const stats = {
    queriesSent: 0,
    resultsReceived: 0,
    resultsOk: 0,
    resultErrors: 0,
    permissionDenied: 0,
    invalidResults: 0,
    orphanResults: 0,
    timeouts: 0,
    clearsSent: 0,
    clearsOk: 0,
    clearErrors: 0,
    stateRequests: 0,
    stateRequestsOk: 0,
    stateUpdates: 0,
    invalidFrames: 0,
    invalidStates: 0,
    disabledRejects: 0,
    sendFailures: 0,
  };

  let seq = 0;
  let closed = false;
  let lastQuery = null;
  let lastResult = null;
  let lastError = null;

  function _now() {
    const value = Number(now());
    return Number.isFinite(value) && value > 0 ? value : Date.now();
  }

  function _nextId(prefix) {
    seq += 1;
    return `${prefix}-${_now().toString(36)}-${seq}-${crypto.randomBytes(3).toString('hex')}`;
  }

  function _safeNote(kind, detail) {
    try { note(kind, detail || {}); } catch { /* logging must not break the service */ }
  }

  function _emitEvent(event) {
    if (!onEvent) return;
    try { onEvent({ ...event }); } catch { /* observer must not break flow */ }
  }

  function _pendingCount() {
    return pendingQueries.size + pendingClears.size + pendingStates.size;
  }

  function _disabledResult(action) {
    return {
      ok: false,
      action: action || 'data',
      code: 'FEATURE_UNSUPPORTED',
      reason: 'feature_disabled',
      message: `电脑端未启用敏感数据查询（默认关闭）：请设置环境变量 ${FEATURE_ENV}=1 `
        + '并重启电脑端服务后重试',
    };
  }

  function _deviceError(kind, reason, message) {
    return {
      ok: false,
      kind: policy.normalizeKind(kind),
      code: 'DEVICE_NOT_CONNECTED',
      reason,
      message,
    };
  }

  function _send(deviceId, frame) {
    if (!sendFrame) return false;
    try {
      return sendFrame(deviceId, frame) !== false;
    } catch {
      return false;
    }
  }

  function _sendContextError(context, msg, code, message, details) {
    try {
      if (context && typeof context.send === 'function') {
        context.send(featureRouterDefault.errorFrame(msg, code, message, details));
      }
    } catch { /* socket may be gone */ }
  }

  function _clearTimer(rec) {
    if (!rec || !rec.timer) return;
    try { clearTimeoutImpl(rec.timer); } catch { /* timer may already have fired */ }
    rec.timer = null;
  }

  function _scheduleTimer(rec, expireFn) {
    if (!autoTimers) return;
    const arm = (delay) => {
      rec.timer = setTimeoutImpl(() => {
        if (closed) return;
        const elapsed = _now() - rec.lastActivityAt;
        if (elapsed < timeoutMs) {
          arm(timeoutMs - elapsed);
          return;
        }
        expireFn(rec);
      }, Math.max(1, delay));
      if (rec.timer && typeof rec.timer.unref === 'function') rec.timer.unref();
    };
    arm(timeoutMs);
  }

  function _cleanupQuery(rec) {
    _clearTimer(rec);
    pendingQueries.delete(rec.queryId);
  }

  function _cleanupClear(rec) {
    _clearTimer(rec);
    pendingClears.delete(rec.msgId);
  }

  function _cleanupState(rec) {
    _clearTimer(rec);
    pendingStates.delete(rec.msgId);
  }

  function _touchDevice(deviceId) {
    if (!deviceId) return;
    const nowMs = _now();
    for (const rec of pendingQueries.values()) {
      if (rec.deviceId === deviceId) rec.lastActivityAt = nowMs;
    }
    for (const rec of pendingClears.values()) {
      if (rec.deviceId === deviceId) rec.lastActivityAt = nowMs;
    }
    for (const rec of pendingStates.values()) {
      if (rec.deviceId === deviceId) rec.lastActivityAt = nowMs;
    }
  }

  function _expireQuery(rec) {
    if (closed || pendingQueries.get(rec.queryId) !== rec) return;
    _cleanupQuery(rec);
    stats.timeouts += 1;
    const label = policy.labelFor(rec.kind);
    const result = {
      ok: false,
      query_id: rec.queryId,
      kind: rec.kind,
      code: 'INTERNAL',
      reason: 'timeout',
      message: `读取${label}超时：手机端在 ${Math.ceil(timeoutMs / 1000)}s 内未返回结果（timeout）；`
        + '请确认手机在线后重试',
    };
    lastError = {
      queryId: rec.queryId,
      deviceId: rec.deviceId,
      kind: rec.kind,
      code: 'INTERNAL',
      reason: 'timeout',
      message: result.message,
      at: _now(),
    };
    _safeNote('sensitive-data-query-timeout', {
      deviceId: rec.deviceId, queryId: rec.queryId, kind: rec.kind,
    });
    _emitEvent({ type: 'timeout', deviceId: rec.deviceId, result });
    rec.resolve(result);
  }

  function _expireClear(rec) {
    if (closed || pendingClears.get(rec.msgId) !== rec) return;
    _cleanupClear(rec);
    stats.timeouts += 1;
    const label = policy.labelFor(rec.kind);
    const result = {
      ok: false,
      kind: rec.kind,
      code: 'DATA_CLEAR_FAILED',
      reason: 'timeout',
      message: `清除${label}本机缓存超时：手机端在 ${Math.ceil(timeoutMs / 1000)}s 内未返回状态（timeout）；`
        + '请确认手机在线后重试',
    };
    lastError = {
      deviceId: rec.deviceId,
      kind: rec.kind,
      code: 'DATA_CLEAR_FAILED',
      reason: 'timeout',
      message: result.message,
      at: _now(),
    };
    _safeNote('sensitive-data-clear-timeout', {
      deviceId: rec.deviceId, msgId: rec.msgId, kind: rec.kind,
    });
    _emitEvent({ type: 'timeout', deviceId: rec.deviceId, result });
    rec.resolve(result);
  }

  function _expireState(rec) {
    if (closed || pendingStates.get(rec.msgId) !== rec) return;
    const partialKinds = Object.keys(rec.kinds);
    _cleanupState(rec);
    stats.timeouts += 1;
    const result = {
      ok: false,
      request_id: rec.msgId,
      code: 'INTERNAL',
      reason: 'timeout',
      message: `读取手机端敏感数据状态超时：在 ${Math.ceil(timeoutMs / 1000)}s 内未收到完整状态（timeout）；`
        + '请确认手机在线后重试',
      partial_kinds: partialKinds,
    };
    lastError = {
      deviceId: rec.deviceId,
      code: 'INTERNAL',
      reason: 'timeout',
      message: result.message,
      at: _now(),
    };
    _safeNote('sensitive-data-state-timeout', {
      deviceId: rec.deviceId, msgId: rec.msgId, partial: partialKinds.length,
    });
    _emitEvent({ type: 'timeout', deviceId: rec.deviceId, result });
    rec.resolve(result);
  }

  function query(deviceId, rawOptions = {}) {
    return new Promise((resolve) => {
      if (closed) {
        resolve({
          ok: false,
          code: 'INTERNAL',
          reason: 'closed',
          message: '敏感数据服务已关闭（closed）；请重新启动电脑端服务后重试',
        });
        return;
      }
      if (!featureEnabled) {
        resolve(_disabledResult('query'));
        return;
      }
      const device = typeof deviceId === 'string' ? deviceId.trim() : '';
      if (!device) {
        resolve({
          ok: false,
          code: 'VALIDATION_ERROR',
          reason: 'deviceId_missing',
          message: '查询敏感数据失败：缺少 deviceId（deviceId_missing）；请提供已连接设备的 deviceId 后重试',
        });
        return;
      }
      const input = rawOptions && typeof rawOptions === 'object' && !Array.isArray(rawOptions)
        ? rawOptions : {};
      const validation = policy.validateQuery(input, { allowedPackages });
      if (!validation.ok) {
        resolve({
          ok: false,
          kind: policy.normalizeKind(input.kind),
          code: validation.code,
          reason: validation.reason,
          message: validation.message,
        });
        return;
      }
      const q = validation.query;
      const queryId = q.query_id || _nextId('dq');
      if (pendingQueries.has(queryId)) {
        resolve({
          ok: false,
          query_id: queryId,
          kind: q.kind,
          code: 'IDEMPOTENCY_CONFLICT',
          reason: 'duplicate_query_id',
          message: `数据查询失败：query_id ${queryId} 仍在等待手机返回（IDEMPOTENCY_CONFLICT）；`
            + '请等待结果或更换 query_id 后重试',
        });
        return;
      }
      if (_pendingCount() >= maxPending) {
        resolve({
          ok: false,
          kind: q.kind,
          code: 'VALIDATION_ERROR',
          reason: 'too_many_pending',
          message: `数据查询失败：同时等待中的敏感数据请求已达上限 ${maxPending}（too_many_pending）；请稍后重试`,
        });
        return;
      }
      const nowMs = _now();
      const frame = {
        type: FRAME_TYPES.DATA_QUERY,
        protocol: DEVICE_LINK_PROTOCOL_VERSION,
        msg_id: queryId,
        query_id: queryId,
        direction: DIRECTIONS.PC_TO_PHONE,
        source: 'pc',
        kind: q.kind,
        limit: q.limit,
        ts: nowMs,
        timestamp: nowMs,
      };
      if (q.since_ms !== null) frame.since_ms = q.since_ms;
      if (q.package) frame.package = q.package;
      if (q.search) frame.search = q.search;

      const rec = {
        queryId,
        deviceId: device,
        kind: q.kind,
        limit: q.limit,
        at: nowMs,
        lastActivityAt: nowMs,
        timer: null,
        resolve,
      };
      pendingQueries.set(queryId, rec);
      _scheduleTimer(rec, _expireQuery);
      if (!_send(device, frame)) {
        stats.sendFailures += 1;
        _cleanupQuery(rec);
        resolve(_deviceError(
          q.kind,
          'send_failed',
          `发送${policy.labelFor(q.kind)}查询失败：设备链路未连接（DEVICE_NOT_CONNECTED）；`
            + '请确认手机在线后重试',
        ));
        return;
      }
      stats.queriesSent += 1;
      lastQuery = {
        queryId, deviceId: device, kind: q.kind, limit: q.limit, at: nowMs,
      };
      _safeNote('sensitive-data-query-sent', {
        deviceId: device, queryId, kind: q.kind, limit: q.limit,
      });
    });
  }

  function clear(deviceId, kindOrBody, confirmOverride) {
    return new Promise((resolve) => {
      if (closed) {
        resolve({
          ok: false,
          code: 'INTERNAL',
          reason: 'closed',
          message: '敏感数据服务已关闭（closed）；请重新启动电脑端服务后重试',
        });
        return;
      }
      if (!featureEnabled) {
        resolve(_disabledResult('clear'));
        return;
      }
      const device = typeof deviceId === 'string' ? deviceId.trim() : '';
      if (!device) {
        resolve({
          ok: false,
          code: 'VALIDATION_ERROR',
          reason: 'deviceId_missing',
          message: '清除本机缓存失败：缺少 deviceId（deviceId_missing）；请提供已连接设备的 deviceId 后重试',
        });
        return;
      }
      let rawKind = kindOrBody;
      let confirm = confirmOverride;
      if (kindOrBody && typeof kindOrBody === 'object' && !Array.isArray(kindOrBody) && arguments.length < 3) {
        rawKind = kindOrBody.kind;
        confirm = kindOrBody.confirm;
      }
      const validation = policy.validateClear(rawKind, confirm);
      if (!validation.ok) {
        resolve({
          ok: false,
          kind: validation.kind,
          code: validation.code,
          reason: validation.reason,
          message: validation.message,
        });
        return;
      }
      if (_pendingCount() >= maxPending) {
        resolve({
          ok: false,
          kind: validation.kind,
          code: 'VALIDATION_ERROR',
          reason: 'too_many_pending',
          message: `清除本机缓存失败：同时等待中的敏感数据请求已达上限 ${maxPending}（too_many_pending）；请稍后重试`,
        });
        return;
      }
      const msgId = _nextId('dc');
      const nowMs = _now();
      const frame = {
        type: FRAME_TYPES.DATA_CLEAR,
        protocol: DEVICE_LINK_PROTOCOL_VERSION,
        msg_id: msgId,
        direction: DIRECTIONS.PC_TO_PHONE,
        source: 'pc',
        kind: validation.kind,
        confirm: true,
        ts: nowMs,
        timestamp: nowMs,
      };
      const rec = {
        msgId,
        deviceId: device,
        kind: validation.kind,
        at: nowMs,
        lastActivityAt: nowMs,
        timer: null,
        resolve,
      };
      pendingClears.set(msgId, rec);
      _scheduleTimer(rec, _expireClear);
      if (!_send(device, frame)) {
        stats.sendFailures += 1;
        _cleanupClear(rec);
        resolve(_deviceError(
          validation.kind,
          'send_failed',
          `发送清除${policy.labelFor(validation.kind)}本机缓存请求失败：`
            + '设备链路未连接（DEVICE_NOT_CONNECTED）；请确认手机在线后重试',
        ));
        return;
      }
      stats.clearsSent += 1;
      _safeNote('sensitive-data-clear-sent', {
        deviceId: device, msgId, kind: validation.kind,
      });
    });
  }

  function getState(deviceId, rawKind) {
    return new Promise((resolve) => {
      if (closed) {
        resolve({
          ok: false,
          code: 'INTERNAL',
          reason: 'closed',
          message: '敏感数据服务已关闭（closed）；请重新启动电脑端服务后重试',
        });
        return;
      }
      if (!featureEnabled) {
        resolve(_disabledResult('state'));
        return;
      }
      const device = typeof deviceId === 'string' ? deviceId.trim() : '';
      if (!device) {
        resolve({
          ok: false,
          code: 'VALIDATION_ERROR',
          reason: 'deviceId_missing',
          message: '读取敏感数据状态失败：缺少 deviceId（deviceId_missing）；请提供已连接设备的 deviceId 后重试',
        });
        return;
      }
      const kind = policy.normalizeKind(rawKind);
      if (kind && !policy.isSupportedKind(kind)) {
        resolve({
          ok: false,
          kind,
          code: 'DATA_KIND_UNSUPPORTED',
          reason: 'kind_unsupported',
          message: `读取敏感数据状态失败：不支持的数据类型 "${rawKind}"`
            + '（仅支持 sms/contacts/calls/calendar）；请改用支持的类型后重试',
        });
        return;
      }
      if (_pendingCount() >= maxPending) {
        resolve({
          ok: false,
          kind,
          code: 'VALIDATION_ERROR',
          reason: 'too_many_pending',
          message: `读取敏感数据状态失败：同时等待中的请求已达上限 ${maxPending}（too_many_pending）；请稍后重试`,
        });
        return;
      }
      const expectedKinds = kind ? [kind] : policy.KINDS.slice();
      const msgId = _nextId('ds');
      const nowMs = _now();
      const frame = {
        type: FRAME_TYPES.DATA_STATE,
        protocol: DEVICE_LINK_PROTOCOL_VERSION,
        msg_id: msgId,
        direction: DIRECTIONS.PC_TO_PHONE,
        source: 'pc',
        request: true,
        ts: nowMs,
        timestamp: nowMs,
      };
      if (kind) frame.kind = kind;
      const rec = {
        msgId,
        deviceId: device,
        expectedKinds,
        kinds: {},
        at: nowMs,
        lastActivityAt: nowMs,
        timer: null,
        resolve,
      };
      pendingStates.set(msgId, rec);
      _scheduleTimer(rec, _expireState);
      if (!_send(device, frame)) {
        stats.sendFailures += 1;
        _cleanupState(rec);
        resolve(_deviceError(
          kind,
          'send_failed',
          '读取手机端敏感数据状态失败：设备链路未连接（DEVICE_NOT_CONNECTED）；'
            + '请确认手机在线后重试',
        ));
        return;
      }
      stats.stateRequests += 1;
      _safeNote('sensitive-data-state-requested', {
        deviceId: device, msgId, kinds: expectedKinds.join(','),
      });
    });
  }

  function _cacheState(deviceId, kind, entry) {
    let kinds = deviceStates.get(deviceId);
    if (!kinds) {
      kinds = new Map();
      deviceStates.set(deviceId, kinds);
    }
    kinds.set(kind, { ...entry });
  }

  function _handleStateResult(context, msg, deviceId) {
    const nowMs = _now();
    const kind = policy.normalizeKind(msg.kind);
    if (!policy.isSupportedKind(kind)) {
      stats.invalidStates += 1;
      _sendContextError(context, msg, 'VALIDATION_ERROR',
        `数据状态 kind 不受支持（${msg.kind === undefined ? '' : msg.kind}）：仅支持 sms/contacts/calls/calendar；请改用支持的类型后重试`,
        { reason: 'kind_unsupported' });
      return { ok: false, code: 'DATA_KIND_UNSUPPORTED', reason: 'kind_unsupported' };
    }
    const rawPermission = msg.permission;
    if (rawPermission === undefined || rawPermission === null || rawPermission === '') {
      stats.invalidStates += 1;
      _sendContextError(context, msg, 'VALIDATION_ERROR',
        '数据状态缺少 permission：请手机端按协议回传 data:state（含 kind、permission）后重试',
        { reason: 'permission_required' });
      return { ok: false, code: 'VALIDATION_ERROR', reason: 'permission_required' };
    }
    const permission = policy.normalizePermission(rawPermission);
    const itemCount = _parseNonNegativeInt(msg.item_count);
    const entry = {
      kind,
      permission,
      permission_granted: msg.permission_granted === true || permission === 'granted',
      enabled: msg.enabled === true,
      item_count: itemCount === null ? 0 : itemCount,
      status: typeof msg.status === 'string' ? msg.status.slice(0, 32) : '',
      code: typeof msg.code === 'string' ? msg.code.trim().slice(0, 64) : '',
      message: typeof msg.message === 'string' ? msg.message.trim().slice(0, 300) : '',
      reportedAt: nowMs,
    };
    _cacheState(deviceId, kind, entry);
    stats.stateUpdates += 1;

    const replyTo = _pickString(msg.reply_to, msg.replyTo);
    let clearRec = null;
    if (replyTo && pendingClears.has(replyTo)) {
      const rec = pendingClears.get(replyTo);
      if (!deviceId || !rec.deviceId || rec.deviceId === deviceId) clearRec = rec;
    }
    if (!clearRec) {
      const matches = Array.from(pendingClears.values()).filter((rec) =>
        (!deviceId || !rec.deviceId || rec.deviceId === deviceId) && rec.kind === kind);
      if (matches.length === 1) clearRec = matches[0];
    }
    if (clearRec && clearRec.kind === kind) {
      _cleanupClear(clearRec);
      const ok = msg.ok !== false && !entry.code;
      if (ok) {
        stats.clearsOk += 1;
        const cleared = _parseNonNegativeInt(msg.cleared_count) ?? 0;
        const result = {
          ok: true,
          kind,
          cleared,
          state: { ...entry },
          message: entry.message || `已清除${policy.labelFor(kind)}本机缓存（仅 App 本地缓存/镜像）`,
        };
        lastResult = {
          type: 'clear', deviceId, kind, cleared, permission, at: nowMs,
        };
        _safeNote('sensitive-data-clear-ok', { deviceId, kind, cleared });
        _emitEvent({ type: 'clear', deviceId, result });
        clearRec.resolve(result);
        return result;
      }
      stats.clearErrors += 1;
      const code = entry.code || 'DATA_CLEAR_FAILED';
      const result = {
        ok: false,
        kind,
        code,
        reason: entry.code ? 'remote_error' : 'not_confirmed',
        message: entry.message
          || `清除${policy.labelFor(kind)}本机缓存失败（${code}）；请稍后重试`,
        state: { ...entry },
      };
      lastError = {
        deviceId, kind, code, message: result.message, at: nowMs,
      };
      _safeNote('sensitive-data-clear-error', { deviceId, kind, code });
      _emitEvent({ type: 'clear_error', deviceId, result });
      clearRec.resolve(result);
      return result;
    }

    let stateRec = null;
    if (replyTo && pendingStates.has(replyTo)) {
      const rec = pendingStates.get(replyTo);
      if (!deviceId || !rec.deviceId || rec.deviceId === deviceId) stateRec = rec;
    }
    if (!stateRec) {
      const matches = Array.from(pendingStates.values()).filter((rec) =>
        (!deviceId || !rec.deviceId || rec.deviceId === deviceId)
        && rec.expectedKinds.includes(kind));
      if (matches.length === 1) stateRec = matches[0];
    }
    if (stateRec) {
      if (!stateRec.expectedKinds.includes(kind)) {
        return { ok: true, kind, ignored: true, state: { ...entry } };
      }
      stateRec.kinds[kind] = { ...entry };
      const missing = stateRec.expectedKinds.filter((item) => !stateRec.kinds[item]);
      if (missing.length === 0) {
        _cleanupState(stateRec);
        stats.stateRequestsOk += 1;
        const result = {
          ok: true,
          request_id: stateRec.msgId,
          kinds: { ...stateRec.kinds },
          states: stateRec.expectedKinds.map((item) => ({ ...stateRec.kinds[item] })),
        };
        lastResult = {
          type: 'state',
          deviceId,
          requestId: stateRec.msgId,
          kinds: stateRec.expectedKinds.slice(),
          at: nowMs,
        };
        _safeNote('sensitive-data-state-ok', {
          deviceId, msgId: stateRec.msgId, kinds: stateRec.expectedKinds.join(','),
        });
        _emitEvent({ type: 'state', deviceId, result });
        stateRec.resolve(result);
        return result;
      }
      return { ok: true, kind, partial: true, state: { ...entry } };
    }
    return { ok: true, kind, state: { ...entry }, cached: true };
  }

  function handleResult(context, msg) {
    const deviceId = context && context.deviceId ? String(context.deviceId) : '';
    const nowMs = _now();
    stats.resultsReceived += 1;
    if (!msg || typeof msg !== 'object') {
      stats.invalidResults += 1;
      return { ok: false, code: 'VALIDATION_ERROR', reason: 'invalid_frame' };
    }
    const queryId = _pickString(msg.query_id, msg.queryId).trim();
    if (!queryId) {
      stats.invalidResults += 1;
      _sendContextError(context, msg, 'VALIDATION_ERROR',
        '数据结果缺少 query_id：请手机端按协议回传 data:result（含 query_id、kind、items、total）后重试',
        { reason: 'query_id_missing' });
      return { ok: false, code: 'VALIDATION_ERROR', reason: 'query_id_missing' };
    }
    const pending = pendingQueries.get(queryId) || null;
    if (pending && pending.deviceId && deviceId && pending.deviceId !== deviceId) {
      stats.invalidResults += 1;
      _sendContextError(context, msg, 'FORBIDDEN',
        '数据结果来源设备与待决查询不一致（device_mismatch）；结果已丢弃，请用对应设备重新查询',
        { reason: 'device_mismatch' });
      return { ok: false, code: 'FORBIDDEN', reason: 'device_mismatch' };
    }
    const normalizedKind = policy.normalizeKind(msg.kind);
    const kindSupported = policy.isSupportedKind(normalizedKind);
    const effectiveKind = kindSupported ? normalizedKind : (pending ? pending.kind : normalizedKind);
    const permission = policy.normalizePermission(msg.permission);
    let code = typeof msg.code === 'string' ? msg.code.trim() : '';
    const messageText = typeof msg.message === 'string' ? msg.message.trim() : '';
    if (!code && msg.ok === false) code = 'INTERNAL';
    if (!code && permission === 'denied') code = 'DATA_PERMISSION_DENIED';

    if (code) {
      stats.resultErrors += 1;
      if (code === 'DATA_PERMISSION_DENIED') stats.permissionDenied += 1;
      const result = {
        ok: false,
        query_id: queryId,
        kind: effectiveKind,
        code,
        reason: typeof msg.reason === 'string' ? msg.reason : '',
        message: messageText
          || `读取${policy.labelFor(effectiveKind)}失败（${code}）；请检查手机权限与开关后重试`,
        permission,
        items: [],
        total: 0,
        truncated: false,
      };
      if (pending) {
        _cleanupQuery(pending);
        pending.resolve(result);
      } else {
        stats.orphanResults += 1;
      }
      lastError = {
        queryId, deviceId, kind: effectiveKind, code, message: result.message, at: nowMs,
      };
      _safeNote('sensitive-data-result-error', {
        deviceId, queryId, kind: effectiveKind, code,
      });
      _emitEvent({ type: 'error', deviceId, result });
      return result;
    }

    if (!Array.isArray(msg.items)) {
      stats.invalidResults += 1;
      const result = {
        ok: false,
        query_id: queryId,
        kind: effectiveKind,
        code: 'VALIDATION_ERROR',
        reason: 'items_not_array',
        message: '数据结果 items 必须为数组：请手机端按协议回传 data:result 后重试',
      };
      if (pending) {
        _cleanupQuery(pending);
        pending.resolve(result);
      }
      lastError = {
        queryId, deviceId, kind: effectiveKind, code: 'VALIDATION_ERROR', message: result.message, at: nowMs,
      };
      _sendContextError(context, msg, 'VALIDATION_ERROR', result.message, { reason: result.reason });
      return result;
    }
    if (!kindSupported) {
      stats.invalidResults += 1;
      const result = {
        ok: false,
        query_id: queryId,
        kind: normalizedKind || effectiveKind,
        code: 'DATA_KIND_UNSUPPORTED',
        reason: 'kind_unsupported',
        message: `数据结果 kind 不受支持（${msg.kind === undefined ? '' : msg.kind}）：`
          + '仅支持 sms/contacts/calls/calendar；请改用支持的类型后重试',
      };
      if (pending) {
        _cleanupQuery(pending);
        pending.resolve(result);
      }
      lastError = {
        queryId, deviceId, kind: effectiveKind, code: 'DATA_KIND_UNSUPPORTED', message: result.message, at: nowMs,
      };
      _sendContextError(context, msg, 'VALIDATION_ERROR', result.message, { reason: result.reason });
      return result;
    }
    const totalRaw = _parseNonNegativeInt(msg.total);
    if (totalRaw === null) {
      stats.invalidResults += 1;
      const result = {
        ok: false,
        query_id: queryId,
        kind: effectiveKind,
        code: 'VALIDATION_ERROR',
        reason: 'total_invalid',
        message: '数据结果 total 无效：必须是非负整数（total_invalid）；请手机端修正 total 后重试',
      };
      if (pending) {
        _cleanupQuery(pending);
        pending.resolve(result);
      }
      lastError = {
        queryId, deviceId, kind: effectiveKind, code: 'VALIDATION_ERROR', message: result.message, at: nowMs,
      };
      _sendContextError(context, msg, 'VALIDATION_ERROR', result.message, { reason: result.reason });
      return result;
    }

    const items = [];
    let skipped = 0;
    for (const raw of msg.items) {
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        items.push({ ...raw });
      } else {
        skipped += 1;
      }
    }
    let truncated = msg.truncated === true;
    if (items.length > maxResultItems) {
      items.length = maxResultItems;
      truncated = true;
    }
    let total = totalRaw;
    if (total < items.length) total = items.length;
    if (total > items.length) truncated = true;

    const result = {
      ok: true,
      query_id: queryId,
      kind: effectiveKind,
      items,
      total,
      truncated,
      permission: permission === 'unknown' ? 'granted' : permission,
    };
    if (pending) {
      _cleanupQuery(pending);
      stats.resultsOk += 1;
      pending.resolve(result);
    } else {
      stats.orphanResults += 1;
    }
    lastResult = {
      queryId,
      deviceId,
      kind: effectiveKind,
      total,
      truncated,
      permission: result.permission,
      skipped,
      at: nowMs,
    };
    _safeNote('sensitive-data-result-ok', {
      deviceId, queryId, kind: effectiveKind, total, truncated, skipped,
    });
    _emitEvent({ type: 'result', deviceId, result });
    return result;
  }

  function handleFrame(context, msg) {
    if (!msg || typeof msg !== 'object') return false;
    const type = String(msg.type || '');
    if (type !== FRAME_TYPES.DATA_RESULT && type !== FRAME_TYPES.DATA_STATE) return false;
    const deviceId = context && context.deviceId ? String(context.deviceId) : '';
    _touchDevice(deviceId);
    if (!featureEnabled) {
      stats.disabledRejects += 1;
      _sendContextError(context, msg, 'FEATURE_UNSUPPORTED',
        `电脑端未启用敏感数据查询（默认关闭）：请设置环境变量 ${FEATURE_ENV}=1 并重启电脑端服务后重试`,
        { reason: 'feature_disabled' });
      return { ok: false, code: 'FEATURE_UNSUPPORTED' };
    }
    try {
      if (type === FRAME_TYPES.DATA_RESULT) return handleResult(context, msg);
      return _handleStateResult(context, msg, deviceId);
    } catch (err) {
      stats.invalidFrames += 1;
      const detail = String((err && err.message) || err).slice(0, 160);
      _safeNote('sensitive-data-frame-error', {
        deviceId, type: type.slice(0, 32), message: detail,
      });
      _sendContextError(context, msg, 'INTERNAL',
        `处理敏感数据帧失败：${detail.slice(0, 80)}；请重试`);
      return { ok: false, code: 'INTERNAL' };
    }
  }

  function sweepExpired() {
    if (closed) return 0;
    let expired = 0;
    const nowMs = _now();
    for (const rec of Array.from(pendingQueries.values())) {
      if (nowMs - rec.lastActivityAt >= timeoutMs) {
        _expireQuery(rec);
        expired += 1;
      }
    }
    for (const rec of Array.from(pendingClears.values())) {
      if (nowMs - rec.lastActivityAt >= timeoutMs) {
        _expireClear(rec);
        expired += 1;
      }
    }
    for (const rec of Array.from(pendingStates.values())) {
      if (nowMs - rec.lastActivityAt >= timeoutMs) {
        _expireState(rec);
        expired += 1;
      }
    }
    return expired;
  }

  function getSummary() {
    const devices = Array.from(deviceStates.entries()).map(([deviceId, kinds]) => ({
      deviceId,
      kinds: Object.fromEntries(
        Array.from(kinds.entries()).map(([kind, entry]) => [kind, _cloneEntry(entry)]),
      ),
    }));
    return {
      enabled: featureEnabled,
      featureEnabled,
      defaultEnabled: policy.DEFAULT_ENABLED,
      envSwitch: FEATURE_ENV,
      kinds: policy.KINDS.slice(),
      timeoutMs,
      maxPending,
      maxResultItems,
      pending: {
        queries: pendingQueries.size,
        clears: pendingClears.size,
        states: pendingStates.size,
        total: _pendingCount(),
      },
      pendingQueries: pendingQueries.size,
      pendingClears: pendingClears.size,
      pendingStates: pendingStates.size,
      stats: { ...stats },
      lastQuery: lastQuery ? { ...lastQuery } : null,
      lastResult: lastResult ? { ...lastResult } : null,
      lastError: lastError ? { ...lastError } : null,
      devices,
    };
  }

  function close() {
    if (closed) return;
    closed = true;
    const nowMs = _now();
    for (const rec of Array.from(pendingQueries.values())) {
      _cleanupQuery(rec);
      try {
        rec.resolve({
          ok: false,
          query_id: rec.queryId,
          kind: rec.kind,
          code: 'INTERNAL',
          reason: 'closed',
          message: '敏感数据服务已关闭（closed）；请重新启动电脑端服务后重试',
        });
      } catch { /* resolver already gone */ }
    }
    for (const rec of Array.from(pendingClears.values())) {
      _cleanupClear(rec);
      try {
        rec.resolve({
          ok: false,
          kind: rec.kind,
          code: 'DATA_CLEAR_FAILED',
          reason: 'closed',
          message: '敏感数据服务已关闭（closed）；请重新启动电脑端服务后重试',
        });
      } catch { /* ignore */ }
    }
    for (const rec of Array.from(pendingStates.values())) {
      _cleanupState(rec);
      try {
        rec.resolve({
          ok: false,
          request_id: rec.msgId,
          code: 'INTERNAL',
          reason: 'closed',
          message: '敏感数据服务已关闭（closed）；请重新启动电脑端服务后重试',
        });
      } catch { /* ignore */ }
    }
    _safeNote('sensitive-data-closed', { at: nowMs });
  }

  function registerHandlers(router, featureRouterArg) {
    const targets = [];
    const maybeFeature = featureRouterArg && typeof featureRouterArg.registerHandler === 'function'
      ? featureRouterArg : null;
    const maybeRouter = router && typeof router.registerHandler === 'function' ? router : null;
    if (maybeFeature) targets.push(maybeFeature);
    if (maybeRouter && maybeRouter !== maybeFeature) targets.push(maybeRouter);
    if (targets.length === 0) targets.push(featureRouterDefault);
    const handler = (context, msg) => {
      try {
        handleFrame(context, msg);
      } catch (err) {
        try {
          const send = context && typeof context.send === 'function' ? context.send : null;
          if (send) {
            send(featureRouterDefault.errorFrame(
              msg, 'INTERNAL', `处理敏感数据帧失败：${String((err && err.message) || err).slice(0, 80)}；请重试`,
            ));
          }
        } catch { /* socket may be gone */ }
      }
    };
    const types = [FRAME_TYPES.DATA_RESULT, FRAME_TYPES.DATA_STATE];
    for (const target of targets) {
      for (const type of types) target.registerHandler(type, handler);
    }
    return function unregister() {
      for (const target of targets) {
        try {
          if (typeof target.getHandler !== 'function') continue;
          for (const type of types) {
            if (target.getHandler(type) === handler) target.unregisterHandler(type);
          }
        } catch { /* router may already be reset */ }
      }
    };
  }

  function _response(result, okStatus = 200) {
    if (!result || result.ok) return { status: okStatus, body: result || { ok: true } };
    let status = 500;
    switch (result.code) {
      case 'VALIDATION_ERROR':
      case 'DATA_KIND_UNSUPPORTED':
      case 'INVALID_JSON':
        status = 400;
        break;
      case 'FEATURE_UNSUPPORTED':
      case 'DATA_PERMISSION_DENIED':
      case 'FORBIDDEN':
        status = 403;
        break;
      case 'DEVICE_NOT_CONNECTED':
        status = 503;
        break;
      case 'INTERNAL':
      case 'DATA_CLEAR_FAILED':
        status = result.reason === 'timeout' ? 504 : 500;
        break;
      default:
        status = 500;
    }
    return { status, body: result };
  }

  async function adminHandler(req) {
    const safe = req && typeof req === 'object' ? req : {};
    const method = typeof safe.method === 'string' ? safe.method.trim().toUpperCase() : 'GET';
    const pathname = typeof safe.pathname === 'string' ? safe.pathname : '';
    let body = safe.body;
    if (typeof body === 'string') {
      try {
        body = body.trim() ? JSON.parse(body) : {};
      } catch {
        return {
          status: 400,
          body: {
            ok: false,
            code: 'INVALID_JSON',
            reason: 'invalid_json',
            message: '请求体解析失败：body 不是合法 JSON（invalid_json）；请修正请求体后重试',
          },
        };
      }
    }
    if (body === undefined || body === null) body = {};
    if (typeof body !== 'object' || Array.isArray(body)) {
      return {
        status: 400,
        body: {
          ok: false,
          code: 'VALIDATION_ERROR',
          reason: 'body_not_object',
          message: '请求体格式无效：必须是 JSON 对象；请修正后重试',
        },
      };
    }
    const searchParams = safe.searchParams;
    if (pathname === '/data/query') {
      if (method !== 'POST') {
        return {
          status: 405,
          body: {
            ok: false,
            code: 'METHOD_NOT_ALLOWED',
            message: '/data/query 只支持 POST；请改用 POST 发送查询请求后重试',
          },
        };
      }
      const deviceId = _param(searchParams, 'deviceId') || body.deviceId || body.device_id || '';
      const result = await query(deviceId, body);
      return _response(result, 200);
    }
    if (pathname === '/data/clear') {
      if (method !== 'POST') {
        return {
          status: 405,
          body: {
            ok: false,
            code: 'METHOD_NOT_ALLOWED',
            message: '/data/clear 只支持 POST；请改用 POST 发送清除请求后重试',
          },
        };
      }
      const deviceId = _param(searchParams, 'deviceId') || body.deviceId || body.device_id || '';
      const result = await clear(deviceId, body.kind, body.confirm);
      return _response(result, 200);
    }
    if (pathname === '/data/state') {
      if (method !== 'GET') {
        return {
          status: 405,
          body: {
            ok: false,
            code: 'METHOD_NOT_ALLOWED',
            message: '/data/state 只支持 GET；请改用 GET 读取状态后重试',
          },
        };
      }
      const deviceId = _param(searchParams, 'deviceId') || body.deviceId || body.device_id || '';
      const kind = _param(searchParams, 'kind') || body.kind || '';
      const result = await getState(deviceId, kind || undefined);
      return _response(result, 200);
    }
    return {
      status: 404,
      body: {
        ok: false,
        code: 'NOT_FOUND',
        message: `未找到敏感数据路由：${pathname || '(空)'}；可用路由为 POST /data/query、`
          + 'POST /data/clear、GET /data/state',
      },
    };
  }

  return {
    query,
    clear,
    getState,
    handleFrame,
    handleResult,
    handleState: (context, msg) => _handleStateResult(
      context, msg, context && context.deviceId ? String(context.deviceId) : '',
    ),
    registerHandlers,
    adminHandler,
    getSummary,
    sweepExpired,
    close,
    isFeatureEnabled: () => featureEnabled,
  };
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  MAX_PENDING,
  FEATURE_ENV,
  createDeviceSensitiveDataService,
  sensitiveDataPolicy: policy,
};
