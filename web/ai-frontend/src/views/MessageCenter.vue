<script setup>
import { onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { useMessageCenterStore } from '@/stores/messageCenter';
import MessageSessionList from './components/MessageSessionList.vue';
import MessageThread from './components/MessageThread.vue';
import MessageNotificationPreferences from './components/MessageNotificationPreferences.vue';

const route = useRoute();
const store = useMessageCenterStore();
const tab = ref('sessions');
const sending = ref(false);

async function open(sessionId) {
  tab.value = 'sessions';
  await store.openSession(sessionId);
}

async function send(body) {
  sending.value = true;
  try {
    await store.send(body);
  } finally {
    sending.value = false;
  }
}

onMounted(async () => {
  await store.init();
  if (route.params.sessionId) await open(route.params.sessionId);
});

watch(
  () => route.params.sessionId,
  (sessionId) => { if (sessionId) open(sessionId); },
);
</script>

<template>
  <section class="message-center-page">
    <header class="page-header">
      <div>
        <h1>消息中心</h1>
        <p class="muted">跨会话消息、未读状态与通知偏好在所有设备间同步。</p>
      </div>
      <el-tag v-if="store.unreadCount" type="warning">{{ store.unreadCount }} 条未读</el-tag>
    </header>

    <el-tabs v-model="tab">
      <el-tab-pane label="会话" name="sessions">
        <div class="session-layout">
          <MessageSessionList
            :sessions="store.sessions"
            :active-id="store.activeSessionId"
            :loading="store.loading"
            @select="open"
          />
          <MessageThread :messages="store.messages" :sending="sending" @send="send" />
        </div>
      </el-tab-pane>

      <el-tab-pane label="通知" name="notifications">
        <div class="toolbar">
          <el-button @click="store.markAllRead">全部已读</el-button>
        </div>
        <div v-if="!store.notifications.length" class="empty">暂无通知</div>
        <article v-for="item in store.notifications" :key="item.notification_id" class="notification-row">
          <div>
            <strong>{{ item.title }}</strong>
            <p>{{ item.body }}</p>
          </div>
          <div class="actions">
            <el-button v-if="item.status === 'unread'" size="small" @click="store.setNotificationStatus(item.notification_id, 'read')">标记已读</el-button>
            <el-button size="small" type="info" @click="store.setNotificationStatus(item.notification_id, 'dismissed')">忽略</el-button>
          </div>
        </article>
      </el-tab-pane>

      <el-tab-pane label="偏好" name="preferences">
        <MessageNotificationPreferences :preferences="store.preferences" @save="store.savePreferences" />
      </el-tab-pane>
    </el-tabs>

    <el-alert v-if="store.error" :title="store.error" type="error" :closable="false" show-icon />
  </section>
</template>

<style scoped>
.message-center-page { padding: 20px; }
.page-header { display: flex; justify-content: space-between; align-items: center; gap: 16px; margin-bottom: 16px; }
.page-header h1 { margin: 0 0 6px; font-size: 24px; }
.muted, .empty { color: var(--el-text-color-secondary); }
.empty { padding: 48px; text-align: center; }
.session-layout { display: grid; grid-template-columns: minmax(240px, 320px) 1fr; gap: 18px; }
.toolbar { display: flex; justify-content: flex-end; margin-bottom: 12px; }
.notification-row { display: flex; justify-content: space-between; gap: 16px; padding: 12px; border-bottom: 1px solid var(--el-border-color); }
.notification-row p { margin: 6px 0 0; color: var(--el-text-color-secondary); }
.actions { display: flex; gap: 8px; align-items: flex-start; }
@media (max-width: 900px) { .session-layout { grid-template-columns: 1fr; } }
</style>
