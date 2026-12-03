import request from '@/api/request';
import { unwrap } from '@/api/unwrap';

const BASE = '/api/message-center';

export async function listMessageSessions(params = {}) {
  return unwrap(await request.get(`${BASE}/sessions`, { params }));
}

export async function resolveMessageSession(payload) {
  return unwrap(await request.post(`${BASE}/sessions/resolve`, payload));
}

export async function getMessageSession(sessionId) {
  return unwrap(await request.get(`${BASE}/sessions/${encodeURIComponent(sessionId)}`));
}

export async function listSessionMessages(sessionId, params = {}) {
  return unwrap(await request.get(`${BASE}/sessions/${encodeURIComponent(sessionId)}/messages`, { params }));
}

export async function sendSessionMessage(sessionId, payload) {
  return unwrap(await request.post(`${BASE}/sessions/${encodeURIComponent(sessionId)}/messages`, payload));
}

export async function markSessionRead(sessionId, throughSeq) {
  return unwrap(await request.post(`${BASE}/sessions/${encodeURIComponent(sessionId)}/read`, { throughSeq }));
}

export async function listMessageNotifications(params = {}) {
  return unwrap(await request.get(`${BASE}/notifications`, { params }));
}

export async function updateMessageNotification(notificationId, status) {
  return unwrap(await request.patch(`${BASE}/notifications/${encodeURIComponent(notificationId)}`, { status }));
}

export async function getMessagePreferences() {
  return unwrap(await request.get(`${BASE}/notification-preferences`));
}

export async function updateMessagePreferences(payload) {
  return unwrap(await request.patch(`${BASE}/notification-preferences`, payload));
}
