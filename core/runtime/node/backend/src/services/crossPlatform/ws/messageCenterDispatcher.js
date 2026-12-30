'use strict';

const {
  MESSAGE_CENTER_PROTOCOL_VERSION,
  MessageCenterClientTypes,
  MessageCenterServerTypes,
} = require('@khy/core/contracts');

const service = require('../../messageCenter/messageCenterService');
const { resolveOwnerPrincipal } = require('../../messageCenter/owner');

function _owner(context) {
  return resolveOwnerPrincipal({ ok: true, user: { id: context.userId } });
}

function _send(context, type, payload = {}) {
  context.send({
    type,
    protocol: MESSAGE_CENTER_PROTOCOL_VERSION,
    timestamp: Date.now(),
    ...payload,
  });
}

function _broadcast(context, event) {
  if (!event) return;
  context.broadcast(event, context.deviceId);
}

function sendReplay(context) {
  const result = service.replay(_owner(context), context.deviceId, { limit: 100 });
  _send(context, MessageCenterServerTypes.REPLAY, {
    events: result.events,
    cursor: result.cursor,
    oldestAvailableEventSeq: result.oldestAvailableEventSeq,
    resetRequired: result.resetRequired,
    snapshotRequired: result.snapshotRequired,
  });
  if (result.resetRequired) {
    _send(context, MessageCenterServerTypes.RESET, {
      oldestAvailableEventSeq: result.oldestAvailableEventSeq,
      snapshotRequired: true,
    });
  }
  return result;
}

function handle(context, msg) {
  if (!msg || !Object.values(MessageCenterClientTypes).includes(msg.type)) return false;
  if (Number(msg.protocol) !== MESSAGE_CENTER_PROTOCOL_VERSION) {
    _send(context, MessageCenterServerTypes.ERROR, {
      code: 'PROTOCOL_MISMATCH',
      message: '消息中心需要 protocol v2',
    });
    return true;
  }

  try {
    const ownerUserId = _owner(context);
    switch (msg.type) {
      case MessageCenterClientTypes.SEND: {
        const result = service.sendMessage({
          ownerUserId,
          sessionId: msg.sessionId,
          kind: msg.kind,
          senderKind: msg.senderKind || 'device',
          senderId: context.deviceId,
          senderName: msg.senderName || context.platform || 'Khy',
          body: msg.body,
          replyToMessageId: msg.replyToMessageId,
          clientMessageId: msg.clientMessageId,
          originDeviceId: context.deviceId,
          metadata: msg.metadata,
        });
        _send(context, MessageCenterServerTypes.ACK, {
          message: result.message,
          deduped: result.deduped,
        });
        _broadcast(context, result.event);
        _broadcast(context, result.notification && result.notification.event);
        break;
      }
      case MessageCenterClientTypes.READ: {
        const result = service.markRead(ownerUserId, msg.sessionId, msg.throughSeq);
        _send(context, MessageCenterServerTypes.ACK, { state: result.state, changed: result.changed });
        _broadcast(context, result.event);
        break;
      }
      case MessageCenterClientTypes.REPLAY:
        sendReplay(context);
        break;
      case MessageCenterClientTypes.ACK:
        _send(context, MessageCenterServerTypes.ACK, {
          cursor: service.acknowledge(ownerUserId, context.deviceId, msg.throughEventSeq),
        });
        break;
      case MessageCenterClientTypes.NOTIFICATION_UPDATE: {
        const notification = service.updateNotification(ownerUserId, msg.notificationId, { status: msg.status });
        _send(context, MessageCenterServerTypes.ACK, { notification });
        _broadcast(context, service.latestEvent(ownerUserId));
        break;
      }
      case MessageCenterClientTypes.PREFERENCES_UPDATE: {
        const preference = service.updatePreferences(ownerUserId, msg.preferences || msg);
        _send(context, MessageCenterServerTypes.ACK, { preference });
        _broadcast(context, service.latestEvent(ownerUserId));
        break;
      }
      default:
        break;
    }
  } catch (error) {
    _send(context, MessageCenterServerTypes.ERROR, {
      code: (error && error.code) || 'INTERNAL',
      message: (error && error.message) || '消息中心处理失败',
    });
  }
  return true;
}

module.exports = {
  sendReplay,
  handle,
};
