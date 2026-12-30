<script setup>
defineProps({
  sessions: { type: Array, default: () => [] },
  activeId: { type: String, default: null },
  loading: { type: Boolean, default: false },
});
const emit = defineEmits(['select']);
</script>

<template>
  <div class="message-session-list">
    <div v-if="loading" class="muted">正在加载会话…</div>
    <div v-else-if="!sessions.length" class="muted">暂无跨会话消息</div>
    <button
      v-for="session in sessions"
      :key="session.session_id"
      type="button"
      class="session-row"
      :class="{ active: session.session_id === activeId }"
      @click="emit('select', session.session_id)"
    >
      <span class="session-source">{{ session.source_kind }}</span>
      <span class="session-title">{{ session.title || session.session_id }}</span>
      <span v-if="Number(session.unreadCount || 0) > 0" class="unread">{{ session.unreadCount }}</span>
      <span class="session-preview">{{ session.lastMessage || '暂无消息' }}</span>
    </button>
  </div>
</template>

<style scoped>
.message-session-list { display: flex; flex-direction: column; gap: 6px; min-width: 260px; }
.session-row { display: grid; grid-template-columns: auto 1fr auto; gap: 6px 10px; align-items: center; padding: 10px 12px; border: 1px solid var(--el-border-color); border-radius: 8px; background: transparent; color: inherit; text-align: left; cursor: pointer; }
.session-row:hover, .session-row.active { border-color: var(--el-color-primary); background: var(--el-color-primary-light-9); }
.session-source { font-size: 11px; color: var(--el-text-color-secondary); text-transform: uppercase; }
.session-title { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.session-preview { grid-column: 1 / -1; font-size: 12px; color: var(--el-text-color-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.unread { min-width: 20px; padding: 1px 6px; border-radius: 10px; background: var(--el-color-warning); color: white; text-align: center; font-size: 12px; }
.muted { color: var(--el-text-color-secondary); padding: 16px 0; }
</style>
