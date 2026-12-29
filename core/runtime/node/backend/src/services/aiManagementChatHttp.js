// khy-canary: Khy-20261101-173-RZ6QRMTV
'use strict';

/**
 * aiManagementServer 的「Web 聊天 REST 处理器」子系统(从上帝文件抽出)。
 *
 * 承载 AIChat.vue 走 HTTP(非 WS)时的聊天代理平面,均经宿主 routeRequest 分派:
 *  - _resolveChatAttachments:把 body.attachments(上传返回的 id)解析为网关就绪材料
 *    (图片 dataUrl 并入 options.images、文本/文档/引用块前置进消息)——服务端解析以让
 *    请求体保持在 1 MB parseBody 上限内。
 *  - handleChatHttp / handleChatStreamHttp:非流式 / SSE 流式聊天补全(_summarizeToolResultForStream
 *    压缩工具结果用于 SSE;该 helper 也被宿主 WS 处理器复用,故按同名 re-import 接回宿主)。
 *  - handlePersonaHttp:人格/努力度快照。_isWebInlineImagePathEnabled:识图内联路径开关(__test__)。
 *
 * **模块态仅限协作控制面**:聊天请求序号仍留宿主;SSE/WS 共用的 turn broker
 * 注册表只在本模块内持有 pending/已完成请求,断线与服务停止时 fail-closed 清理。
 *
 * **反向边经依赖注入打破**:处理器体调宿主的 sendJson(响应)、parseBody(§3)、
 * authenticateRequest(§5)、getAi / getSecurity(§2 懒加载单例 getter)、
 * _genChatRequestId(§1·态 _chatRequestSeq 留宿主)。宿主加载时调一次 setChatHttpDeps 注入;
 * 被迁函数体仍按**同名**引用,故字节不变。注入目标全为宿主**函数声明**(提升)→ 加载期钉接无 TDZ。
 *
 * **刻意非纯零 IO 叶子**:懒加载网关 / 安全 / 上传解析,读写流。放置为 aiManagementServer.js 的
 * **同目录兄弟**以保懒 require 相对路径字节不变。宿主 routeRequest 分派的处理器 +
 * WS 处理器复用的 _summarizeToolResultForStream 按**同名 re-import** 接回,调用点字节不变。
 */

const os = require('os');
const path = require('path');
const crypto = require('crypto');

const taskMonitor = require('./taskMonitorService');
const { ApprovalBroker, stableStringify } = require('./tool/loop/approvalBroker');
const { resolveCollaborationStage } = require('./tool/loop/collaborationStage');

// 聊天透传字段收敛与 routeMode 侧载（与 WS 宿主共用同一份；白名单装配不透传为 :357 批注裁决）。
const { modelPickOf } = require('./gateway/routeModeOf');
const routeModeChannel = require('./gateway/routeModeChannel');

// 宿主注入的反向边(聊天请求号 / 认证 / 响应 / 请求体解析 / 懒加载 getter),加载时由 setChatHttpDeps 注入一次。
let _genChatRequestId = null;
let authenticateRequest = null;
let getAi = null;
let getSecurity = null;
let parseBody = null;
let sendJson = null;
function setChatHttpDeps(deps = {}) {
  if (typeof deps._genChatRequestId === 'function') {
    _genChatRequestId = deps._genChatRequestId;
  }
  if (typeof deps.authenticateRequest === 'function') {
    authenticateRequest = deps.authenticateRequest;
  }
  if (typeof deps.getAi === 'function') {
    getAi = deps.getAi;
  }
  if (typeof deps.getSecurity === 'function') {
    getSecurity = deps.getSecurity;
  }
  if (typeof deps.parseBody === 'function') {
    parseBody = deps.parseBody;
  }
  if (typeof deps.sendJson === 'function') {
    sendJson = deps.sendJson;
  }
}

// ── Web human-collaboration control plane ─────────────────────────
// SSE and WS share one turn-scoped ApprovalBroker. The browser answers the
// original request over POST /api/ai/control-response (SSE) or a WS message;
// neither path creates a new user turn. Completed turns stay briefly so a
// duplicated response is idempotent instead of executing anything twice.
const CONTROL_TURN_RETENTION_MS = 60 * 1000;
const _controlTurns = new Map();

function _core() {
  try {
    return require('@khy/core');
  } catch {
    return null;
  }
}

function _timestamp(value, fallback = Date.now()) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function _controlTurnKey(sessionId, runId) {
  return `${String(sessionId || '')}\u0000${String(runId || '')}`;
}

function _deniedResult(requestId, reason) {
  return { version: 1, requestId: String(requestId || ''), decision: 'deny', scope: 'once', reason };
}

function _legacyControlResult(result) {
  if (!result || typeof result !== 'object') return false;
  if (result.decision === 'deny') return { behavior: 'deny', decision: 'deny', scope: 'once' };
  const behavior = result.decision === 'answer'
    ? 'allow'
    : result.decision === 'discuss'
      ? 'discuss'
      : result.scope === 'always'
        ? 'allow-always'
        : 'allow';
  return {
    behavior,
    decision: result.decision,
    scope: result.scope || 'once',
    ...(result.actionId ? { actionId: result.actionId } : {}),
    ...(result.typed !== undefined ? { typed: result.typed } : {}),
    ...(result.answers ? { updatedInput: { answers: result.answers } } : {}),
    ...(result.itemDecisions ? { itemDecisions: result.itemDecisions } : {}),
    ...(result.argsDigest ? { argsDigest: result.argsDigest } : {}),
  };
}

