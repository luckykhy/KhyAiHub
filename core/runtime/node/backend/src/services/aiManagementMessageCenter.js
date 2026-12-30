'use strict';

let sendJson = null;
let parseBody = null;
let authenticateRequest = null;

function setMessageCenterDeps(deps = {}) {
  if (typeof deps.sendJson === 'function') sendJson = deps.sendJson;
  if (typeof deps.parseBody === 'function') parseBody = deps.parseBody;
  if (typeof deps.authenticateRequest === 'function') authenticateRequest = deps.authenticateRequest;
}

function _service() {
  return require('./messageCenter/messageCenterService');
}

function _owner() {
  return require('./messageCenter/owner');
}

async function _auth(req, res) {
  const auth = req.authContext || (await authenticateRequest(req));
  if (!auth || !auth.ok) {
    sendJson(res, 401, { success: false, code: 'UNAUTHENTICATED', message: '请先登录' });
    return null;
  }
  try {
    return _owner().resolveOwnerPrincipal(auth);
  } catch (error) {
    sendJson(res, 401, { success: false, code: 'UNAUTHENTICATED', message: error.message });
    return null;
  }
}

function _ok(res, data, status = 200) {
  sendJson(res, status, { success: true, data });
}

function _fail(res, error) {
  const status = Number(error && error.status) || 500;
  sendJson(res, status, {
    success: false,
    code: (error && error.code) || 'INTERNAL',
    message: (error && error.message) || '消息中心内部错误',
  });
}

async function handleMessageCenterRequest(req, res, pathname, searchParams) {
  if (['0', 'false', 'off', 'no'].includes(String(process.env.KHY_MESSAGE_CENTER ?? '1').trim().toLowerCase())) {
    sendJson(res, 404, { success: false, code: 'NOT_FOUND', message: '消息中心未启用' });
    return;
  }
  const ownerUserId = await _auth(req, res);
  if (ownerUserId === null) return;
  const method = req.method;
  const query = searchParams || new URLSearchParams();

  try {
    if (method === 'GET' && pathname === '/api/message-center/sessions') {
      return _ok(res, _service().listSessions(ownerUserId, {
        limit: query.get('limit'),
        offset: query.get('offset'),
      }));
    }

    if (method === 'POST' && pathname === '/api/message-center/sessions/resolve') {
      const body = await parseBody(req);
      return _ok(res, _service().resolveSession({
        ownerUserId,
        identityKind: body.identityKind,
        identityValue: body.identityValue,
        descriptor: body.descriptor || {},
        createIfMissing: body.createIfMissing !== false,
      }));
    }

    const sessionMatch = pathname.match(/^\/api\/message-center\/sessions\/([^/]+)(?:\/(messages|read))?$/);
    if (sessionMatch) {
      const sessionId = decodeURIComponent(sessionMatch[1]);
      const action = sessionMatch[2];
      if (method === 'GET' && !action) return _ok(res, _service().getSession(ownerUserId, sessionId));
      if (method === 'GET' && action === 'messages') {
        return _ok(res, _service().listMessages(ownerUserId, sessionId, {
          afterSeq: query.get('afterSeq'),
          beforeSeq: query.get('beforeSeq'),
          limit: query.get('limit'),
        }));
      }
      if (method === 'POST' && action === 'messages') {
        const body = await parseBody(req);
        const result = _service().sendMessage({
          ownerUserId,
          sessionId,
          kind: body.kind,
          senderKind: body.senderKind || 'user',
          senderId: body.senderId,
          senderName: body.senderName,
          body: body.body,
          replyToMessageId: body.replyToMessageId,
          clientMessageId: body.clientMessageId,
          originDeviceId: body.originDeviceId || req.authContext?.deviceId || null,
          metadata: body.metadata,
        });
        return _ok(res, result, result.deduped ? 200 : 201);
      }
      if (method === 'POST' && action === 'read') {
        const body = await parseBody(req);
        return _ok(res, _service().markRead(ownerUserId, sessionId, body.throughSeq));
      }
    }

    if (method === 'GET' && pathname === '/api/message-center/notifications') {
      return _ok(res, _service().listNotifications(ownerUserId, {
        status: query.get('status'),
        limit: query.get('limit'),
        offset: query.get('offset'),
      }));
    }

    const notificationMatch = pathname.match(/^\/api\/message-center\/notifications\/([^/]+)$/);
    if (method === 'PATCH' && notificationMatch) {
      const body = await parseBody(req);
      return _ok(res, _service().updateNotification(ownerUserId, decodeURIComponent(notificationMatch[1]), body));
    }

    if (pathname === '/api/message-center/notification-preferences') {
      if (method === 'GET') return _ok(res, _service().getPreferences(ownerUserId));
      if (method === 'PATCH') return _ok(res, _service().updatePreferences(ownerUserId, await parseBody(req)));
    }

    if (method === 'GET' && pathname === '/api/message-center/changes') {
      return _ok(res, _service().replay(ownerUserId, query.get('deviceId'), {
        limit: query.get('limit'),
      }));
    }

    if (method === 'POST' && pathname === '/api/message-center/replay/ack') {
      const body = await parseBody(req);
      return _ok(res, _service().acknowledge(ownerUserId, body.deviceId, body.throughEventSeq));
    }

    sendJson(res, 404, { success: false, code: 'NOT_FOUND', message: '消息中心端点不存在' });
  } catch (error) {
    _fail(res, error);
  }
}

module.exports = {
  setMessageCenterDeps,
  handleMessageCenterRequest,
};
