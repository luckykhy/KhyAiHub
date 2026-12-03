export declare const MESSAGE_CENTER_PROTOCOL_VERSION: 2;

export declare const MessageCenterClientTypes: {
  readonly SEND: 'message:center:send';
  readonly READ: 'message:center:read';
  readonly REPLAY: 'message:center:replay';
  readonly ACK: 'message:center:ack';
  readonly NOTIFICATION_UPDATE: 'message:center:notification:update';
  readonly PREFERENCES_UPDATE: 'message:center:preferences:update';
};

export declare const MessageCenterServerTypes: {
  readonly ACK: 'message:center:ack';
  readonly EVENT: 'message:center:event';
  readonly REPLAY: 'message:center:replay';
  readonly SNAPSHOT: 'message:center:snapshot';
  readonly RESET: 'message:center:reset';
  readonly ERROR: 'message:center:error';
};

export type MessageCenterSessionSource = 'cli' | 'web' | 'mobile' | 'teammate' | 'worker';
export type MessageCenterSessionState = 'active' | 'idle' | 'closed' | 'archived';
export type MessageCenterKind = 'agent' | 'user' | 'system' | 'completion' | 'error' | 'mention';
export type MessageCenterSenderKind = 'user' | 'agent' | 'device' | 'system';
export type MessageCenterNotificationStatus = 'unread' | 'read' | 'dismissed';

export declare const MessageCenterSessionSources: Record<'CLI' | 'WEB' | 'MOBILE' | 'TEAMMATE' | 'WORKER', MessageCenterSessionSource>;
export declare const MessageCenterSessionStates: Record<'ACTIVE' | 'IDLE' | 'CLOSED' | 'ARCHIVED', MessageCenterSessionState>;
export declare const MessageCenterKinds: Record<'AGENT' | 'USER' | 'SYSTEM' | 'COMPLETION' | 'ERROR' | 'MENTION', MessageCenterKind>;
export declare const MessageCenterSenderKinds: Record<'USER' | 'AGENT' | 'DEVICE' | 'SYSTEM', MessageCenterSenderKind>;
export declare const MessageCenterNotificationStatuses: Record<'UNREAD' | 'READ' | 'DISMISSED', MessageCenterNotificationStatus>;

export declare const MessageCenterEventTypes: {
  readonly SESSION_UPSERTED: 'session.upserted';
  readonly SESSION_STATE_CHANGED: 'session.state_changed';
  readonly MESSAGE_CREATED: 'message.created';
  readonly SESSION_READ_CHANGED: 'session.read_changed';
  readonly NOTIFICATION_CREATED: 'notification.created';
  readonly NOTIFICATION_CHANGED: 'notification.changed';
  readonly PREFERENCES_CHANGED: 'preferences.changed';
  readonly SESSION_DELETED: 'session.deleted';
  readonly MESSAGE_PURGED: 'message.purged';
};

export declare const MessageCenterErrorCodes: {
  readonly UNAUTHENTICATED: 'UNAUTHENTICATED';
  readonly FORBIDDEN: 'FORBIDDEN';
  readonly NOT_FOUND: 'NOT_FOUND';
  readonly VALIDATION_ERROR: 'VALIDATION_ERROR';
  readonly IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT';
  readonly REVISION_CONFLICT: 'REVISION_CONFLICT';
  readonly REPLAY_RESET_REQUIRED: 'REPLAY_RESET_REQUIRED';
  readonly RUNTIME_STALE: 'RUNTIME_STALE';
  readonly INTERNAL: 'INTERNAL';
};

export interface MessageCenterLimits {
  readonly defaultSessions: number;
  readonly defaultMessages: number;
  readonly defaultEvents: number;
  readonly maxPage: number;
  readonly maxBodyLength: number;
  readonly maxMetadataBytes: number;
}

export interface MessageCenterRetention {
  readonly messagesMs: number;
  readonly inactiveSessionsMs: number;
  readonly notificationsMs: number;
  readonly changeEventsMs: number;
  readonly tombstonesMs: number;
}

export declare const MESSAGE_CENTER_LIMITS: MessageCenterLimits;
export declare const MESSAGE_CENTER_RETENTION: MessageCenterRetention;
export declare const DEFAULT_NOTIFICATION_KINDS: readonly MessageCenterKind[];

export interface MessageCenterFrame {
  type: string;
  protocol: 2;
  timestamp: number;
  [key: string]: unknown;
}

export declare function messageCenterFrame(type: string, payload?: Record<string, unknown>): MessageCenterFrame;
export declare function messageCenterSendMessage(input: Record<string, unknown>): MessageCenterFrame;
export declare function messageCenterReadMessage(input: Record<string, unknown>): MessageCenterFrame;
export declare function messageCenterReplayMessage(input: Record<string, unknown>): MessageCenterFrame;
export declare function messageCenterAckMessage(input: Record<string, unknown>): MessageCenterFrame;
export declare function messageCenterNotificationUpdate(input: Record<string, unknown>): MessageCenterFrame;
export declare function messageCenterPreferencesUpdate(input: Record<string, unknown>): MessageCenterFrame;
export declare function isMessageCenterClientMessage(message: unknown): boolean;
export declare function isMessageCenterServerMessage(message: unknown): boolean;