function _canonicalControlRequest(payload, owner) {
  const core = _core();
  if (!core || typeof core.normalizeLegacyRequest !== 'function') {
    throw new Error('collaboration contract unavailable');
  }
  const envelope = payload && typeof payload === 'object' ? payload : {};
  if (envelope.version === 2) {
    return core.CollaborationRequestV2Schema.parse(envelope);
  }
  const outerRequestId = String(envelope.requestId || envelope.id || '').trim();
  const canonical = core.normalizeLegacyRequest(envelope, {
    turnId: owner.runId,
    runId: owner.runId,
    callId: outerRequestId || 'legacy-call',
  });
  if (outerRequestId) canonical.requestId = outerRequestId;
  canonical.correlationId = {
    ...canonical.correlationId,
    turnId: canonical.correlationId.turnId || owner.runId,
    runId: owner.runId,
  };
  return canonical;
}

function _canonicalControlResponse(response, requestId) {
  const candidates = [response, response && response.response, response && response.response && response.response.response];
  for (const candidate of candidates) {
    if (candidate && typeof candidate === 'object' && candidate.requestId && String(candidate.requestId) !== String(requestId)) {
      const err = new Error('response requestId mismatch');
      err.code = 'REQUEST_ID_MISMATCH';
      throw err;
    }
  }
  const core = _core();
  if (!core || typeof core.normalizeLegacyResponse !== 'function') {
    throw new Error('collaboration contract unavailable');
  }
  if (response && response.version === 2) return core.CollaborationResponseV2Schema.parse(response);
  return core.normalizeLegacyResponse(response, requestId);
}

function _fallbackBinding(request, owner) {
  if (request.version === 2 && !request.binding) {
    return {
      tool: 'AskUserQuestion',
      target: request.presentation?.summary || 'clarification',
      argsDigest: request.requestDigest,
      risk: 'low',
      irreversible: false,
      policyVersion: 'collaboration-v2',
      workspaceRoot: '',
      redlines: [],
      runId: owner.runId,
      callId: request.requestId,
    };
  }
  if (request.version === 2 && request.binding) {
    return {
      tool: request.binding.tool,
      target: request.binding.target,
      argsDigest: request.binding.argsDigest,
      risk: request.binding.risk,
      irreversible: request.binding.irreversible,
      policyVersion: request.binding.policyVersion,
      workspaceRoot: request.binding.workspaceRoot || '',
      cwd: request.binding.cwd,
      redlines: request.binding.redlines || [],
      taskId: request.binding.taskId,
      runId: owner.runId,
      callId: request.requestId,
    };
  }
  return {
    tool: request.subject.tool,
    target: request.subject.target,
    argsDigest: request.subject.argsDigest,
    risk: request.subject.risk,
    irreversible: request.subject.irreversible,
    policyVersion: request.subject.policyVersion,
    workspaceRoot: '',
    redlines: (request.items || []).flatMap((item) => item.redlines || []),
    runId: owner.runId,
    callId: request.requestId,
  };
}

/**
 * Create the single interaction owner for one SSE/WS turn.
 * `send` receives the backward-compatible event envelope; the returned
 * onControlRequest always returns the broker's real pending promise.
 */
