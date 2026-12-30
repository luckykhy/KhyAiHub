import { defineStore } from 'pinia';
import { computed, ref, watch } from 'vue';
import {
  listMessageSessions,
  listSessionMessages,
  sendSessionMessage,
  markSessionRead,
  listMessageNotifications,
  updateMessageNotification,
  getMessagePreferences,
  updateMessagePreferences,
} from '@/api/messageCenter';
import { useCrossPlatformStore } from '@/stores/crossPlatform';

export const useMessageCenterStore = defineStore('messageCenter', () => {
  const cp = useCrossPlatformStore();
  const sessions = ref([]);
  const activeSessionId = ref(null);
  const messages = ref([]);
  const notifications = ref([]);
  const preferences = ref([]);
  const loading = ref(false);
  const error = ref('');
  const unreadCount = computed(() => sessions.value.reduce((sum, item) => sum + Number(item.unreadCount || 0), 0));

  async function loadSessions() {
    loading.value = true;
    error.value = '';
    try {
      sessions.value = await listMessageSessions({ limit: 200 }) || [];
      if (!activeSessionId.value && sessions.value.length) activeSessionId.value = sessions.value[0].session_id;
    } catch (err) {
      error.value = err?.userMessage || err?.message || '加载消息中心失败';
    } finally {
      loading.value = false;
    }
  }

  async function loadNotifications() {
    notifications.value = await listMessageNotifications({ limit: 200 }) || [];
  }

  async function loadPreferences() {
    preferences.value = await getMessagePreferences() || [];
  }

  async function openSession(sessionId) {
    activeSessionId.value = sessionId;
    error.value = '';
    try {
      messages.value = await listSessionMessages(sessionId, { limit: 200 }) || [];
      const session = sessions.value.find((item) => item.session_id === sessionId);
      if (session && Number(session.last_message_seq || 0) > 0) {
        await markSessionRead(sessionId, session.last_message_seq);
        await loadSessions();
      }
    } catch (err) {
      error.value = err?.userMessage || err?.message || '加载会话消息失败';
    }
  }

  async function send(body, extra = {}) {
    if (!activeSessionId.value) throw new Error('请先选择会话');
    const result = await sendSessionMessage(activeSessionId.value, {
      kind: 'user',
      senderKind: 'user',
      senderName: '我',
      body,
      clientMessageId: extra.clientMessageId,
      replyToMessageId: extra.replyToMessageId,
      originDeviceId: cp.deviceId,
    });
    if (result?.message && !messages.value.some((item) => item.message_id === result.message.message_id)) {
      messages.value.push(result.message);
    }
    await loadSessions();
    return result;
  }

  async function markAllRead() {
    for (const session of sessions.value) {
      if (Number(session.last_message_seq || 0) > 0) {
        await markSessionRead(session.session_id, session.last_message_seq);
      }
    }
    await loadSessions();
  }

  async function setNotificationStatus(notificationId, status) {
    await updateMessageNotification(notificationId, status);
    await loadNotifications();
  }

  async function savePreferences(payload) {
    const saved = await updateMessagePreferences(payload);
    await loadPreferences();
    return saved;
  }

  async function init() {
    cp.init();
    await Promise.all([loadSessions(), loadNotifications(), loadPreferences()]);
  }

  watch(
    () => cp.messageCenterEvents,
    async (events) => {
      if (!Array.isArray(events) || events.length === 0) return;
      const latest = events[events.length - 1];
      if (latest?.eventType === 'message.created' && latest.sessionId === activeSessionId.value) {
        const message = latest.payload?.message;
        if (message && !messages.value.some((item) => item.message_id === message.message_id)) {
          messages.value.push(message);
        }
      }
      await Promise.all([loadSessions(), loadNotifications()]);
    },
    { deep: true },
  );

  return {
    sessions,
    activeSessionId,
    messages,
    notifications,
    preferences,
    loading,
    error,
    unreadCount,
    loadSessions,
    loadNotifications,
    loadPreferences,
    openSession,
    send,
    markAllRead,
    setNotificationStatus,
    savePreferences,
    init,
  };
});