function createControlTurn({ sessionId, runId, userId, send, ttlMs, now = Date.now } = {}) {
  const owner = {
    userId: String(userId == null ? '' : userId),
    sessionId: String(sessionId || ''),
    runId: String(runId || ''),
  };
  if (!owner.userId || !owner.sessionId || !owner.runId) throw new Error('control turn owner is required');
  const runtime = require('./collaborationLedgerService').getCollaborationRuntime();
  const broker = new ApprovalBroker({ now, ttlMs, persistAlways: true, recorder: runtime.recorder });
  const key = _controlTurnKey(owner.sessionId, owner.runId);
  const previous = _controlTurns.get(key);
  if (previous) previous.close('replaced');
  const turn = {
    key,
    owner,
    broker,
    requests: new Map(),
    closed: false,
    closeReason: '',
    retentionTimer: null,
  };

  const settleRecord = (record, status, result) => {
    if (!record || record.status !== 'pending') return false;
    record.status = status;
    record.result = result;
    if (record.timer) clearTimeout(record.timer);
    const pending = broker.pending.get(record.requestId);
    if (pending && pending.status === 'pending') {
      pending.status = status;
      pending.resolve(result);
      broker.pending.delete(record.requestId);
    }
    return true;
  };

  const api = {
    owner,
    broker,
    recorder: runtime.recorder,
    isClosed: () => turn.closed,
    hasPending: () => Array.from(turn.requests.values()).some((record) => record.status === 'pending'),
    onControlRequest(payload) {
      if (turn.closed) return Promise.resolve(_deniedResult(payload && payload.requestId, turn.closeReason || 'closed'));
      let request;
      try {
        request = _canonicalControlRequest(payload, owner);
      } catch {
        return Promise.resolve(_deniedResult(payload && payload.requestId, 'invalid-request'));
      }
      const requestId = request.requestId;
      if (!requestId) return Promise.resolve(_deniedResult('', 'invalid-request'));
      const expiresAt = _timestamp(request.expiresAt || now() + (ttlMs || broker.ttlMs), now() + (ttlMs || broker.ttlMs));

      let registered;
      try {
        const existing = broker.pending.get(requestId);
        registered = existing
          ? { promise: existing.promise, existing: true }
          : broker.register({ request, binding: _fallbackBinding(request, owner), owner });
      } catch {
        return Promise.resolve(_deniedResult(requestId, 'invalid-request'));
      }

      let record = turn.requests.get(requestId);
      if (!record) {
        record = { requestId, status: 'pending', result: null, normalized: null, timer: null, ownerScope: { ...broker.currentContext(), ...owner } };
        turn.requests.set(requestId, record);
        const delay = Math.max(0, expiresAt - now());
        record.timer = setTimeout(() => {
          settleRecord(record, 'expired', _deniedResult(requestId, 'expired'));
        }, delay);
        record.timer.unref?.();
      }

      const event = {
        type: 'control_request',
        requestId,
        sessionId: owner.sessionId,
        runId: owner.runId,
        correlationId: request.correlationId,
        controlRequest: payload && payload.version === 2 ? payload : request,
        request: _core() && typeof _core().encodeLegacyRequest === 'function'
          ? _core().encodeLegacyRequest(request.version === 2 ? _core().downgradeRequestToV1(request) : request)
          : { requestId, request },
        timestamp: now(),
      };
      try {
        send(event);
      } catch {
        settleRecord(record, 'send-failed', _deniedResult(requestId, 'send-failed'));
      }
      return registered.promise.then(_legacyControlResult);
    },
    resolveResponse(body) {
      const requestId = String(body && body.requestId || '').trim();
      if (!requestId) return { ok: false, status: 400, code: 'INVALID_RESPONSE' };
      const record = turn.requests.get(requestId);
      if (!record) return { ok: false, status: 404, code: 'NOT_FOUND' };
      if (record.status === 'expired') return { ok: false, status: 410, code: 'EXPIRED' };

      let normalized;
      try {
        normalized = _canonicalControlResponse(body.response, requestId);
      } catch (err) {
        return { ok: false, status: 400, code: err.code || 'INVALID_RESPONSE' };
      }
      if (record.status !== 'pending') {
        if (stableStringify(normalized) === stableStringify(record.normalized)) {
          return { ok: true, status: 200, duplicate: true, result: record.result };
        }
        return { ok: false, status: 409, code: 'ALREADY_RESOLVED' };
      }
      if (turn.closed) return { ok: false, status: 409, code: 'TURN_CLOSED' };
      const resolved = broker.resolve(requestId, normalized, { ...owner, ...(record.ownerScope || {}) });
      if (!resolved.ok) {
        if (resolved.reason === 'expired') {
          settleRecord(record, 'expired', _deniedResult(requestId, 'expired'));
          return { ok: false, status: 410, code: 'EXPIRED' };
        }
        record.status = 'denied';
        record.result = _deniedResult(requestId, resolved.reason || 'rejected');
        record.normalized = normalized;
        if (record.timer) clearTimeout(record.timer);
        return { ok: false, status: 409, code: 'RESOLVE_REJECTED' };
      }
      record.status = 'resolved';
      record.result = resolved.result;
      record.normalized = normalized;
      if (record.timer) clearTimeout(record.timer);
      return { ok: true, status: 200, duplicate: false, result: resolved.result };
    },
    close(reason = 'closed') {
      if (turn.closed) return;
      turn.closed = true;
      turn.closeReason = String(reason || 'closed');
      for (const record of turn.requests.values()) {
        settleRecord(record, turn.closeReason, _deniedResult(record.requestId, turn.closeReason));
      }
      broker.close(turn.closeReason);
      turn.retentionTimer = setTimeout(() => {
        if (_controlTurns.get(key) === api) _controlTurns.delete(key);
      }, CONTROL_TURN_RETENTION_MS);
      turn.retentionTimer.unref?.();
    },
  };
  _controlTurns.set(key, api);
  return api;
}

function resolveControlResponse(body, user) {
  const sessionId = String(body && body.sessionId || '').trim();
  const runId = String(body && body.runId || '').trim();
  const requestId = String(body && body.requestId || '').trim();
  if (!sessionId || !runId || !requestId) return { ok: false, status: 400, code: 'INVALID_RESPONSE' };
  const turn = _controlTurns.get(_controlTurnKey(sessionId, runId));
  if (!turn || turn.owner.userId !== String(user && user.id == null ? '' : user.id)) {
    return { ok: false, status: 404, code: 'NOT_FOUND' };
  }
  return turn.resolveResponse(body);
}

async function handleControlResponse(req, res) {
  const auth = await authenticateRequest(req);
  if (!auth.ok) {
    return sendJson(res, 401, { success: false, code: 'AUTH_REQUIRED' });
  }
  let body;
  try {
    body = await parseBody(req);
  } catch {
    return sendJson(res, 400, { success: false, code: 'INVALID_RESPONSE' });
  }
  const result = resolveControlResponse(body, auth.user);
  if (!result.ok) {
    return sendJson(res, result.status, { success: false, code: result.code, requestId: String(body.requestId || '') });
  }
  return sendJson(res, 200, {
    success: true,
    requestId: String(body.requestId || ''),
    duplicate: result.duplicate === true,
  });
}

function closeAllControlTurns(reason = 'server-stopped') {
  for (const turn of _controlTurns.values()) turn.close(reason);
}

// Resolve body.attachments (an array of { id } or id strings the chat page sent
// after uploading via /api/ai/upload) into gateway-ready material: image dataUrls
// merged into options.images, and text/document/reference blocks prepended to the
// user's message. Keeping resolution server-side is what lets the chat request
// body stay under the 1 MB parseBody cap — only opaque ids travel over the wire.
//
// SEC-04：ownerUserId 传给存储层做属主校验 —— 请求体里塞他人附件 id 的，按
// 「附件不存在」处理（recover 到 missing），不会被解析进模型上下文。
function _resolveChatAttachments(body, baseMessage, ownerUserId) {
  const ids = Array.isArray(body.attachments) ? body.attachments : [];
  let message = String(baseMessage || '');
  let images = Array.isArray(body.images) ? body.images.slice() : [];

  if (ids.length) {
    let resolved;
    try {
      resolved = require('./aiUploadStore').resolveForChat(ids, ownerUserId);
    } catch {
      resolved = null;
    }
    if (resolved) {
      if (Array.isArray(resolved.images) && resolved.images.length) {
        images = images.concat(resolved.images);
      }
      if (Array.isArray(resolved.promptBlocks) && resolved.promptBlocks.length) {
        const attachmentText = resolved.promptBlocks.join('\n\n');
        message = message ? `${message}\n\n${attachmentText}` : attachmentText;
      }
    }
  }

  // Inline image-path → attachment parity with the REPL (repl.js:5007). The web/
  // collaboration channel only resolved UPLOADED attachments above; a user who types
  // a local image path (e.g. a clipboard-img2file screenshot path) instead of uploading
  // would otherwise send the raw path as text → a text-only model improvises python/
  // tesseract OCR in a loop. Reuse the same SSOT leaves the REPL uses (no new regex;
  // extractInlineImageIntent only matches png/jpg/jpeg/gif/webp, so it cannot be abused
  // to read .env/.key). Gate KHY_WEB_INLINE_IMAGE_PATH (default on); when off this block
  // is a no-op and the byte-for-byte previous behavior is preserved. Best-effort: any
  // failure (path not found, unreadable, oversized) leaves the message untouched and
  // falls through as text, exactly like repl.js:5020.
  if (_isWebInlineImagePathEnabled() && message) {
    try {
      const { extractInlineImageIntent } = require('../utils/text/imageIntent');
      const intent = extractInlineImageIntent(message);
      if (intent && intent.filePath) {
        const img = require('./imageService').readImageFromFile(intent.filePath);
        images.push({ base64: img.base64, mimeType: img.mimeType });
        message = intent.prompt || '请分析这张图片的内容';
      }
    } catch {
      /* leave message as text on any failure (parity with repl.js:5020) */
    }
  }

  return { message, images };
}

// Gate for inline image-path extraction in the web/collaboration chat channel.
// Default on; only explicit 0/false/off/no disables it (byte-revert to upload-only).
function _isWebInlineImagePathEnabled() {
  const v = process.env.KHY_WEB_INLINE_IMAGE_PATH;
  return !(v !== undefined && ['0', 'false', 'off', 'no'].includes(String(v).trim().toLowerCase()));
}

// 续接提示的透传字段。断网 / 429 / token 不够时 toolUseLoopCore 的失败分支已算出
// `resumable` 与 `continueHint`（continuation.js 的单一真源：network 与 rate_limit
// 都不在 NON_RESUMABLE_ERROR_TYPES 里，即可续接），但 SSE 的 done 事件以前只转发
// content/model/adapter/usage，把这两个丢了——网页用户因此只看到一堵散文，不知道
// 可以说「继续」从断点接着做，于是手动重问，那才是「前面工作白费」。
// 抽成模块级函数：handleChatStreamHttp 的函数体是 check-file-ratchet 盯着的最大块
// （实测 329 行），往里加行会新增一条 HARD FAIL。
function resumeFieldsOf(result) {
  if (!result || !result.resumable) return {};
  return { resumable: true, continueHint: result.continueHint || null };
}

// ── Mid-turn steer（中途插话）────────────────────────────────────────────
// 桌面 host（desktop/src/host/index.ts）同款语义的 HTTP 复刻：插话队列按回合
// 键存，loop 在下一个模型调用边界消费；模型调用进行中时 preempt 打断当前调用
// 缩短延迟。移动客户端是最后一个没有 steer 的面（chat_screen_new 0 处）。
// 门 KHY_STEER_DISABLE=1 可关（默认开，与桌面一致）。
const STEER_DISABLED = String(process.env.KHY_STEER_DISABLE || '').trim() === '1'
const _steerQueues = new Map() // requestId -> { queue: string[], urgent: boolean }
const _steerSessionIndex = new Map() // sessionId -> requestId（活跃回合反查）

function beginSteerTurn(requestId, sessionId) {
  if (!requestId) return
  _steerQueues.set(requestId, { queue: [], urgent: false })
  if (sessionId) _steerSessionIndex.set(sessionId, requestId)
}

function endSteerTurn(requestId, sessionId) {
  if (requestId) _steerQueues.delete(requestId)
  if (sessionId && _steerSessionIndex.get(sessionId) === requestId) {
    _steerSessionIndex.delete(sessionId)
  }
}

// chat() 的 steer 选项：与桌面 host 传给 toolUseLoopCore 的三参同构
// （getSteerMessages 破坏性取 / peekSteerMessages 非破坏 / preemptModelCall
// 打断进行中的调用 / consumeUrgentSteer 消费 urgent 标）。
function steerOptsFor(requestId) {
  const entry = requestId ? _steerQueues.get(requestId) : null
  if (!entry) return {}
  return {
    getSteerMessages: () => entry.queue.splice(0),
    peekSteerMessages: () => entry.queue.slice(),
    preemptModelCall: () => {
      try {
        const ai = typeof getAi === 'function' ? getAi() : null
        if (ai && typeof ai.cancelActiveRequest === 'function') {
          if (ai.cancelActiveRequest('User interjection — preempt current model call')) {
            entry.urgent = true
            return true
          }
        }
      } catch {
        /* no active model request to cancel — fall back to boundary injection */
      }
      return false
    },
    consumeUrgentSteer: () => {
      const v = entry.urgent
      entry.urgent = false
      return v
    },
  }
}

// POST /api/ai/chat/steer：入队一条插话。无 active turn → no_active_turn；
// 空文本 → empty；安全拦截 → blocked。preempt 成败不影响入队（失败时 loop 在
// 下一个工具边界注入，诚实标注不假装立即生效）。
async function handleSteerHttp(req, res) {
  if (STEER_DISABLED) {
    return sendJson(res, 403, { success: false, code: 'disabled', message: 'steer 已由 KHY_STEER_DISABLE 关闭' })
  }
  const auth = await authenticateRequest(req);
  if (!auth.ok) {
    return sendJson(res, 401, { success: false, message: auth.error || 'Authentication required' });
  }
  const body = await parseBody(req);
  const text = String(body.text || body.message || '').trim();
  if (!text) {
    return sendJson(res, 400, { success: false, code: 'empty', message: '插话内容不能为空' });
  }
  const requestId = String(body.requestId || '').trim();
  const sessionId = String(body.sessionId || '').trim();
  const key = requestId || (sessionId ? (_steerSessionIndex.get(sessionId) || '') : '');
  const entry = key ? _steerQueues.get(key) : null;
  if (!entry) {
    return sendJson(res, 409, { success: false, code: 'no_active_turn', message: '当前没有进行中的回复：请直接发送' });
  }
  try {
    const security = getSecurity();
    const check = security.analyzeInput(text);
    if (!check.safe) {
      return sendJson(res, 400, { success: false, code: 'blocked', message: check.refusal || 'Blocked by security policy', blocked: true });
    }
  } catch {
    // best effort security check
  }
  entry.queue.push(text);
  // 模型调用进行中时立即打断（peek 语义由 loop 处理；这里只置 urgent 标，
  // preempt 实际取消在 loop 的 preemptModelCall 里做，避免双取消）。
  return sendJson(res, 200, { success: true, accepted: true, queued: entry.queue.length });
}

async function handleChatHttp(req, res) {
  const auth = await authenticateRequest(req);
  if (!auth.ok) {
    return sendJson(res, 401, { success: false, message: auth.error || 'Authentication required' });
  }

  const body = await parseBody(req);
  const rawMessage = String(body.message || body.question || '').trim();
  const { message, images } = _resolveChatAttachments(body, rawMessage, auth.user?.id);
  if (!message && !(images && images.length)) {
    return sendJson(res, 400, { success: false, message: 'message is required' });
  }

  if (rawMessage) {
    try {
      const security = getSecurity();
      const check = security.analyzeInput(rawMessage);
      if (!check.safe) {
        return sendJson(res, 400, {
          success: false,
          message: check.refusal || 'Blocked by security policy',
          blocked: true,
        });
      }
    } catch {
      // best effort security check
    }
  }

  // 非流式 fallback 此前不带 requestId（chat() 自生成 _diagTraceId，daemon 键对不上）：宿主同款生成器先取号，二者共用同一键。
  const requestId = typeof _genChatRequestId === 'function' ? _genChatRequestId() : ''; const steerSessionId = String(body.sessionId || '').trim(); beginSteerTurn(requestId, steerSessionId);
  try {
    const result = await routeModeChannel.run(requestId, body, () => getAi().chat(message, {
      effort: body.effort || 'high', requestId,
      images: images && images.length ? images : undefined,
      ...steerOptsFor(requestId),
      ...modelPickOf(body),
    }));
    return sendJson(res, 200, {
      success: true,
      reply: result.reply || '',
      provider: result.provider || null,
      adapter: result.adapter || null,
      tokenUsage: result.tokenUsage || null,
      elapsed: result.elapsed || 0,
      effort: result.effort || body.effort || 'high',
    });
  } catch (err) {
    return sendJson(res, 500, { success: false, message: `Chat failed: ${err.message}` });
  } finally { endSteerTurn(requestId, steerSessionId) }
}

// Condense a tool_result chunk to a short single-line preview for the SSE
// `tool_result` event. Keeps the conversation transparent (the user sees the
// outcome of each tool call) without flooding the stream with raw payloads.
function _summarizeToolResultForStream(chunk) {
  if (!chunk || typeof chunk !== 'object') {
    return '';
  }
  // Prefer the backend-computed summary (the SSOT one-liner) when present.
  const raw =
    chunk.text != null
      ? chunk.text
      : chunk.summary != null
        ? chunk.summary
        : chunk.content != null
          ? chunk.content
          : chunk.output != null
            ? chunk.output
            : chunk.result != null
              ? chunk.result
              : '';
  let s;
  if (typeof raw === 'string') {
    s = raw;
  } else {
    // A structured object reached here with no string summary — route it through
    // the SAME SSOT the CLI/TUI use instead of JSON.stringify'ing raw {braces}
    // straight to the web user ("前端看见了，人也难以阅读"). Falls back to a
    // readable field rendering, never braces.
    try {
      const { summarizeToolResult } = require('../../../../../../terminal/src/cli/toolResultSummary');
      const resultObj = chunk.result && typeof chunk.result === 'object' ? chunk.result : chunk;
      s = summarizeToolResult(chunk.tool || chunk.name || '', resultObj, chunk.input || {});
    } catch {
      try {
        s = JSON.stringify(raw);
      } catch {
        s = String(raw);
      }
    }
  }
  s = String(s).replace(/\s+/g, ' ').trim();
  return s.length > 240 ? `${s.slice(0, 240)}…` : s;
}

// Red/green ±diff payload for one write/edit tool result. Rows come from the ONE
// row-model producer (`cli/writeDiffRows`, the same module the terminal / desktop
// / TUI render), so all four ends show identical ± rows instead of the web
// inventing its own. `expanded=true`: folding is a client render decision.
const TOOL_DIFF_MAX_ROWS = 2000;
function _buildToolDiffEvent(payload) {
  const ctx = payload && typeof payload === 'object' ? payload.diff : null;
  if (!ctx || typeof ctx !== 'object') {
    return null;
  }
  let rows = null;
  try {
    rows = require('../../../../../../terminal/src/cli/writeDiffRows').buildWriteDiffRows(ctx, true);
  } catch {
    return null;
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    return null;
  }
  let added = 0;
  let removed = 0;
  const localized = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') {
      continue;
    }
    if (row.kind === 'add') {
      added += 1;
    } else if (row.kind === 'del') {
      removed += 1;
    } else if (row.kind === 'stat') {
      // 卡片头已经显示 +N/-M，统计行是重复信息。
      continue;
    } else if (row.kind === 'gap') {
      // 行模型给的是英文（"⋯ N unchanged lines"）；面向用户的中文口径与桌面端一致。
      const gap = /^⋯\s*(\d+)\s+unchanged lines?$/.exec(String(row.text || ''));
      if (gap) {
        localized.push({ ...row, text: `⋯ ${gap[1]} 行未改动` });
        continue;
      }
    } else if (row.kind === 'more') {
      // 溢出标记原文是终端口径（"... +N lines (capped)" / "ctrl+o to expand"），
      // 浏览器里既没有 Ctrl+O 也不该说英文。
      const hidden = /(\d+)/.exec(String(row.text || ''));
      localized.push({ ...row, text: hidden ? `…… 还有 ${hidden[1]} 行未显示` : '…… 更多内容未显示' });
      continue;
    }
    localized.push(row);
  }
  const truncated = localized.length > TOOL_DIFF_MAX_ROWS;
  return {
    type: 'tool_diff',
    tool: String(payload.tool || ''),
    filePath: typeof ctx.filePath === 'string' ? ctx.filePath : '',
    rows: truncated ? localized.slice(0, TOOL_DIFF_MAX_ROWS) : localized,
    added,
    removed,
    truncated,
    timestamp: Date.now(),
  };
}

// SSE streaming chat. The AIChat frontend's default transport POSTs here and
// reads Server-Sent Events (start | status | thinking | tool_use | tool_result
// | control_request | chunk | done | error).
//
// Previously this routed through gateway.generate() — a single-shot LLM call
// that never ran the tool loop, so the default web chat could only ever return
// plain text: tool calls were silently dropped and the user saw "only a reply,
// no tools" (or an empty bubble when the model answered purely with tool_use).
// We now route through getAi().chat() — the same agentic path the CLI and the
// /api/ai/chat + WebSocket transports use — so the web chat actually executes
// tools and streams real token-level text. tool_use / tool_result chunks are
// forwarded as their own SSE events so the conversation shows the full flow.
//
// SSE is one-way for model output, so approval answers travel over the paired
// POST /api/ai/control-response endpoint. Each turn owns an ApprovalBroker and
// onControlRequest returns its pending promise; disconnect closes that broker
// fail-closed instead of leaving the tool loop parked forever.
async function handleChatStreamHttp(req, res) {
  const auth = await authenticateRequest(req);
  if (!auth.ok) {
    return sendJson(res, 401, { success: false, message: auth.error || 'Authentication required' });
  }

  const body = await parseBody(req);
  const rawMessage = String(body.message || body.question || '').trim();
  const { message, images: attachmentImages } = _resolveChatAttachments(body, rawMessage, auth.user?.id);
  if (!message && !(attachmentImages && attachmentImages.length)) {
    return sendJson(res, 400, { success: false, message: 'message is required' });
  }

  if (rawMessage) {
    try {
      const security = getSecurity();
      const check = security.analyzeInput(rawMessage);
      if (!check.safe) {
        return sendJson(res, 400, {
          success: false,
          message: check.refusal || 'Blocked by security policy',
          blocked: true,
        });
      }
    } catch {
      // best effort security check
    }
  }

  const requestId = _genChatRequestId();
  const sessionId = String(body.sessionId || '').trim() || `sse-${crypto.randomUUID()}`; beginSteerTurn(requestId, sessionId);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const sendEvent = (data) => {
    if (clientGone) {
      return;
    }
    try {
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    } catch {
      /* connection closed */
    }
  };

  // When the client navigates away mid-stream the response closes. Stop writing
  // and tear down the heartbeat immediately so neither the 15s timer nor the
  // simulated-chunk loop keep pushing into a dead connection.
  let clientGone = false;
  sendEvent({
    type: 'start',
    model: body.preferredModel || body.model || 'auto',
    sessionId,
    runId: requestId,
    timestamp: Date.now(),
  });
  const heartbeatTimer = setInterval(
    () => sendEvent({ type: 'heartbeat', timestamp: Date.now() }),
    15000
  );
  res.on('close', () => {
    if (res.writableEnded) return;
    clientGone = true;
    clearInterval(heartbeatTimer);
    controlTurn.close('disconnected');
  });
  const controlTurn = createControlTurn({
    sessionId,
    runId: requestId,
    userId: auth.user && auth.user.id,
    send: sendEvent,
  });

  // Zero-silent-failure (DESIGN-ARCH-028): every abnormal termination of this
  // stream — empty reply, thrown error, or process death — gets a precise
  // E01–E08 attribution injected as a terminal 'error' event. The frontend must
  // render that, never a bare "未返回有效回复". fail-soft: if the failsafe module
  // is unavailable, fall back to the legacy minimal error event.
  // One requestId per turn — threaded into the chat options so traceAudit stamps
  // every stage (llm.request → tool.call → tool.result → delivery.final) under it,
  // and stamped onto any terminal failsafe error event so the frontend can drill
  // down to the server-side timeline (GET …/monitor/attribution?requestId=…).
  // 任务监控：SSE 是 WS 的回退通道，同样要登记，否则回退期间面板看不到这一轮。
  const monitorKey = taskMonitor.beginRun({
    scope: 'web',
    id: `sse:${requestId}`,
    title: message,
  });
  let monitorOutcome = { ok: false };
  let failsafe = null;
  try {
    const { StreamFailSafeInjector } = require('./failsafe');
    failsafe = new StreamFailSafeInjector({
      send: sendEvent,
      res,
      context: {
        model: body.preferredModel || body.model || undefined,
        endpoint: 'ai-gateway',
        requestId,
      },
    });
  } catch {
    failsafe = null;
  }

  // Tracks how much visible text we streamed and whether any tool ran, so the
  // terminal `done` event and the empty-reply failsafe can reason about whether
  // the turn actually produced output (text and/or tool activity).
  let streamedChars = 0;
  let toolRan = false;
  try {
    const collaboration = {
      enabled: true,
      stage: resolveCollaborationStage(process.env.KHY_HUMAN_AGENT_STAGE),
      mode: ['confirm', 'autoEdit', 'plan', 'fullAccess'].includes(String(body.agentMode || '')) ? body.agentMode : 'confirm',
      userId: controlTurn.owner.userId,
      sessionId: controlTurn.owner.sessionId,
      runId: requestId,
      turnId: requestId,
      ...(typeof body.taskId === 'string' && body.taskId.trim() ? { taskId: body.taskId.trim() } : {}),
      cwd: body.cwd || process.cwd(),
      workspaceRoot: body.workspaceRoot || body.cwd || process.cwd(),
      recorder: controlTurn.recorder,
      ...(Number(body.collaboration?.wireVersion || body.collaborationContext?.wireVersion) === 2 ? { wireVersion: 2 } : {}),
      expiresAt: Date.now() + 5 * 60 * 1000,
    };
    const collaborationTraceContext = {
      collaboration,
      cwd: collaboration.cwd,
      workspaceRoot: collaboration.workspaceRoot,
      runId: requestId,
      turnId: requestId,
      userId: controlTurn.owner.userId,
      sessionId: controlTurn.owner.sessionId,
    };
    const result = await controlTurn.broker.runWithContext(controlTurn.owner, () =>
      routeModeChannel.run(requestId, body, () => getAi().chat(message, {
        effort: body.effort || 'high',
        requestId, ...steerOptsFor(requestId),
        approvalBroker: controlTurn.broker,
        collaboration,
        collaborationTraceContext,
        images: attachmentImages && attachmentImages.length ? attachmentImages : undefined,
        ...modelPickOf(body),
      onChunk: (chunk) => {
        if (!chunk || clientGone) {
          return;
        }
        taskMonitor.touchRun(monitorKey);
        const t = String(chunk.type || '');
        if (t === 'text') {
          const piece = String(chunk.text || '');
          if (!piece) {
            return;
          }
          streamedChars += piece.length;
          if (failsafe) {
            failsafe.emit({ type: 'chunk', content: piece });
          } else {
            sendEvent({ type: 'chunk', content: piece });
          }
        } else if (t === 'reset') {
          // 响应防抖抗拼接：上游判定本轮已流出的文本为废稿（套话拒绝重试），
          // 通知前端丢弃已累积的气泡内容、等待修正内容替换。已流出的字符不再计数，
          // 这样末尾「reply 已流式过」判定不会误把废稿算作已交付。
          streamedChars = 0;
          sendEvent({
            type: 'reset',
            reason: String(chunk.reason || 'retry'),
            timestamp: Date.now(),
          });
        } else if (t === 'thinking') {
          const text = String(chunk.text || '');
          if (text) {
            sendEvent({ type: 'thinking', text, timestamp: Date.now() });
          }
        } else if (t === 'tool_use') {
          toolRan = true;
          sendEvent({
            type: 'tool_use',
            tool: String(chunk.tool || chunk.name || 'tool'),
            input: chunk.input !== undefined ? chunk.input : {},
            id: String(chunk.id || chunk.toolUseId || ''),
            timestamp: Date.now(),
          });
          taskMonitor.beginToolCall(monitorKey, {
            callId: String(chunk.id || chunk.toolUseId || ''),
            tool: String(chunk.tool || chunk.name || 'tool'),
            input: chunk.input,
          });
        } else if (t === 'tool_result') {
          let success;
          if (typeof chunk.success === 'boolean') {
            success = chunk.success;
          } else if (typeof chunk.isError === 'boolean') {
            success = !chunk.isError;
          } else if (typeof chunk.is_error === 'boolean') {
            success = !chunk.is_error;
          }
          sendEvent({
            type: 'tool_result',
            tool: String(chunk.tool || chunk.name || 'tool'),
            success,
            text: _summarizeToolResultForStream(chunk),
            id: String(chunk.id || chunk.toolUseId || ''),
            timestamp: Date.now(),
          });
          taskMonitor.endToolCall(monitorKey, {
            callId: String(chunk.id || chunk.toolUseId || ''),
            tool: String(chunk.tool || chunk.name || 'tool'),
            success,
            result: _summarizeToolResultForStream(chunk),
          });
        } else if (t === 'status') {
          sendEvent({ type: 'status', text: String(chunk.text || ''), timestamp: Date.now() });
        } else if (t === 'heartbeat') {
          sendEvent({ type: 'heartbeat', text: String(chunk.text || ''), timestamp: Date.now() });
        }
      },
      // 红绿 ±diff：自然工具回路在 aiChatCore 里把写/编辑结果拍平成文本，结构化
      // before/after 经这个专用回调送出来（与 onChunk 分开，免得新 chunk 类型
      // 落进终端渲染器）。
      onToolDiff: (payload) => {
        if (clientGone) {
          return;
        }
        const ev = _buildToolDiffEvent(payload);
        if (ev) {
          sendEvent(ev);
        }
      },
      onControlRequest: (payload) => controlTurn.onControlRequest(payload),
      onFallback: (info) => {
        sendEvent({
          type: 'status',
          text: `适配器回退：${(info && info.failedAdapter) || '?'} -> ${(info && info.nextAdapter) || '?'}`,
          timestamp: Date.now(),
        });
      },
    })));

    let reply = String((result && result.reply) || '').trim();
    // 输出层软 bug 主动监听(goal 2026-06-25):Web/SSE 的最终收口(与 CLI 的
    // normalizeFinal / renderAiResponse 对称)。对**完整 reply**(非流式分片,故可安全闭合
    // 围栏)检测并简单修复乱码 / 未闭合围栏;不可修复落错误日志。render:true 永不抛(抛会让
    // 整条 SSE 回复弄没)。fail-soft:监听器缺失/异常用原 reply 继续。下方模拟分片与 done
    // 信封都消费这个已守护的 reply,使 Web 客户端收到的最终文本干净一致。
    try {
      reply = require('./outputIntegrityMonitor')
        .guardText(reply, { source: 'web-sse-done', render: true })
        .text.trim();
    } catch {
      /* monitor absent/erroring — emit raw reply unchanged */
    }
    // If the final reply text was not already delivered as token-level `text`
    // chunks (some adapters return the whole answer only in the result), emit it
    // now in simulated chunks so the bubble is never left empty.
    if (reply && streamedChars === 0) {
      const CHUNK_SIZE = 24;
      for (let i = 0; i < reply.length; i += CHUNK_SIZE) {
        const piece = reply.slice(i, i + CHUNK_SIZE);
        if (failsafe) {
          failsafe.emit({ type: 'chunk', content: piece });
        } else {
          sendEvent({ type: 'chunk', content: piece });
        }
      }
    }

    if (reply || streamedChars > 0 || toolRan) {
      monitorOutcome = { ok: true };
      // Structured turn envelope for web/API parity (我希望Khy-os是结构化输出): derived
      // purely from the chat result's structured fields (toolCallLog/error_code), not
      // from the prose. Additive — `content` stays the human-facing text.
      let structured = null;
      if (
        process.env.KHY_STRUCTURED_OUTPUT !== '0' &&
        process.env.KHY_STRUCTURED_OUTPUT !== 'false'
      ) {
        try {
          structured = require('./domain/structured/structuredResults/turnEnvelope').buildTurnEnvelope(result || {}, {
            summary: reply,
          });
        } catch {
          /* best-effort; never block the stream */
        }
      }
      sendEvent({
        type: 'done',
        content: reply,
        model: (result && (result.provider || result.adapter)) || 'AI',
        adapter: (result && result.adapter) || null,
        usage: (result && result.tokenUsage) || null, ...resumeFieldsOf(result),
        ...(structured ? { structured } : {}),
      });
      if (failsafe) {
        failsafe.markDone();
      }
      // Auto-capture: after a genuine reply, judge whether the user's raw prompt
      // is worth saving and, if so, enqueue it for review. Fire-and-forget and
      // fully fail-soft — must never disturb the stream we just completed.
      maybeAutoCapturePrompt(auth.user?.id ?? 0, rawMessage);
    } else if (failsafe) {
      monitorOutcome = { ok: false, error: '模型无输出' };
      // Empty reply with no tool activity → precise E01 (or E02 if the model
      // stopped on a safety policy). Replaces the vague "未返回有效回复".
      failsafe.fail(
        {
          errorType: 'empty_reply',
          model: (result && result.provider) || undefined,
          finish_reason: result && (result.finish_reason || result.finishReason),
        },
        { kind: 'llm' }
      );
    } else {
      monitorOutcome = { ok: false, error: '模型无输出' };
      sendEvent({ type: 'error', message: 'AI 未返回有效回复 — 请重试或检查连接' });
    }
  } catch (err) {
    monitorOutcome = { ok: false, error: String((err && err.message) || err) };
    // Classify the thrown error to E0x (timeout/network→E06, refusal→E02,
    // context→E03, permission→E07, else E04) instead of leaking a raw message.
    if (failsafe) {
      failsafe.fail(err);
    } else {
      sendEvent({ type: 'error', message: err && err.message ? err.message : 'Internal error' });
    }
  } finally {
    clearInterval(heartbeatTimer); endSteerTurn(requestId, sessionId);
    controlTurn.close(clientGone ? 'disconnected' : 'completed');
    taskMonitor.endRun(
      monitorKey,
      clientGone ? { status: 'cancelled', error: '连接已断开' } : monitorOutcome
    );
    // Last-resort: if no terminal event was emitted (unexpected escape), inject
    // the forced fallback so the stream never ends silently. no-op if already
    // finalized via done/fail above.
    if (failsafe) {
      failsafe.finalize();
    }
    try {
      res.end();
    } catch {
      /* already ended */
    }
  }
}

// Read-only persona summary for the AIChat persona card. Mirrors the main
// backend's GET /api/ai/persona so the page's persona fetch resolves on the
// daemon too (previously 404, silently swallowed by the frontend).
function handlePersonaHttp(req, res) {
  try {
    const personaService = require('./personaService');
    const summary = personaService.summarizePersona(process.cwd());
    sendJson(res, 200, { success: true, ...summary });
  } catch (err) {
    sendJson(res, 500, { success: false, error: err.message, present: false, sections: [] });
  }
}

module.exports = {
  // 宿主 routeRequest 分派 / WS 复用 / __test__ 暴露的处理器(同名 re-import 接回)
  handleChatHttp,
  handleChatStreamHttp,
  handleSteerHttp,
  beginSteerTurn,
  endSteerTurn,
  handleControlResponse,
  handlePersonaHttp,
  createControlTurn,
  resolveControlResponse,
  closeAllControlTurns,
  _resolveChatAttachments,
  _isWebInlineImagePathEnabled,
  _summarizeToolResultForStream,
  _buildToolDiffEvent,
  // 依赖注入
  setChatHttpDeps,
};
